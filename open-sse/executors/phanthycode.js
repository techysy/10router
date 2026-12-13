import { DefaultExecutor } from "./default.js";
import { PHANTHYCODE_CONFIG } from "../config/phanthycode.js";
import { inferenceHeaders } from "../shared/phanthycode/proof.js";
import {
  ensurePhanthyDevice,
  getPhanthyInferenceToken,
  refreshPhanthyToken,
} from "../shared/phanthycode/auth.js";

/**
 * PhanthyCodeExecutor — Anthropic-format /v1/messages behind the
 * desktop proof protocol. buildHeaders is synchronous, so execute() first
 * ensures the device registration and fetches the desktop_inference_token,
 * stashing it on a non-enumerable credentials field (never persisted, never
 * shared across accounts through the executor instance). A 403 carrying
 * request_not_authorized means the inference token went stale: force a new
 * one and resend, at most twice — the peek reads a clone, so a response we
 * ultimately return still has its body intact, and nothing has streamed to
 * the client yet at this layer.
 */
export class PhanthyCodeExecutor extends DefaultExecutor {
  constructor() {
    super("phanthycode");
    // Until the registry entry lands, DefaultExecutor falls back to the
    // openai transport; pin the real endpoint/headers here either way.
    this.config = { ...this.config, baseUrl: PHANTHYCODE_CONFIG.messagesUrl, headers: {} };
  }

  buildUrl() {
    return PHANTHYCODE_CONFIG.messagesUrl;
  }

  buildHeaders(credentials, stream = true, url, model, transformedBody) {
    const headers = super.buildHeaders(credentials, stream, url, model, transformedBody);
    delete headers.Authorization;
    delete headers["User-Agent"];
    delete headers["x-api-key"];
    const psd = credentials?.providerSpecificData || {};
    const raw = credentials?.rawHeaders || {};
    Object.assign(headers, inferenceHeaders({
      accessToken: credentials?.accessToken || credentials?.apiKey || "",
      inferenceToken: credentials?._phanthyInferenceToken || "",
      inferenceSecret: psd.phanthyInferenceSecret || "",
      // BaseExecutor sends JSON.stringify(transformedBody) verbatim; the
      // proof hash must cover exactly those bytes.
      body: JSON.stringify(transformedBody ?? {}),
      method: "POST",
      pathname: PHANTHYCODE_CONFIG.messagesPath,
      requestId: raw["x-request-id"] || undefined,
      sessionId: raw["x-claude-code-session-id"] || undefined,
      expertId: raw["x-phanthy-expert-id"] || "",
      skillNames: raw["x-phanthy-skill-names"] || "",
    }));
    return headers;
  }

  async execute(args) {
    const { credentials, log, proxyOptions = null } = args;
    const stashToken = (token) => {
      Object.defineProperty(credentials, "_phanthyInferenceToken", {
        value: token,
        writable: true,
        configurable: true,
        enumerable: false,
      });
    };

    await ensurePhanthyDevice(credentials, { proxyOptions, log });
    stashToken(await getPhanthyInferenceToken(credentials, { proxyOptions }));

    for (let attempt = 0; ; attempt++) {
      const result = await super.execute(args);
      if (result?.response?.status !== 403 || attempt >= 2) return result;
      let peeked = "";
      try {
        peeked = await result.response.clone().text();
      } catch {
        return result;
      }
      if (!peeked.includes("request_not_authorized")) return result;
      log?.debug?.("PHANTHYCODE", `Inference token rejected; refreshing and retrying (${attempt + 1}/2)`);
      stashToken(await getPhanthyInferenceToken(credentials, { proxyOptions, force: true }));
    }
  }

  async refreshCredentials(credentials, log, proxyOptions = null) {
    const result = await refreshPhanthyToken(credentials.refreshToken, log, proxyOptions);
    return result && !result.error ? result : null;
  }
}

export default PhanthyCodeExecutor;
