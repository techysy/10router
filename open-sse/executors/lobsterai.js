import { createHash } from "node:crypto";
import { DefaultExecutor } from "./default.js";
import { LOBSTERAI_CONFIG } from "../config/lobsterai.js";
import { refreshLobsterAIToken, resolveLobsterAIPreset } from "../shared/lobsterai/auth.js";

// Virtual "preset" models (yd-fast / yd-ultra) are resolved to a concrete model
// per session, as the desktop client does (modelPresets.ts → POST
// /api/models/<preset>/resolve). Cached briefly per connection+preset.
const PRESET_TTL_MS = 10 * 60 * 1000;
const presetCache = new Map();

function sessionIdFor(credentials) {
  const seed = credentials?.connectionId || credentials?.providerSpecificData?.userId || "default";
  return `10r-${createHash("sha256").update(`lobsterai:${seed}`).digest("hex").slice(0, 24)}`;
}

/**
 * LobsterAIExecutor — lobsterai-server /api/proxy/v1/chat/completions
 * (OpenAI-compatible, Bearer = account access token). Adds the desktop client
 * identity headers and refreshes through /api/auth/refresh on 401.
 * The gateway answers SSE even for stream:false, so the registry sets
 * forceStream and chatCore folds the stream back into JSON for such callers.
 */
export class LobsterAIExecutor extends DefaultExecutor {
  constructor() {
    super("lobsterai");
  }

  async execute(args) {
    const preset = LOBSTERAI_CONFIG.presetModels[args?.model];
    if (!preset || !args?.credentials?.accessToken) return super.execute(args);
    const sessionId = sessionIdFor(args.credentials);
    const key = `${sessionId}:${args.model}`;
    let hit = presetCache.get(key);
    if (!hit || hit.expiresAt <= Date.now()) {
      try {
        const resolved = await resolveLobsterAIPreset(args.model, args.credentials.accessToken, {
          sessionId,
          requiresImage: false,
        }, args.proxyOptions || null);
        hit = { modelId: resolved.modelId, expiresAt: Date.now() + PRESET_TTL_MS };
        presetCache.set(key, hit);
      } catch (error) {
        args?.log?.warn?.("LOBSTERAI", `preset ${args.model} resolve failed: ${error.message}`);
        return super.execute(args);
      }
    }
    const model = hit.modelId;
    return super.execute({
      ...args,
      model,
      body: args.body && typeof args.body === "object" ? { ...args.body, model } : args.body,
      credentials: { ...args.credentials, lobsterPreset: preset },
    });
  }

  buildHeaders(credentials, stream = true, url, model, transformedBody) {
    const headers = super.buildHeaders(credentials, stream, url, model, transformedBody);
    headers["User-Agent"] = LOBSTERAI_CONFIG.userAgent;
    headers[LOBSTERAI_CONFIG.capabilitiesHeader] = LOBSTERAI_CONFIG.clientCapabilities;
    headers[LOBSTERAI_CONFIG.versionHeader] = LOBSTERAI_CONFIG.clientVersion;
    if (credentials?.lobsterPreset) headers[LOBSTERAI_CONFIG.presetHeader] = credentials.lobsterPreset;
    return headers;
  }

  async refreshCredentials(credentials, log, proxyOptions = null) {
    const result = await refreshLobsterAIToken(credentials?.refreshToken, log, proxyOptions);
    return result?.accessToken ? result : null;
  }
}

export function clearLobsterAIPresetCache() {
  presetCache.clear();
}

export default LobsterAIExecutor;
