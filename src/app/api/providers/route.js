import { NextResponse } from "next/server";
import {
  getProviderConnections,
  createProviderConnection,
  getProviderNodeById,
  getProviderNodes,
  getProxyPoolById,
} from "@/models";
import { APIKEY_PROVIDERS } from "@/shared/constants/config";
import { AI_PROVIDERS, FREE_TIER_PROVIDERS, WEB_COOKIE_PROVIDERS, isOpenAICompatibleProvider, isAnthropicCompatibleProvider, isCustomEmbeddingProvider } from "@/shared/constants/providers";
import { normalizeProviderId, normalizeProviderSpecificData } from "@/lib/providerNormalization";
import { proxyPoolUrlError } from "@/lib/network/outboundProxy.js";
import { readTeleagentCredential } from "@/sse/services/teleagentCredential.js";

export const dynamic = "force-dynamic";

function normalizeProxyConfig(body = {}) {
  const enabled = body?.connectionProxyEnabled === true;
  const url = typeof body?.connectionProxyUrl === "string" ? body.connectionProxyUrl.trim() : "";
  const noProxy = typeof body?.connectionNoProxy === "string" ? body.connectionNoProxy.trim() : "";

  if (enabled && !url) {
    return { error: "Connection proxy URL is required when connection proxy is enabled" };
  }

  // Only an enabled proxy is validated: a stale stored URL must never block
  // the user from switching the proxy off.
  if (enabled && url) {
    const urlError = proxyPoolUrlError(url);
    if (urlError) {
      return { error: urlError };
    }
  }

  return {
    connectionProxyEnabled: enabled,
    connectionProxyUrl: url,
    connectionNoProxy: noProxy,
  };
}

async function normalizeProxyPoolId(proxyPoolId) {
  if (proxyPoolId === undefined || proxyPoolId === null || proxyPoolId === "" || proxyPoolId === "__none__") {
    return { proxyPoolId: null };
  }

  const normalizedId = String(proxyPoolId).trim();
  if (!normalizedId) {
    return { proxyPoolId: null };
  }

  const proxyPool = await getProxyPoolById(normalizedId);
  if (!proxyPool) {
    return { error: "Proxy pool not found" };
  }

  return { proxyPoolId: normalizedId };
}

// GET /api/providers - List all connections
export async function GET() {
  try {
    const connections = await getProviderConnections();

    // Build nodeNameMap for compatible providers (id → name)
    let nodeNameMap = {};
    try {
      const nodes = await getProviderNodes();
      for (const node of nodes) {
        if (node.id && node.name) nodeNameMap[node.id] = node.name;
      }
    } catch { }

    // Hide sensitive fields, enrich name for compatible providers.
    // Tokens are stripped, but the UI still needs to know WHICH credentials a
    // row holds (e.g. Xiaomi rows can carry a desktop session, an sk- key, or
    // both) — expose booleans so the badges can reflect real capabilities
    // without leaking the secrets.
    const safeConnections = connections.map(c => {
      const isCompatible = isOpenAICompatibleProvider(c.provider) || isAnthropicCompatibleProvider(c.provider);
      const name = isCompatible
        ? (c.name || nodeNameMap[c.provider] || c.providerSpecificData?.nodeName || c.provider)
        : c.name;
      const rawToken = typeof c.accessToken === "string" ? c.accessToken : "";
      // providerSpecificData rides along wholesale — the Xiaomi desktop
      // session cookie (mimoPassToken) would otherwise be echoed to any
      // dashboard consumer in plaintext. The UI only needs the boolean
      // below; the PUT route merges into existing data, so dropping the
      // key here cannot wipe the stored value on an edit roundtrip.
      const psd = { ...(c.providerSpecificData || {}) };
      delete psd.mimoPassToken;
      // TeleAgent 把门户 token 结构化存进 psd；它们和 accessToken 一样是秘密，
      // 出站只回布尔量（TA-REQ-010 / 设计 §5.2）。
      delete psd.portalToken;
      delete psd.operToken;
      // 网关 apiKey 同样是密钥（只是官方客户端形态），不能出站。
      delete psd.gatewayApiKey;
      const teleagent = c.provider === "teleagent" ? readTeleagentCredential(c) : null;
      // Meoo rows carry two live secrets inside providerSpecificData: the
      // pasted control-plane API key and the resolved project service AK.
      // Neither may ride along to dashboard consumers (same reasoning as
      // mimoPassToken above; the PUT merge keeps the stored values safe).
      if (c.provider === "meoo") {
        delete psd.meooControlKey;
        delete psd.projectApiKey;
      }
      return {
        ...c,
        providerSpecificData: psd,
        name,
        apiKey: undefined,
        accessToken: undefined,
        refreshToken: undefined,
        idToken: undefined,
        // Internal carrier for undecryptable ciphertext — never expose it.
        __unreadableCredentials: undefined,
        // True only for a REAL key — the session placeholder is not a key.
        hasAccessToken: rawToken.length > 0 && !rawToken.startsWith("mimo-desktop-session"),
        hasDesktopSession: Boolean(c.providerSpecificData?.mimoPassToken),
        ...(teleagent
          ? {
              hasTeleagentSso: teleagent.hasSso,
              hasTeleagentPortal: teleagent.hasPortal,
              teleagentLegacyPortalAsChat: teleagent.legacyPortalAsChat,
            }
          : {}),
      };
    });

    return NextResponse.json({ connections: safeConnections });
  } catch (error) {
    console.log("Error fetching providers:", error);
    return NextResponse.json({ error: "Failed to fetch providers" }, { status: 500 });
  }
}

// POST /api/providers - Create new connection (API Key only, OAuth via separate flow)
export async function POST(request) {
  try {
    const body = await request.json();
    const provider = normalizeProviderId(body.provider);
    const { apiKey, name, displayName, priority, globalPriority, defaultModel, testStatus } = body;
    const proxyConfig = normalizeProxyConfig(body);
    if (proxyConfig.error) {
      return NextResponse.json({ error: proxyConfig.error }, { status: 400 });
    }

    const proxyPoolResult = await normalizeProxyPoolId(body.proxyPoolId);
    if (proxyPoolResult.error) {
      return NextResponse.json({ error: proxyPoolResult.error }, { status: 400 });
    }
    const proxyPoolId = proxyPoolResult.proxyPoolId;

    // Validation
    const isWebCookieProvider = !!WEB_COOKIE_PROVIDERS[provider];
    // Dual-auth providers (e.g. codebuddy-cn, xai) live under category "oauth" but also
    // accept an API key via authModes — they aren't in APIKEY_PROVIDERS, so allow them here.
    const supportsApiKeyMode = !!AI_PROVIDERS[provider]?.authModes?.includes("apikey");
    const isValidProvider = APIKEY_PROVIDERS[provider] ||
      FREE_TIER_PROVIDERS[provider] ||
      supportsApiKeyMode ||
      isWebCookieProvider ||
      isOpenAICompatibleProvider(provider) ||
      isAnthropicCompatibleProvider(provider) ||
      isCustomEmbeddingProvider(provider);

    if (!provider || !isValidProvider) {
      return NextResponse.json({ error: "Invalid provider" }, { status: 400 });
    }
    if (!apiKey && provider !== "ollama-local") {
      return NextResponse.json({ error: `${isWebCookieProvider ? "Cookie value" : "API Key"} is required` }, { status: 400 });
    }
    const connectionName = name || displayName || AI_PROVIDERS[provider]?.name;
    if (!connectionName) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 });
    }

    let providerSpecificData = normalizeProviderSpecificData(provider, body, body.providerSpecificData);

    // Compatible LLM nodes support multiple API-key connections (key pool); runtime
    // rotates/fails over via getProviderCredentials. Embedding nodes stay single-connection.
    if (isOpenAICompatibleProvider(provider)) {
      const node = await getProviderNodeById(provider);
      if (!node) {
        return NextResponse.json({ error: "OpenAI Compatible node not found" }, { status: 404 });
      }
      providerSpecificData = {
        prefix: node.prefix,
        apiType: node.apiType,
        baseUrl: node.baseUrl,
        nodeName: node.name,
        ...(node.customHeaders ? { customHeaders: node.customHeaders } : {}),
        ...(node.website ? { website: node.website } : {}),
      };
    } else if (isAnthropicCompatibleProvider(provider)) {
      const node = await getProviderNodeById(provider);
      if (!node) {
        return NextResponse.json({ error: "Anthropic Compatible node not found" }, { status: 404 });
      }
      providerSpecificData = {
        prefix: node.prefix,
        baseUrl: node.baseUrl,
        nodeName: node.name,
        ...(node.customHeaders ? { customHeaders: node.customHeaders } : {}),
        ...(node.website ? { website: node.website } : {}),
      };
    } else if (isCustomEmbeddingProvider(provider)) {
      const node = await getProviderNodeById(provider);
      if (!node) {
        return NextResponse.json({ error: "Custom Embedding node not found" }, { status: 404 });
      }
      providerSpecificData = {
        prefix: node.prefix,
        baseUrl: node.baseUrl,
        nodeName: node.name,
      };
    }

    const mergedProviderSpecificData = {
      ...(providerSpecificData || {}),
      connectionProxyEnabled: proxyConfig.connectionProxyEnabled,
      connectionProxyUrl: proxyConfig.connectionProxyUrl,
      connectionNoProxy: proxyConfig.connectionNoProxy,
    };

    if (proxyPoolId !== null) {
      mergedProviderSpecificData.proxyPoolId = proxyPoolId;
    }

    const newConnection = await createProviderConnection({
      provider,
      authType: isWebCookieProvider ? "cookie" : "apikey",
      name: connectionName,
      apiKey: apiKey || "",
      priority: priority || 1,
      globalPriority: globalPriority || null,
      defaultModel: defaultModel || null,
      providerSpecificData: mergedProviderSpecificData,
      isActive: true,
      testStatus: testStatus || "unknown",
      // 同名 apikey 连接拒绝创建而不是静默覆盖存储的 key（#4311 / 上游 239bcfc5）：
      // 脚本复用名字（"Key 1"、"Key 2"…）曾把连接池里已有的条目直接覆盖掉，
      // 无 409 无警告。判定与 409 映射在下方 catch；web-cookie 供应商沿用旧的
      // 同名覆盖语义（cookie 轮换靠同名更新），oauth 重连等内部 upsert 不受影响。
      allowOverwrite: isWebCookieProvider ? undefined : false,
    });

    // Hide sensitive fields
    const result = { ...newConnection };
    delete result.apiKey;

    return NextResponse.json({ connection: result }, { status: 201 });
  } catch (error) {
    if (error?.code === "PROVIDER_NAME_CONFLICT") {
      return NextResponse.json(
        { error: error.message, code: error.code, existingId: error.existingId, existingName: error.existingName },
        { status: 409 }
      );
    }
    console.log("Error creating provider:", error);
    return NextResponse.json({ error: "Failed to create provider" }, { status: 500 });
  }
}
