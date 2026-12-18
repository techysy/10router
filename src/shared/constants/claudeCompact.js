// Compact model wiring for the Claude Code CLI setup (Claude Code 2.1.273+).
// The preference travels from the CLI itself, not a gateway-wide setting:
// the dashboard writes a private ANTHROPIC_CUSTOM_HEADERS entry pointing
// compaction requests at the chosen model, and keeps the user's previous
// hints/precompute settings so clearing the option restores them exactly.

export const CLAUDE_COMPACT_HEADER = "x-10r-compact-model";
export const CLAUDE_COMPACT_TRIGGERS = ["auto", "manual", "reactive"];
const MAX_COMPACT_MODEL_LENGTH = 512;

export function isValidClaudeCompactModel(model) {
  return typeof model === "string" && model.length <= MAX_COMPACT_MODEL_LENGTH
    && /^[\x20-\x7E]+$/.test(model) && !model.includes(",")
    && model.trim().replace(/\[1m\]$/i, "").trim().length > 0;
}

export function readCompactHeaders(env) {
  const headers = env?.ANTHROPIC_CUSTOM_HEADERS;
  const other = [];
  let model = "";
  for (const line of typeof headers === "string" ? headers.split(/\r?\n/) : []) {
    const colon = line.indexOf(":");
    if (colon < 0 || line.slice(0, colon).trim().toLowerCase() !== CLAUDE_COMPACT_HEADER) {
      other.push(line);
      continue;
    }
    model = line.slice(colon + 1).trim();
  }
  return { model, other: other.join("\n") };
}

// Return only the compact-related fields for both Apply and Manual Config.
export function claudeCompactConfig(model, settings = {}) {
  const { other } = readCompactHeaders(settings.env);
  const previous = settings._10rCompactRestore;
  return {
    _10rCompactRestore: {
      hints: previous ? previous.hints : settings.env?.CLAUDE_CODE_GATEWAY_HINT_HEADERS,
      precompute: previous ? previous.precompute : settings.precomputeCompactionEnabled,
    },
    precomputeCompactionEnabled: false,
    env: {
      CLAUDE_CODE_GATEWAY_HINT_HEADERS: "1",
      ANTHROPIC_CUSTOM_HEADERS: [other, `${CLAUDE_COMPACT_HEADER}: ${model}`].filter(Boolean).join("\n"),
    },
  };
}
