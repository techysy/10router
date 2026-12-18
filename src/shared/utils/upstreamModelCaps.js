// Upstream /models entries spell the context window / max output a dozen
// ways (OpenRouter context_length, vLLM max_model_len, Anthropic
// max_input_tokens, Gemini input_token_limit, …). One parser so every
// discovery path — compatible-node import, provider models route — reads
// the same fields and stores the same { contextWindow, maxOutput } shape
// customModels rows and /v1/models already understand. A user pin
// (modelCaps) still beats these values everywhere they are consumed.

const CONTEXT_FIELDS = [
  "context_length",
  "context_window",
  "max_context_length",
  "max_model_len",
  "contextWindow",
  "contextLength",
  "max_input_tokens",
  "input_token_limit",
];

const OUTPUT_FIELDS = [
  "max_output_tokens",
  "max_completion_tokens",
  "max_output",
  "maxOutput",
  "maxOutputTokens",
  "output_token_limit",
];

// Nested homes for the same numbers: OpenRouter's top_provider block and
// the limits object some gateways nest them under.
const NESTED_SOURCES = ["top_provider", "limits"];

const positiveInt = (v) => {
  const n = typeof v === "string" ? Number(v) : v;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
};

function firstPositive(model, fields) {
  for (const field of fields) {
    const n = positiveInt(model?.[field]);
    if (n) return n;
  }
  for (const source of NESTED_SOURCES) {
    const nested = model?.[source];
    if (!nested || typeof nested !== "object") continue;
    for (const field of fields) {
      const n = positiveInt(nested[field]);
      if (n) return n;
    }
  }
  return null;
}

/**
 * { contextWindow?, maxOutput? } from one upstream model entry; empty
 * object when the upstream reports neither (e.g. SubQ) — callers then
 * leave the row blank for the manual pin instead of stamping a guess.
 */
export function parseUpstreamModelCaps(model) {
  if (!model || typeof model !== "object") return {};
  const caps = {};
  const contextWindow = firstPositive(model, CONTEXT_FIELDS);
  const maxOutput = firstPositive(model, OUTPUT_FIELDS);
  if (contextWindow) caps.contextWindow = contextWindow;
  if (maxOutput) caps.maxOutput = maxOutput;
  return caps;
}

/** Attach parsed caps onto each entry (raw upstream fields preserved). */
export function withUpstreamModelCaps(models) {
  return (Array.isArray(models) ? models : []).map((model) =>
    model && typeof model === "object"
      ? { ...model, ...parseUpstreamModelCaps(model) }
      : model
  );
}
