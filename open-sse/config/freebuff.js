// Freebuff — free terminal coding agent by Codebuff (freebuff.com). Each
// signed-in account gets a daily free allowance ("Freebucks" pool / limited
// hours in some regions) spent in one-hour, model-locked sessions.
//
// Sign-in is the CLI's device-code login (no OAuth client): POST /api/auth/cli/code
// with an install fingerprint → the user opens loginUrl in a browser → poll
// /api/auth/cli/status until it returns the account's long-lived authToken
// (no expiry clock, no refresh; a 401 means sign in again).
//
// Inference protocol (verified against CodebuffAI/freebuff cli/sdk source,
// 2026-12-01, and chenjh16/freebuff2api docs):
//   1. admission: POST /api/v1/freebuff/session/admission (x-freebuff-model,
//      x-freebuff-wallet-spend-limit: session) → {status:"active", instanceId,
//      model, expiresAt} | queued | model_locked(409) | rate_limited(429) | ...
//      Older servers only know POST /api/v1/freebuff/session (no /admission).
//   2. agent run: POST /api/v1/agent-runs {action:"START", agentId, ancestorRunIds:[]}
//      — agentId must be the free root agent of the session's model.
//   3. chat: POST /api/v1/chat/completions (OpenAI shape) + codebuff_metadata
//      {run_id, client_id, cost_mode:"free", freebuff_instance_id}; the system
//      prompt must contain FREEBUFF_CLI_MARKER or the gate answers
//      403 free_mode_cli_required.
// Never route this provider through Cloudflare Workers: Freebuff bans that
// egress (cf-ray) outright.
export const FREEBUFF_CONFIG = {
  website: "https://freebuff.com",
  loginBase: "https://freebuff.com",
  apiBase: "https://www.codebuff.com",
  loginCodeUrl: "https://freebuff.com/api/auth/cli/code",
  loginStatusUrl: "https://freebuff.com/api/auth/cli/status",
  sessionUrl: "https://www.codebuff.com/api/v1/freebuff/session",
  admissionUrl: "https://www.codebuff.com/api/v1/freebuff/session/admission",
  agentRunsUrl: "https://www.codebuff.com/api/v1/agent-runs",
  chatUrl: "https://www.codebuff.com/api/v1/chat/completions",
  // Session / agent-run / admission calls go out with the Bun runtime UA the
  // official CLI has; chat with the ai-sdk provider UA it sends.
  controlUserAgent: "Bun/1.3.14",
  chatUserAgent: "ai-sdk/openai-compatible/1.0.20/codebuff ai-sdk/provider-utils/3.0.25 runtime/browser",
  fingerprintPrefix: "codebuff-cli-",
  pollInterval: 5000,
  requestTimeoutMs: 20000,
  // How long one chat request may wait in the admission waiting room before
  // it answers 503 (the next request resumes the same queue position).
  queueWaitMs: 45_000,
  queuePollMs: 3_000,
  // Renew this long before expiresAt instead of letting a request land on an
  // expired session (sessions last one hour).
  sessionRenewLeadMs: 60_000,
  // 409 model_locked: end the account's live session and re-admit on the
  // requested model (the official CLI's switch flow). Ends any other client's
  // session on the same account.
  autoSwitchModel: true,
};

// Exact phrase the free-mode gate looks for in the system prompt.
export const FREEBUFF_CLI_MARKER =
  "You are Buffy, the strategic coding assistant. " +
  "You are the AI agent behind the product, Freebuff, " +
  "a tool where users can chat with you to code with AI for free.";

// Picker models (common/src/constants/freebuff-models.ts FREEBUFF_MODELS +
// LIMITED_FREEBUFF_MODEL_IDS, 2026-12-01). Wire ids are what the session is
// admitted with; agentId is the model's free root (FREEBUFF_ROOT_AGENT_ID_BY_MODEL).
// deepseek/deepseek-v4-flash is served as DeepSeek V4.1 Flash since 2026-09-10.
export const FREEBUFF_MODELS = [
  { id: "deepseek/deepseek-v4-flash", name: "DeepSeek V4.1 Flash", agentId: "base2-free-deepseek-flash" },
  { id: "mimo/mimo-v2.5", name: "MiMo v2.6 Flash", agentId: "base2-free-mimo" },
  { id: "upstage/solar-mini4", name: "Solar Mini 4", agentId: "base2-free-solar-mini4" },
  { id: "upstage/solar-pro4", name: "Solar Pro 4", agentId: "base2-free-solar-pro4" },
  { id: "openai/gpt-6-luna", name: "GPT-6 Luna", agentId: "base2-free-luna-6" },
];

export function freebuffAgentIdForModel(model) {
  return FREEBUFF_MODELS.find((m) => m.id === model)?.agentId || "base2-free";
}
