# open-sse

Provider-agnostic SSE engine: one OpenAI-style request → any provider (LLM chat, image, embedding, tts, stt, search), streamed back in the client's format.

## Boundary: this directory is whitelist-locked (hard rule)

`open-sse/` is the provider-agnostic engine; `src/` is the host that drives it. The two must not
bleed into each other, so **diff against `origin/main` is capped to an explicit whitelist**:

```
open-sse/services/optimizerPolicy.js
open-sse/services/optimizerProviderAliases.js
open-sse/services/modelRateLimitCooldown.js
open-sse/services/prefilterTrace.js
open-sse/services/combo.js
open-sse/services/errorSignature.js
open-sse/services/ruleMatcher.js
open-sse/services/errorRouter.js
open-sse/executors/traeQuery.js
open-sse/executors/traeToolProtocol.js
open-sse/config/traeConfig.js
open-sse/config/errorConfig.js
open-sse/executors/index.js
open-sse/providers/registry/index.js
open-sse/utils/sseConstants.js
open-sse/utils/streamHandler.js
```

`open-sse/utils/sseConstants.js` and `open-sse/utils/streamHandler.js` are an authorized targeted
exception (2026-12-20, user sign-off) covering three low-risk stream fixes: the client-facing
`SSE_HEADERS_CORS` group now sends `X-Accel-Buffering: no` + `Cache-Control: no-transform` (the
upstream-facing header groups are untouched); `STREAM-CANCEL` / `DISCONNECT` diagnostics go through
`log.line` while keeping `firstByteSeen` / `keepalivesSent` / `sawUpstreamDone` / `sinceStart`; and
the TTFT keep-alive interval drops from 5s to 1s. All three live inside the engine's stream pipeline
— the pre-first-byte silence window, the downstream `cancel()` timing and the headers handed to the
client are owned there, and the host's `handleChat` only receives the final `Response`, so they
cannot be fixed host-side without duplicating the pipeline (capability/timing, not convenience).

`open-sse/config/errorConfig.js` is an authorized targeted exception (2026-12-19, user sign-off):
`ERROR_RULES` is read only inside `accountFallback.checkFallbackError`, so the host cannot correct
the cooldown semantics afterwards. Without an explicit rule, burst-protection wording
(`RequestBurstTooFast` / `System protection triggered` / `limit_burst_rate`) falls into
`{ status: 429, backoff: true }` and applies exponential backoff to a limit that clears in seconds.
The added rules carry the 8s `BURST_COOLDOWN_MS` and deliberately **no** `channelScope`: that flag
would also open a `channelBlocks` entry (60s first offence, 10min within the escalation window), so
one burst failure ended up in two ledgers with conflicting countdowns (review P1-1). Host-side
counterparts (auto classification + short cooldown defaults) live in `errorSignature.js` /
`errorRouter.js`; `src/sse/services/auth.js` folds burst into that same provider cooldown ledger
(8s base, Retry-After capped at 15s) and never locks the account, so HTTP 429 burst and in-stream
200 burst share one record.

The three error-routing files are an authorized targeted exception (2026-12-17, user sign-off):
`errorSignature.js` normalizes upstream error signatures, `ruleMatcher.js` matches structured
rules only (no bare regex), and `errorRouter.js` evaluates error rules and writes provider-level
cooldowns. `combo.js` invokes them synchronously in its failure branch; the host injects the
rule snapshot, cooldown overrides and event callback via the per-request `ruleEngine` runtime,
so the engine never imports from `src/`.

The last three are a targeted exception (2026-12-17): long conversations used to place
`assistant.tool_calls` + `role:"tool"` results last and silently drop them, and the tool-schema
budget could truncate `read_file`'s required `path`; both made the agent unable to see project
files. The fix has to live in query assembly and the tool protocol layer — `src/sse` only sees
the final HTTP body. Evidence: two live requests logged
`[Trae] query trim reasons: ... tool_history_truncated ...` at `08:28:59` and `08:29:34`, both
HTTP 200, proving truncation is now explicit instead of silent.

Check it with `npm run check:open-sse` (→ `scripts/check-open-sse-boundary.mjs`, accepts
`--base <ref>`, default `origin/main`). It exits non-zero on any other file added, modified or
deleted under `open-sse/`, and it also covers the working tree and untracked files.

Anything outside that list requires **all three**, in order:

1. a written proposal (file, change, reason);
2. why it cannot be done in the `src/sse` host layer (capability/timing only — convenience is not a reason);
3. explicit user sign-off before the commit.

Never do any of these:

- resolve a conflict by taking one side's whole file (`git checkout --theirs`, pasting an old copy);
- ship "restore code" / "revert to upstream implementation" mass-rollback commits — they silently
  erase engine-side fixes;
- `git merge` / `git cherry-pick` an upstream or sibling branch that touches `open-sse/`.

Inside the whitelist, still change only what the task needs: no reformatting, import reordering or
comment rewording.

## Request lifecycle (chat)

`handlers/chatCore.js` → `services/model.js` `parseModel` (resolve `provider/model`) → **pre-translate hooks** (`rtk/` tool_result compress, `rtk/headroom.js` proxy compress, `rtk/caveman.js` system inject — all fail-open) → `executors/index.js` `getExecutor(provider)` → `translator/index.js` `translateRequest` (client format → provider format) → `executor.execute()` (streams upstream) → `translateResponse` (provider chunks → client format) → SSE out.

## Directory map

- `config/` — ALL constants/config (no hardcode elsewhere). `providers.js`/`registry/` (provider defs), `providerModels.js` (alias→models matrix), `runtimeConfig.js` (timeouts, token limits), `*Constants.js`.
- `translator/` — format conversion. `request/<from>-to-<to>.js`, `response/<from>-to-<to>.js`, `schema/` (enums: ROLE, CLAUDE_BLOCK…), `concerns/` (shared logic), `formats.js`+`formats/` (per-format). `index.js` is the registry/entry.
- `executors/` — per-provider upstream call. `base.js` (BaseExecutor), one file per special provider, `index.js` map.
- `providers/` — registry build + `capabilities.js` + `pricing.js`. Entry: `index.js` (PROVIDERS).
- `handlers/` — per-modality cores (chat/image/embedding/tts/stt/search) + sub-provider folders. `chatCore/` has the streaming/non-streaming/sse-to-json handlers.
- `rtk/` — request token-killer. `index.js` compresses `tool_result` content in-place (OpenAI/Claude/Kiro shapes); `filters/` per-tool compressors + `autodetect.js`; `headroom.js` external compress proxy; `caveman.js` system-prompt injector.
- `privacy/` — outbound secret redaction + inbound placeholder restore (issue #90). `secretScanner.js` redacts request strings into deterministic placeholders (HMAC salt → upstream prompt cache stays warm); `streamRestorer.js` reverses them on responses, incl. SSE chunks that split a placeholder mid-token (bounded sliding window). Same contract as rtk/: fail-open, in-place, never throws into the request path. Phase 1 = pure modules + tests; mainline wiring is tracked in the issue.
- `transformer/` — `responsesTransformer.js` (Chat Completions SSE → Codex Responses API SSE), `streamToJsonConverter.js`.
- `shared/` — cross-provider auth/identity: `clineAuth.js`, `machineId.js`, `qoder/`.
- `services/` — `model.js`, `provider.js`, `accountFallback.js`, `combo.js`, `compact.js`, `tokenRefresh/`+`tokenRefresh.js`, `oauthCredentialManager.js`, `usage/`, `projectId.js`, `kiroModels.js`/`qoderModels.js`.
- `utils/` — streamHandler, stream, sse, error, sessionManager, claudeCloaking, clientDetector, proxyFetch (patches global fetch), cursorProtobuf/cursorChecksum, ollamaTransform.

## Conventions

- Config-driven, DRY, camelCase. NEVER hardcode values, models, or block/role strings — use `config/` + `schema/` constants.
- Translator pipeline pivots through OpenAI as the intermediate format. A translator registered on the exact `source:target` pair (e.g. `claude:kiro`) runs as a **direct route**, skipping the lossy double-hop.
- Translators self-register via `register(from, to, reqFn, resFn)` as an import side-effect — new files MUST be imported in `translator/index.js`.

## How to add

- **Provider**: copy `providers/REGISTRY_TEMPLATE.js` → `providers/registry/{id}.js`; add models to `config/providerModels.js`. Generic providers need no executor (DefaultExecutor handles OpenAI-compatible APIs).
- **Executor** (only for non-standard upstream): subclass `BaseExecutor` (override `getBaseUrls`/`buildHeaders`/`buildUrl`/`execute`), register in `executors/index.js` map. `getExecutor` falls back to `DefaultExecutor` when absent.
- **Translator**: add `request|response/<from>-to-<to>.js` calling `register(...)`, then import it in `translator/index.js`. Reuse `schema/` + `concerns/` — don't re-implement parsing.

## Pitfalls

- OpenAI bridge is lossy (thinking, non-base64 images, tool ids, is_error) — prefer a direct route for fragile pairs.
- `registry/index.js` is an auto-generated static import list; regenerate it (don't hand-edit) after adding a `registry/{id}.js`. REGISTRY_TEMPLATE is excluded by design.
- Special binary/protobuf formats (kiro EventStream, cursor protobuf, commandcode NDJSON) don't round-trip through OpenAI — handle in their executor.
- `rtk/` + `headroom.js` mutate the request body in-place and are **fail-open**: any error returns null and leaves the body untouched — never throw out of them. RTK skips `is_error`/`status:"error"` tool results to preserve traces.

## Pre-commit checklist

1. `npm run check:open-sse` — boundary gate; a non-zero exit means a non-whitelisted file changed.
2. `npx eslint .` from the repo root.
3. `cd tests && npx vitest run unit/<touched-area>.test.js` — targeted suites only.
4. Regression judgement: `node tests/__baseline__/verify-no-regression.mjs <results.json>`
   (the full suite is not expected to be green).
5. Provider registry / alias / OAuth URL changes: re-run the `tests/__baseline__/verify-*.mjs`
   baselines and `node scripts/audit-capabilities.mjs --check`.
