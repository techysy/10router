# Changelog

User-facing highlights per release. See [CHANGELOG.md](https://github.com/techysy/10router/blob/main/CHANGELOG.md) for the full developer log.

## Unreleased (ships with next release)

### ✨ New

- **Provider breakdown view in the Usage chart**: Added a `Provider` tab alongside `Tokens`, `Cost`, and `Model Type` (responsive 2×2 grid on narrow screens, 4 columns on desktop), displaying the top 7 providers plus `Other` across all time windows (`today`, `24h`, `7d`, `30d`, `60d`, `all`) using canonical provider display names and custom node labels.

- **Cloud Backup**: added a dedicated "System → Cloud Backup" page supporting Turso, Cloudflare D1, and Supabase at the same time, each with independent credentials, enable toggle, and 1–4320 minute schedule. "Back up now" exports one full-database snapshot and pushes it to every enabled provider (one provider failing does not block the others); "Restore from cloud" lets you pick the source, automatically creates a local safety backup first, then overwrites the local database while keeping the cloud backup connections. Includes step-by-step setup tutorials, the Supabase table SQL, and backup history. Secrets are masked as `***` and encrypted at rest, outbound URLs are restricted to public HTTPS with a 30s timeout and no redirects, and the API only accepts a dashboard session, dashboard password, or valid CLI token. Snapshots contain plaintext provider credentials, so the UI shows a prominent warning to keep your cloud storage private.

### 🎨 UI

- **Mobile viewport polish**: Fixed the mobile sidebar drawer so bottom menu items stay scrollable on short screens, prevented narrow-screen overflow/wrapping in Console tabs (including English with the `↑ Update` badge) and the Management Panel header bar, tightened chart legend truncation and touch targets in `UsageChart`, improved wrapping in Settings update notices, Changelog version headers, and Smart Routing dropdowns/popovers on `375px` screens, and replaced the stray `↑` glyph in the sidebar update banner with a Material `arrow_upward` icon.
- **Unified sidebar badge palette & fnOS in-app update links**: On `fpk` installations, both the sidebar update banner and the Settings "Check now" area now link directly to `Console → Management Panel` ("Go to Console to update") instead of directing users to manually download `.fpk` files from Releases. Replaced the jarring side-by-side red dot and green `NEW` pill on the Console item with mutually exclusive semantic badges (`↑ Update` when an update is available, `NEW` otherwise). Added `NEW` badges to Smart Routing and Model Tools, and unified all sidebar and management-panel badges on theme-aware `ui-tone-success` / `ui-tone-warning` styles for better contrast across light, warm-glass, dark, and Brutal themes.
- **Theme-wide chart contrast and readability polish**: Darkened pale light/warm/Brutal/light-glass `--chart-*` series hues (amber, emerald, cyan, lime, etc.), lifted Nord `--chart-4` and `--chart-other` while separating `--chart-8` from `--chart-1`, so all theme series achieve ≥ 3.0:1 contrast. Bound `CartesianGrid` to `var(--color-border)` with per-theme grid opacity (subtle dark ink tint on light glass), and unified axis tick, Tooltip surface/text (`--chart-tooltip-bg` on glass themes), and `activeDot` border styling across `UsageChart` and `PxpipeClient`.

## v1.9.1 (2026-12-31)

### ⚠️ Changed

- **Delisted & hid LobsterAI (`lobsterai`) and its built-in check-in**: Due to account-ban risk, LobsterAI has been hidden from the provider list and add-provider picker, and its built-in check-in in 10Router (Experimental toggle/auto scheduler and manual buttons) has also been delisted (direct API calls return HTTP 410). Please use it directly inside the official LobsterAI client; daily check-ins can still be completed in CreditDaddy. Existing connections, historical usage stats, and desktop usage import (`export-usage.mjs --source lobsterai`) remain compatible — disable or delete active connections manually to stop proxy traffic.

- **Delisted & hid Meoo (`meoo`) and its built-in check-in**: Because daily check-in no longer grants credits and the API is unusable, Meoo has been hidden from the provider list and add-provider picker, and its built-in check-in in 10Router (Experimental toggle/auto scheduler and manual claim button on the connection card) has been delisted (direct API calls return HTTP 410). Existing connections and historical usage stats remain compatible — disable or delete active connections manually to stop invalid requests.

- **PhanthyCode (`phanthycode`) disables implicit check-in and strengthens ban-risk notice**: To reduce account-ban risk, quota checks are now strictly read-only and no longer trigger implicit daily-login claims. The provider notice has been strengthened to highlight high ban risk (community reports of immediate suspension and upstream reference plugin removal). Also fixes the OAuth `postExchange` device-credential double-nesting bug with backward compatibility for legacy nested records.

### ✨ New

- **SenseTime Raccoon check-in slider unified on pure Web popup**: The Experimental check-in status card now reuses the same-origin `/api/oauth/xiaohuanxiong/captcha` popup across Web, NAS, Docker, and desktop builds, adding popup-blocked/cancel handling, the 2026-12-27 risk notice, and `ConnectionRow` `postMessage` listener fixes.
- **Remaining credits badge & Xiaohuanxiong credit deduplication (#263)**: Prevents double-counting Xiaohuanxiong `available_points` with its breakdown buckets, adds a remaining-credits badge on connection rows, and adds `provider` filtering on `/api/usage/quotas`.
- **Embedded fnOS management panel & Console menu**: On `fpk` installations, embeds the loopback fnOS management panel under a Console tab via the always-authenticated same-origin `/api/fnos-panel` proxy (with a `NEW` badge), handling unauthenticated `401` login prompts and same-host cross-port iframe embedding.
- **Command Code Free filter & official pricing**: Adds a `Free` filter pill and official pricing for all 119 chat models.
- **Configurable Request Limits & offline npm CLI bundle**: Defaults `promptTokenHardLimit` to `auto` (tracks model/combo window when > 200K), exposes a Request Limits card in Settings (`0` disables), and adds an offline-ready npm CLI packager (`*-offline.tgz` attached to releases).

### 🔄 Improved

- **CodeBuddy International (`cbai`) synced latest limited-time free promos**: following the international client screenshot, added `GLM-5.3-Flash` (retaining `0.08x` base rate) and extended `DeepSeek-V4.1-Flash` (retaining `0.11x` base rate) to the limited-time free window (`Dec 31–Jan 14`, daily free allowance, higher quota for subscribers; automatically reverts to standard rates on `2027-01-15`). `Hy4.1 flash` remains `new` + limited-time free (`0.00x`, promo ends `Jan 31`).
- **CodeBuddy CN (`cbcn`) synced latest limited-time free promos**: following the latest CN client screenshots, added limited-time free windows (`Dec 31–Jan 14`, daily free allowance, higher quota for subscribers; automatically reverts to standard rates on `2027-01-15`) for `GLM-5.3-Flash` (retaining `0.08x` base rate; removed obsolete `subPriority` badge) and `DeepSeek-V4.1-Flash` (retaining `0.11x` base rate and off-peak discount note; updated note to `V4.1-Flash-1214`). `Hy4.1 flash` promo window was re-confirmed unchanged (`Dec 1–Jan 31`).

### 🐛 Fixed

- **Fixed missing unread dot on Announcements & offline cache fallback**: `normalizeFeed()` now accepts both `{ items }` envelopes and already-normalized cached arrays stored in `localStorage`, restoring the header unread badge count and offline fallback for existing browser caches.
- **Avoid double-counting claimed pushes and summary credit packs**: Prevents claimed push packs and `summarizesDetail` summary rows from being counted twice across the provider detail and quota views.
- **Combo `fallback` strategy preserves member order (#261)**: Exempts `fallback` from provider-level rotation without advancing the rotation cursor to protect prompt-cache hit rates.
- **Account-scoped 403 cooldowns no longer trip the whole provider (#267)**: Exempts provider-wide skipping when `lastScopeKind === "account"` and a healthy sibling account exists so traffic rotates at the account layer.
- **PhanthyCode connection test probe (#269)**: Adds a read-only catalog probe so the Test button stops returning `Provider test not supported`, with single-shot refresh persistence on 401/403.
- **Trae OAuth callback state & error redaction**: Forwards `session.state` during callback exchange and redacts JWTs, Bearer headers, and token fields from error messages and logs.
- **Token hard limit evaluated after auto-compaction**: Runs hard-limit checks after compaction (skipping internal summary calls) to avoid false `hard limit (200000)` rejections on long chats.
- **Inline QR rendering & desktop account-slot scoping (#259)**: Renders Xiaohuanxiong QR codes inline and restricts desktop account slots to Google-login providers (removing AutoClaw desktop slots).
- **AutoClaw intl/CN catalog split & live sync**: Splits intl and CN model lists, promotes `zai_glm-5.4`, adjusts intl `zai_auto-fast` to `0.7x`, adds CN `zai_glm-5.3-flashx` (`1.4x`), and aligns 1M context capabilities.
- **Desktop secondary verification popups & live session-pool refresh**: Permits isolated visible child popups for manual verification with recursive navigation guards and refreshes the session pool modal and provider page on `cookie-site:captured`.
- **Drain leak fix & label polish**: Releases `pendingRequests` on `[DONE]`/`AbortError` (unblocking fnOS auto-updates), renames `mirasim` display label to `Mira`, and adds missing zh-CN/zh-TW literals for profile routing and SSO cards.

### 🎨 UI

- **Redesigned Change Log modal layout and readability**: Rebuilt as collapsible version cards with semantic category badges and structured entry rows. Expands the latest section by default (up to 8 entries with one-click expand for remaining items and long descriptions), adds "Latest", "Current", and "Online latest / Bundled copy" source badges plus Expand/Collapse all controls. Uses a safe React inline tokenizer across light, dark, glass, and Brutal themes, and fixes the `marked` `renderer.link` sanitizer in the full `CHANGELOG.md` view.
- **Four-tier color coding for model credit-multiplier badges**: Provider detail model rows now color multiplier badges by tier — green (`success`) for `0x` / free, sky blue (`sky`, distinct from `info` subPriority badges) for `(0, 0.5)`, neutral (`default`) for `[0.5, 1.0]`, and amber (`warning`) for `> 1.0` — across light, dark, and Brutal themes.
- **Settings reorganized into a fluid 2-tab layout**: Merges Routing & Network and Request Limits into General alongside Security & Sign-in with URL sync and consistent fluid width.
- **Provider detail notice polish & collapsible long notices**: Collapses `notice.notices` entries longer than 80 chars behind a more/collapse toggle, tightens header-to-notice spacing, applies warning semantics to risk/ban banners, and strips duplicate leading warning icons.

## v1.9.0 (2026-12-29)

### ⚠️ Changed

- **Retired Atria Dawn (`atria`)**: Upstream returned `HTTP 410 Service retired`. Existing active `atria` / `atria-asi` connections are automatically deactivated on upgrade without deleting history or credentials.
- **Provider Thinking dropdown is now a pure default**: It no longer overrides explicit client settings (priority: model suffix > client explicit value > dropdown default > upstream default). `auto` no longer sends `effort:"auto"` to OpenAI-wire endpoints.

### ✨ New

- **Plan-tier & model mode bars**: Command Code syncs 119 latest models with cumulative `Go / GOAT / Pro / Max` enable/disable toggles; CodeBuddy CN/Intl, tagged providers, and Token Harbor add bulk Standard / Free Promo / Discount / Subscription Priority / Paid mode controls.
- **Usage by Provider & consolidated navigation**: Usage Overview adds a "Usage by Provider" breakdown with LobsterAI import mapping and custom compatible provider grouping. Security moves into Settings and Token Saver moves under Experimental.
- **New providers & catalog refreshes**: Added TrustedRouter and MartLLM (API key); moved Token Harbor to API key and refreshed Token Harbor, River AI, and Kimi catalogs.
- **fnOS updater panel v1.1.2**: Switched to GitHub Releases with SHA256 verification, downgrade protection, download progress, and stall watchdog.
- **Announcements modal**: Displays 5 items by default with an expandable toggle (up to 10 items).

### 🐛 Fixed

- **Combo disabled models & nested capability checks (#258)**: Combo and nested sub-combo `disabledModels` now filter `capacityAdapter` and `capabilityFallbacks` seats too; nested combo members are expanded before multimodal capability checks so the global vision pool no longer jumps ahead of capable nested combos.
- **Provider links & OAuth parity**: Fixed GLM API key URL and OAuth poll error reporting; fixed 9 broken/misconfigured URLs (`alicode-intl`, `volcengine-ark`, `kilo-gateway`, `fireworks`, `blackbox`, `searchapi`, `serper`, `mimo-desktop`, `xiaomi-mimo`); fixed missing OAuth handling for `grok-cli`, `qoder-cn`, `qwenwork*`, `minimax-code*`, and `trae-cn`.
- **Privacy redaction & context trimming**: Skipped bare base64 payloads inside media blocks (#256) and preserved recent tool results and required schemas in Trae history trimming (#249).
- **Smart Router, Model Tools & Check-in Dashboard**: Added true AbortController first-byte timeout aborts, excluded nested combos and delisted leftovers from provider shielding, scoped Check-in KPIs to auto-enabled channels with neutral Loomy state, unified theme contrast across light/warm glass/dark/Brutal themes, and upgraded Nemotron/Mistral/Kimi/MiMo family icons.

## v1.8.9 (2026-12-26)

### ⚠️ Changed

- **Retired ZCode Start Plan proxies and campaign reward switch**: removed `zcode-cn`, `zcode-free`, their UI entry points, and the "ZCode campaign reward" toggle and background scheduler on the Experimental page; official paid GLM Coding Plan lines (`glm` / `glm-cn` API key and OAuth) remain completely intact. Any existing active `zcode-cn` / `zcode-free` rows in the database are safely deactivated on upgrade (without deleting rows, credentials, or usage history) so they cannot fall back to another upstream.

### ✨ New

- **Jina ecosystem unified gateway MVP (#243)**: added end-to-end Jina support across Reader (`r.jina.ai` via `POST /v1/web/fetch` with JSON envelope parsing, allowlisted `provider_options`, and opt-in budget-capped `jina-ocr-v1`), Search (`s.jina.ai` via `POST /v1/search` with usage recording), Rerank (`jina-reranker-v3` and multimodal `jina-reranker-m0`), and Decision (`jina-decision-v1`); `jina-reader` now reuses the `jina-ai` API key via `credentialFallback` with a lightweight embeddings probe, provider icon mapping, and localized 10M starter-token quota notice.

- **Combo pipeline overhaul & diagnostic preview**: combos now switch to the next healthy member on `406 / 413 / 415 / 422` and explicit incompatibility/overflow errors without cooling healthy accounts; provider-level disabled models now filter consistently across combos and Router candidates (including alias normalization); fixed nested combos dropping the `router` strategy, added cycle/depth guards, and switched strategy saves to atomic per-combo patches with rename/delete cleanup; added Hermes identity neutralization for AutoClaw 2.x; combo cards now surface disabled members and include a Diagnose modal (with optional Router dry-run).

- **Xiaohuanxiong live model catalog discovery and risk-control recovery (#226, thanks @sansenjian)**: fetches the live `model_catalog` with context/output limits, multipliers, tags and capabilities (falling back to the static roster on failure) and adds one-click import on the provider page; `429 / 200109` risk-control responses now lock the entire account for 30 minutes and run a lightweight background probe every 30 minutes before returning the account to rotation.

- **New provider: Hopscotch (#225, thanks @robpalumbowow)**: added Hopscotch (`https://api.hopscotchlabs.ai/v1`), an OpenAI-compatible API-key router, with 3 anchored models (`z-ai/glm-5.3`, `z-ai/glm-5.3-flash`, `google-aistudio/gemini-4-neon`) and live model-catalog fetching.

- **Check-in status dashboard at the top of the Experimental page**: sits right above the 11 check-in toggles so you can inspect status, spot issues, and retry without leaving the page. Shows today's KPI counts (checked in + credits, already done, pending, need CAPTCHA, failed, auth cooling), clearly badges manually disabled connections that still check in, lets you filter and expand per-account details, and adds one-click "Run pending" plus per-provider retry (with a direct link to the provider page for Xiaohuanxiong slider verification).

- **CodeBuddy international (codebuddy.ai) can now check in daily too**: 10Router only wired the daily check-in for the CN site, leaving the international side empty — but the two are not the same thing. What was retired earlier was the international *daily active session* probe (one free chat request per day to qualify for an active-user gift, which the upstream later dropped); the check-in endpoint itself has always been there on the international side. International accounts now get their own check-in channel: turn on "CodeBuddy Intl auto daily check-in" in the Experimental page and the scheduler claims the day's free credits for every international account every ~2 hours (±10 min jitter), once per day per account; you can also hit "Check in now" on the CodeBuddy international provider page, and the result says how many credits were claimed. The CN-side compensation/gift campaign has no international counterpart, so that page offers the check-in button only.

- **December model additions & Kimi K3.2-Flash**: added `gpt-6.3-astra` (OpenAI), `gemini-helium` (Gemini), and `MiniMax-M4-Highspeed` (MiniMax global/CN); synced 13 new models to `opencode-go` and 25 new chat models to `opencode-zen` from live public catalogs (including `deepseek-v4.1-flash-fast`, `glm-5.3-fast`, `kimi-k3.1-pro-fast`, `muse-ember-1.1`, `subq-savant-1.4-free`); registered `kimi-k3.2-flash` on CodeBuddy CN/Intl, QwenWork CN, and OpenCode Go (1M context, exact $0.30/$1.20 pricing so it never falls back to the 10x K3 wildcard); and aligned CodeBuddy CN/Intl to the 2026-12-22 client roster (CN adds `MiniMax-M4-Highspeed` / `Qwen4-Max` and shifts `Hy4 flash` free promo start to Dec 1; Intl adds `GPT-6.3-Astra` / `Qwen4-Max`, marks `DeepSeek-V4.1-Flash` Dec 1–31 free promo, and unlocks `Kimi-K3.1-Pro`).

- **AutoClaw daily check-in switched to v2 card API**: now reads `asset-operation/api/v2/checkin/card` and claims via `/claim` (idempotent, with host failover); the legacy task endpoints are used only as a transport-layer fallback, and streak/reward state follows the Beijing business-day card.

- **Hot-toggle for CodeBuddy 11128 request-shape diagnostics**: added an Experimental-page switch for sanitized 11128 diagnostic logging so it can be turned on without restarting or editing env vars.

### 🔄 Improved

- **Moved campaign rewards into Standalone switches with a minimalist layout**: standalone campaign switches (such as CodeBuddy CN compensation) no longer duplicate inside the top 4-column check-in grid, keeping only the toggle, description, and manual Claim button with a dismissible transient result notice.
- **Completed missing i18n strings for Combos & Diagnose modal**: localized the Diagnose Combo modal, combo form validation/hints, and media combo detail labels in both zh-CN and zh-TW.
- **Redesigned the Check-in Status Dashboard layout and density**: consolidated the sparse 6-tile KPI row into 4 high-density overview tiles (accounts tracked, completed today with segmented progress bar, credits today with top source, and attention/issues); merged the fragmented 3-group grid into a unified responsive 4-column card grid (with category filter tabs for All types / Daily sign-in / Auto grant plus hidden empty count) to eliminate orphan holes; added real provider logos, segmented progress bars, and aligned key-value metric rows on every card while giving healthy cards a clean neutral surface so errors and pending items stand out immediately.

- **Sorted check-in tiles with enabled healthy items first and disabled items last**: within each group, auto-on healthy tiles now appear first, followed by auto-on pending/attention tiles, and auto-off tiles move to the end; added `self-start` alongside `items-start` so expanding one tile never stretches sibling cards in the same row.

- **Aligned the merged check-in card with 10Router's native UI language**: replaced cool off-palette colors (`emerald`/`sky`/`rose`/`slate`/`orange`) and rainbow KPI borders with 10Router's warm coral primary and semantic `green`/`blue`/`amber`/`red` surface tokens; switched header actions to the shared `Button` component; replaced custom pill switches on the 11 daily tiles with the standard `Toggle` (`size="sm"`) and `border-primary/40 bg-primary/5` active highlight; and aligned nested tile radii to `14px` (`--radius-pill`) so the card matches "Standalone switches" and "Security" below.

- **Merged "Today's check-in status" and "Daily check-in / credit claim" on the Experimental page**: removed the duplicated 11 large toggle cards below and consolidated them into the single top card. The grid opens by default with the "Daily sign-in" and "Granted daily" groups, live enabled count summary, and "Show/Hide empty items" toggle. Each card's "Auto ON / Auto OFF" pill is now clickable to toggle the automation directly (with loading state and error reporting). Compact tiles keep only title, counts, auto switch, retry, and expand controls, stay collapsed by default (including items that need attention — click the arrow to expand), and move long descriptions to hover tooltips and the top of the expanded panel. CodeBuddy CN compensation remains exclusively controlled in "Standalone switches" below and appears read-only only when enabled or populated.

- **CodeBuddy CN & Intl synced to `Hy4.1 flash`**: following the latest client roster (upstream `hy4flash` now auto-routes to 4.1), renamed `hy4-flash` to `Hy4.1 flash` on both CodeBuddy CN and Intl (`0.00x` limited-time free extended through 2027-01-31; CN window `Dec 1–Jan 31`, Intl window `Nov 16–Jan 31`). The existing `hy4-flash` ID is kept for compatibility, and capabilities/pricing entries were added for `hy4flash` and `hy4.1-flash` passthrough IDs.

- **CodeBuddy Intl `Kimi-K3.2-Flash` 3-day free promo window**: kept the `0.10x` base multiplier on `codebuddy-intl` and added the `Dec 23–Dec 26` limited-free window (auto-reverts afterwards); CN stays at `0.10x`.

- **Manually disabled connections now keep running daily check-ins and credit claims**: all 11 daily check-in / credit-claim automations on the Experimental page (MiniMax Code, Trae CN, AutoClaw intl/CN, Lingxi, QuWork, LobsterAI, CodeBuddy CN incl. compensation, CodeBuddy Intl, Meoo, Qoder intl/CN, and SenseTime Raccoon / Xiaohuanxiong) now include manually disabled connections (`isActive = false`), so pausing a connection from inference traffic no longer forfeits its daily credits. Disabled connections still never receive inference traffic, and token refresh or check-in writebacks never re-enable them; existing needs-reauth cooldowns, daily deduplication, retry backoff, and CAPTCHA/slider markers remain intact.

- **Updated CLI proxy fingerprints**: Claude Code cloaking now reuses the shared `CLAUDE_CLI_VERSION` instead of hardcoded `2.1.92` (floor bumped to `2.1.353`); OpenCode default UA bumped to `opencode/1.19.6`; legacy `0.26.7` Copilot headers in OAuth/usage/models paths aligned to `0.38.0` / `vscode/1.110.0`; Antigravity IDE fingerprint bumped to `2.42.0`, and CodeBuddy (global/CN) bumped to `2.191.3`.

### 🐛 Fixes

- **Added standalone `Codiv`, `v1m`, and `THX` decision-model families**: grouped `openjev-*`, `laya-1.0`, `verdict-1.4`, `clm-v0.1`, `jevk5-0.3`, and `clef-flash-1.0` under `Codiv`; `rev-latest` and `v1m-decision-engine` under `v1m`; and `thx-01` under `THX`, reusing their existing provider logos with the `Decision` badge (leaving chat model `diffusiongemma-26b` unaffected).

- **Added `Jev` and `Rerank` families, category badges, and fixed `Drex` card icon passthrough**: `jev-1.13-free` / `typesafe/jev-1.13` now group under `Jev`, and `rerank-v4.0-pro` / `jina-reranker-*` / `bge-reranker-*` now group under `Rerank`; Active Model Families (24h) and the by-model usage table now render dedicated `Decision` and `Rerank` badges (with matching fallback icons when no PNG logo exists), and `ActiveModelsDigestCard` now preserves `iconSrc` and `kind` on grouped entries so `Drex` loads `/providers/drex.png`.

- **Grouped `Drex` as a standalone model family**: decision models such as `drex-v1.0`, `drex-v1.1`, `drex-v1.5`, `drex-latest`, `drex-max`, and `drex-v2.0` now appear under their own `Drex` family with the existing official Nace Drex logo across Active Model Families (24h), usage charts, and the by-model table instead of falling into "Other".

- **Aligned Qoder/Xiaohuanxiong check-in classification and added Loomy 2.0 check-in (#241)**: fixed Qoder and Xiaohuanxiong check-in status classification, updated Loomy usage parsing, and wired Loomy 2.0 daily check-in.

- **Synced Xiaohuanxiong daily check-in fixes and eliminated spurious slider prompts**: moved qualification checks to `office/v3/setting_info` (with `org/user/office/v1/setting_info` fallback for org accounts; HTML 404 no longer triggers false session-expired errors); preflight `setting_info` before `prepare`/`claim` so claims made on the official site are recognized immediately; corrected `1000204` to `already` (instead of triggering another slider prompt) and aligned `1000202` (`captcha_unavailable`), `1000203`/`1000207` (`expired`), and `1000205` (`processing`); stopped memoizing `need_captcha` / `captcha_unavailable` into `xiaohuanxiongDailyDone`; synced upstream claim state on usage refresh and manual claims; and showed a green check icon for `already` on the connection card.

- **CodeBuddy 11140 per-account risk control no longer trips the whole provider**: `403 [11140]` now skips useless token refreshes and cools only the affected account for 30 minutes so healthy sibling accounts keep serving traffic.

- **Custom node prefix validation now matches runtime aliases (#227/#228)**: built-in `aliases[]` spellings (such as `gweb`, `sf`, `th`, `b.ai`) are now rejected during node creation with the conflicting built-in provider named, instead of silently routing requests to the wrong provider and returning 404; existing conflicts show a red rename warning.

- **fnOS management panel path resolution fixed**: `cmd/main` now locates `dashboard.js` relative to its own script directory first instead of failing with `MODULE_NOT_FOUND` when fnOS sets `TRIM_APPDEST` to `@appcenter`.

- **CodeBuddy frequency limits now lock for as long as the upstream says**: when CodeBuddy rate-limits a request, the upstream error states exactly when the allowance frees up — but 10Router always locked for 30 minutes, and every 10-minute usage refresh unlocked the account early just because the points package still had credit, so the next request hit the same limit seconds later. The lock now follows the upstream reset time, and the connection row says it in one short line ("Frequency limit reached. Resets at 23:36.") instead of hiding the time behind a truncated error message.

- **"Update via desktop shell" now says why it failed**: when the dashboard is not signed in, the update hand-off to the desktop shell is refused — but the page always reported "Could not notify the desktop shell", which looks like the tray never got the message. It now asks you to sign in (with a login link), or explains that only the desktop (tray) install can take the update over and points you at the Releases page otherwise.

- **QuWork accounts synced in no longer fail with "No llm_token"**: a QuWork account pushed to 10Router by account sync always came up red and could not run inference — the sync carried the account token but not QuWork's inference key (llm_token), which is only issued at login and never rotated, so no refresh could recover it. The import now stores the inference key too and the connection is usable right away.

- **Qoder requests now carry the thinking budget and context window**: the Qoder adapter used to forward only the output length, so the thinking budget, thinking switch, temperature and stop words were all dropped — the upstream never learned how long to think, and long conversations could end early. Those parameters are now sent under the official Qoder client field names (including the thinking budget and the selected context window tier).

- **Claude-shaped requests to Claude-compatible endpoints no longer fail with 400**: a Claude request with an explicit thinking tier used to get an OpenAI-style thinking field injected, which some Claude-compatible upstreams reject with 400 and the whole call failed. Such requests now use Claude's own thinking format; OpenAI-shaped requests behave exactly as before.

### 🎨 UI

- **Tightened capsule-style sidebar nav row spacing**: reduced sidebar navigation row vertical padding (`--nav-py`) from `8px` to `6px`, preserving the pill breathing room while saving ~`72px` of vertical height for smaller screens and shorter windows; classic fallback mode (`4px`) is unchanged.

- **Replaced the Brutal theme icon with a sharp lightning-bolt outline SVG**: swaps out the generic `palette` placeholder for a sharp-cornered lightning bolt matching the Neo-Brutalism style, across both the theme toggle button and the Profile theme selector (`ThemePicker` cards are unchanged).

- **Replaced the Dracula theme icon with a custom bat outline SVG**: swaps out the moon glyph (previously `nightlight`, easily confused with standard dark mode) for a classic spread-wing bat outline matching the header icon stroke weight, across both the theme toggle button and the Profile theme selector.

- **Removed outdated NEW badges from Media Providers in the sidebar**: dropped the `NEW` badge from Music, System One, and Rerank; the parent Media Providers `NEW` badge now hides automatically as well.

- **Unified model families across Usage chart and table**: extracted shared family-normalization, brand-label, and vendor-logo rules so the Model Type chart, the Usage by Model table, and the Endpoint page cards follow one source of truth; raised the chart legend cap from 6 to 8 (matching the server's top-7 + Other split so rank 6–7 families like `Kimi` stop falling back into `Other`); reordered light/dark `--chart-5..8` slots to eliminate the indigo/violet collision (e.g. `MiniMax` vs `Gemini`); grouped the Usage by Model table by vendor family with logos, canonical labels, and expandable model rows; and removed broken `moonshot`/`grok` logo references.

- **Model-family grouping and legend polish**: the Model Type chart on the Usage page previously leaked raw routing prefixes and underscore variants (e.g. `zai_glm-5.3-flash`, `zaicoding_glm-5.3`, `tdpsk_deepseek-v4`, `qwen3.8_flash`, `minimax_m4`) and split same-brand aliases (`hy4` vs `hunyuan`, `qwork` vs `qwen`). It now strips routing prefixes and `_`/`:` separators, folds brand aliases (`hy`→`hunyuan`, `qwork`→`qwen`, `chatglm`/`zhipu`→`glm`), and renders proper brand casing (`MiniMax`, `DeepSeek`, `Qwen`, `Hunyuan`, `Gemini`, `GLM`) in the legend and tooltip. The Endpoint page's Active model families (24h) card also folds `Hy4` into `Hunyuan`.

- **Announcements dialog readability, sorting and cleanup**: announcement cards moved from full-card translucent tints to neutral surfaces with a colored left accent bar, localized level pills (Urgent / Attention / Promo / New feature / Note), higher-contrast body text and right-aligned dates. Sorting now pins `critical` entries at the top and orders the rest by date descending. Expired promos and older v1.8.5 feature notices were removed, keeping only active or action-required items.

- **Unified Feishu icon and shorter names in the sidebar chat-group menu**: the `10router` and `CreditDaddy` entries now share the same wireframe Feishu SVG icon (distinct from Telegram's paper plane) and drop the redundant `"group"` suffix to match `Discord` and `Telegram`; invite links are unchanged.

- **Import/Export and the check-in button no longer replace each other**: on the CodeBuddy provider page, turning on auto check-in used to swap the Import/Export buttons for the check-in button, with a note on the Experimental page telling you to turn check-in off to get them back. Both button sets now show at once and the note is gone — the migration path no longer disappears just because check-in is on.

- **Dashboard now uses a floating-capsule look**: the sidebar is no longer a full-height strip glued to the edge — it is a rounded panel with breathing room and a soft shadow; the selected nav item is a rounded highlight pill rather than a square tinted block; and the page canvas is now a slightly deeper soft tone with a very faint brand-tint wash, so white cards float on it instead of sitting flat on a slab of colour. Every card on the CLI Tools page became its own rounded white card — icon in its own rounded tile, a small capsule badge under the title (Not installed / Guide / MITM), a light chevron on the right — and the Experimental page picked up the same corner language while keeping its grouping and three-column layout. Both light and dark themes are adapted (in dark, the canvas goes deeper and the cards lift by getting lighter). Purely visual: no behaviour, API or data changed.
- **Announcements now stack in a single column**: the announcements dialog used to lay its cards out in two columns on desktop, squeezing each announcement into half a column — the title wrapped constantly and the body read as a series of narrow strips. Announcements now stack in one column, each taking a full row, with the title, date, body and "Learn more" reading top to bottom as one block; the cards fill the dialog's content width, so there is no dead space on either side. The number of announcements, the unread dot and the "latest 10 only" rule are unchanged.
- **Experimental page regrouped by purpose and widened**: the Experimental page used to stop at two columns, squeezing a dozen check-in cards into the middle of the screen with dead space on both sides and a lone card on the last row. It now runs nearly the full content width and is split by what each switch actually does — **daily check-in / credit claim**, **standalone switches** (OAuth import/export, CodeBuddy CN compensation, request-shape diagnostics, each tagged with what it is: credentials / campaign reward / diagnostics) and **security** (local-only access plus the exposure readout). The check-in group is further split by where the points come from: **daily sign-in** (the account signs in; the scheduler posts the sign-in endpoint) versus **granted daily, nothing to press** (the provider hands them over on login or through a daily activity claim). Each group header shows a live "N of M enabled" count, so it is obvious at a glance which automations are running. The column count follows the container width (one narrow, two mid, three wide) instead of the viewport, so the dashboard sidebar no longer skews it. The SenseTime Raccoon daily-points card also gained the wording it was missing. No switch changed behaviour or its stored key.

## v1.8.8 (2026-12-17)

### ✨ New
- **Model limits for hand-made provider nodes, with automatic upstream detection**: model rows of hand-made (OpenAI/Anthropic-compatible) nodes had no limits editor, and a window reported by the upstream `/models` was dropped — a 4M-context model showed up as 200K in `/v1/models` and inside combos. The context window and max output can now be set per row, and the window an upstream reports (OpenRouter / vLLM / Anthropic / Gemini spellings) is detected at import time; a manual value always wins.


- **Daily points claim for SenseTime Raccoon**: when the provider was first added in v1.8.4, probing 13 candidate paths all returned 404 and we concluded the site had no daily check-in — the paths were simply wrong. The current v2 endpoints are `POST /points/v2/daily-claim/prepare` (returns a claim_token) followed by `POST /points/v2/daily-claim` (with claim_token + captcha_param). The connection card now has a "daily points" button: when risk control is relaxed it claims straight away; when Aliyun's slider CAPTCHA is required it opens a verification window and continues automatically with the same claim_token once you pass. You can also turn on "Raccoon auto daily points" under Settings → Experimental to let the scheduler try a frictionless claim every 2 hours (±10 min jitter); accounts already claimed, already checked in, or waiting on a manual CAPTCHA are not retried that day, and failures are not recorded so the next tick tries again.

- **PhanthyCode provider**: sign in with your PhanthyCode account via OAuth (alias `pc`) — paste the `code#state` string from the success page back into the dashboard. Live model catalog and quota included. Note: using a third-party client may violate PhanthyCode's terms and can get the account banned; the gateway must be the only refresher for the connection.

- **PhanthyCode's "Get API Key" now opens the referral signup page**: the two "Get API Key" buttons on the provider page used to point at the site home; they now point at the site's own invitation landing page. Signing up through it adds 3,000 bonus credits on top of the free-tier credits for the new account, and 3,000 per invitee for the inviter (up to 20 invitees); the invite-code field can be left empty when entering through the link.

- **PhanthyCode model multiplier badges**: the official model picker has a 倍率 (multiplier) column derived from the account's points, and the dashboard showed no multiplier at all — users had to go back to the site to compare. Both the provider page and the combo picker now badge every model: the standing free model (Phai-A1) and the limited-time free model (Phanthy-fast, labelled "限时免费") get a green `free` badge, everything else gets its multiplier (0.04x–1.67x), and models whose price the site does not publish get no badge rather than being mislabelled free. The newly listed `Phano-6.3a` is added too.

### 🎨 UI

- **Active model families now counts a rolling 24 hours**: the "active model families" card on the Endpoint & Key page counts a rolling 24-hour window (now-24h ~ now) instead of the calendar day, and the label follows suit. The card no longer empties out and refills at local midnight. The per-key daily quota figures keep their local-midnight boundary.

- **CreditDaddy entry in the sidebar**: a new "CreditDaddy" row under Community opens a short explainer first — CreditDaddy is the companion app for AI coding accounts (multi-account management and daily credit claiming) — and only jumps to the download page on demand.

### 🐛 Fixes
- **Raccoon check-in CAPTCHA and proxy risk control**: the check-in request headers did not match the site's own front end, which made upstream risk control fire (429 / 200109); and the server did not require a non-empty CAPTCHA parameter, so an empty one counted as a successful claim. The headers now match the site, and an empty CAPTCHA is reported as "needs the slider" instead of a false success.

- **Model tests no longer fail on the wrong API key**: with every key restricted to a model allow list, the test used to pick any key and could hit a 403 "model not allowed", looking like the model was broken. It now picks a key that actually allows the model and shows the failure reason under the model row.
- **Non-streaming requests no longer hang forever when upstream stalls**: Responses-style providers (Codex, etc.) that stream then aggregate into a single answer used to wait indefinitely if the stream stalled; now two minutes without new data is a timeout, the upstream is cancelled, and a combo or backup account takes over.
- **Claude Code can route conversation compaction to a chosen model**: the CLI tools page gains a Compact Model field — Claude Code 2.1.273+ can generate its compaction summary with a different model than the chat one (e.g. a cheaper model does the compressing). Clear the field to restore the default.
- **Auto-unlock once upstream quota recovers**: after an account is rate-limit-locked, opening Usage and finding capacity again releases the matching model locks immediately instead of waiting for the original deadline. Only 429-style limits; sign-in expiry and other states are untouched.
- **Ollama garbled CJK/emoji fixed**: a Chinese character or emoji landing on a network chunk boundary used to render as a replacement character; this is fixed.

- **The version number could still read as the old one after an upgrade**: chunks left over from the previous build were copied into the new installer, and a desktop window that hit its cache kept rendering the old version string (you could install the new build and still see the old number). Packaging now wipes the previous build output first, so the bundle only contains the current build's chunks; a hard refresh in the window clears it if you hit an old cache.
- **Mid-conversation `system` messages no longer cause 400s on Claude-format requests**: newer Claude Code builds put environment updates and similar notes into the message list as `role:"system"`. They used to be forwarded verbatim to Anthropic-compatible channels such as DeepSeek, which reliably answered 400 when thinking was on and the history contained a tool call. Such messages are now folded into the neighbouring user turn (not moved into the system prompt, which would invalidate the prompt cache), and a trailing `system` message no longer silently turns thinking off.
- **Synced calls now count in "Active model families (24h)"**: synced/imported usage carries no API key, so the card's statistics excluded it entirely (in a live check, not one Antigravity call in the last 24 hours showed up). Such rows are now grouped under a separate "no key" bucket and take part in the family statistics; each key's own numbers are unchanged.
- **Tool calls restored on Trae streams**: tool-call markers split across streamed output chunks were being flushed out too early, so the pieces never reassembled — no structured tool calls were ever produced, and clients saw a model with no tool ability. The buffer now flushes only when the whole stream ends.
- **Long Trae conversations no longer leak ghost sessions**: Trae's upstream has a hard limit on the message body; over-limit requests are rejected but still leave a quota-consuming ghost session behind, so long conversations could slowly eat up an account's parallel-session allowance. The gateway now trims the body below the limit before sending (tool instructions and the latest turns are kept, middle turns are dropped with a marker), maps rejection codes to content vs. parallel-limit handling, serializes session creation per account, and cleans up sessions that did not run to completion.
- **Firecrawl web fetch moved to the new endpoint**: Firecrawl has retired its legacy scrape endpoint. The gateway now targets the official v2 endpoint and honors a per-provider base URL override (for self-hosted instances); the connection-validation probe has been adapted to v2's strict parameter validation.

## v1.8.7 (2026-12-10)

### ✨ New

- **GLM-5.4 and MiniMax M4 across more providers**: GLM-5.4 is now registered on 15 providers (including the first-party Z.ai lines, OpenCode Go, Ollama, Trae CN/Free and QuWork) and MiniMax M4 on 13, each id verified against the upstream catalog or official docs. Capability and pricing fallbacks were fixed for uppercase/underscored spellings so images and the full 1M context are no longer silently dropped.
- **Client conversation identity reaches Claude upstreams**: OpenAI-shaped clients' `user`, `metadata.session_id` and other session markers are now carried through the openai→claude translation into Anthropic's `metadata.user_id`, so multi-account routing and prompt caches can keep one conversation sticky (#209).
- **LobsterAI model list shows credit multipliers**: Fast, Ultimate, DeepSeek, GLM, Kimi, MiniMax and other models now carry their current published multipliers. Subscriber-only models show a priority badge and lock; unpriced rows are not shown as 1x.
- **LobsterAI invite-code form is localized**: the invite-code step shown when adding a LobsterAI account now follows your interface language for its title, explanation, input hints, validation message and buttons. The code is still pre-filled only at sign-in and is ignored for existing accounts.
- **Credits is now a top-level quota tab**: the tracker opens on the card view as before, but "Cards / Credits / Quota windows" now sit side by side at the top, with Credits second because it is used more often than quota windows. The credit view is one click away instead of being buried as the fourth segment inside Quota windows. It reuses the same timeline, totals and account filters — no second credit card. The three tabs scroll horizontally on phones, and quota-cycle controls no longer appear inside the credit view. CodeBuddy credit packs now show up there too: its "Total Points" summary no longer gets skipped, and one-shot bonus packs follow their real expiry dates.
- **Credit view can show only accounts expiring soon**: turn on "Only expiring in 7 days" and the timeline keeps just the accounts with a real credit pack expiring in the next seven days. It uses the same local data as the 7-day total — no extra upstream request — and switching it off brings every account back.

- **Credit view in Quota Windows**: switch from week / 5-hour windows to a credits timeline built from the local cache. It shows total credits and credits expiring in the next 7 days, with each one-shot pack labeled by its exact balance on both the bar and the account row. Cash wallets and recurring allowances never count as credits.

### 🎨 UI

- Home cards now share the compact gateway status bar language, with localized request counts and countdowns.

### 🐛 Fixes

- **No more bounce back to the login page after signing in**: being signed out while on a page (e.g. the quota tracker) and logging in again used to leave that page bouncing back to the login screen — only a hard refresh recovered, because the browser had cached the old redirect. Signing in now returns you to the page you originally opened; no manual refresh needed.

- **No more sign-out after 2 idle hours**: the dashboard session lifetime is back to a sliding 24 hours instead of 2. Previously any two hours without a page change — a desktop window left open, coming back the next morning — asked you to sign in again; now you stay signed in for up to 24 hours of inactivity, and opening a page renews it. A sign-in is still required 30 days after the first one.

- **Active models now show as vendor-family cards**: the flat list is grouped by model family — case, hyphen/underscore, `zai_` routing prefixes and punctuation variants collapse into one card. Each card carries the same vendor logo used by Feige cards plus request/token totals, with the individual models listed underneath, so the families in use are obvious at a glance.

- **Combos no longer stall on a local model-resolution failure**: a combo member's model config comes from the live catalog. When the catalog was temporarily unreachable (expired credential, tier not enabled), that member used to answer 400 and end the whole combo round — later members never got a turn. Such failures now fall through to the next member immediately without locking the account; an incomplete catalog snapshot is also cached for only 5 minutes, so direct models (e.g. GLM-5.3-Flash) come back quickly once the credential recovers.

- **AutoClaw CN accounts no longer drop after a token refresh**: a phone-number (CN) AutoClaw login could start failing with a steady `[401] Invalid token` once its credential auto-renewed, with the account temporarily locked after repeated retries. The renewal request made the upstream mint the credential into the "international" family, so later calls went to the wrong domain. Renewals and the daily check-in now send the identifier that matches each account's own region, so CN tokens stay CN. Connections already affected need one manual refresh (or one natural renewal) to get back to the right family.

- **Credit view scope and empty states**: total credits, 7-day expiries and the timeline now all follow the current account filter, with the scope shown in the header. When the selected account has no expiring packs, the page says so and offers a one-click "View all accounts" reset; the tracker-cache hint only appears when nothing was collected yet.

- **Credit window account icons restored**: account groups on the left once again show each provider's brand icon instead of only two-letter placeholders such as MI / ME / LI.

- **Smoother quota tracker**: switching filters no longer refetches every account's quota data, and the auto-refresh countdown updates only its own label instead of repainting the whole card wall every second.

- **Credit expiries split per batch**: points accounts such as Meoo used to fold their detail rows by source, so "Login bonus 12,000" carried the countdown of only its earliest batch (the daily 2,000) and read as if the whole balance died tonight. Detail rows are now split by source + expiry date, each countdown covering exactly its own bucket; the header "N · expires in Xd" mirrors the first per-pack row, and burned batches no longer tick a clock.

- **Flood guard on the quota overview API**: a browser tab left open on an older build could re-request the quota overview hundreds of times per second, dragging the whole server down — every page slow, interface text falling back to English. The server now caps each client at 30 requests per 10 seconds and rejects the excess with a retry hint; normal auto-refresh and manual refreshes are unaffected. If the whole dashboard suddenly feels slow, reload any stale tabs onto the latest build.

- **Flood guard moved to the front of the middleware**: refused storm requests previously still paid the full auth check (session verification and key decryption) before the quota route could reject them, keeping half a CPU core busy on pure refusals. The same per-client budget now runs before any of that work, so a refused request costs almost nothing; normal use is unchanged.

- **Home "Today" counter matches the API-key card**: the top bar used to include usage rows imported from client ledgers (mirasim / ZCode sync), which the per-key digest below it never shows — the two numbers disagreed by exactly those rows, and the key card only loaded once per page visit while the bar kept ticking. The bar now counts this gateway's own traffic, and the key card refreshes on the same 60-second cadence.

## v1.8.6 (2026-11-30)

### ✨ New

- **New provider: ZCode CN (Zhipu ZCode domestic line, direct)**: the ZCode Coding Plan domestic line (Start Plan and campaign token packs) is now available as a direct built-in provider — no CreditDaddy gateway needed. Hit "OAuth login" on the provider page and finish authorization on the official page (zchat.z.ai; +86 SMS code, password, and WeChat QR are all handled there), and 10Router holds a long-lived plan credential directly — no API key, no captcha involvement; if the credential is revoked, sign in again. Completions go straight to the official Anthropic-shaped endpoint, so Claude-format clients pass through untouched. The model list mirrors the Start Plan catalog plus the subscription tier (GLM-5.3, GLM-5.4 and GLM-5.3-Flash), quotas render per campaign pack (name, usage, expiry and countdown), and multi-account rotation rides the existing scheduling. Note: models outside the plan's entitlement (e.g. GLM-5.3, GLM-5.4) are refused upstream with "exceed quota limit" — what works is what your account's packs cover.

- **ZCode CN model list adds GLM-5.4**: the model is confirmed to exist upstream (inside the entitlement of higher subscription tiers) and is now registered — subscription-tier users can pick it directly; Start Plan accounts still get the quota refusal, honestly reflecting what the account's plan covers.

### 🎨 UI

- **Phone-number accounts are now masked**: accounts registered with a phone number (ZCode CN's `13194973656@phone.local` shape) used to show the full number on the provider page's connection rows and on quota cards. These spots now render `131******56@phone.local` — display only; editing the connection, account comparison and scheduling still use the full value.

- **Fixed duplicate model rows in the combo model picker**: when a custom provider node (OpenAI/Anthropic-compatible) had a model both manually registered and listed by the node's live catalog, the picker showed two rows — one tagged `custom`, one with capacity icons — each independently clickable. The same model now renders once (the custom row wins), and the live catalog's rate/promotion badge merges into the surviving row instead of being lost. Long provider names in group headers no longer get covered by model chips.

- **The time-box hint under "Round Robin — by session" now explains what it actually controls**: hovering over the minutes input on the combos page now says that requests with a session identifier stick for 30 idle minutes regardless of this field, and that the field only affects requests without a session identifier (which fall back to time-based rotation). Empty still means "use the global setting". No behavior or saved setting changes.

- **New "Gateway status bar" on the dashboard home page**: a live status card now sits at the top of the page, answering "is my gateway healthy" at a glance — active in-flight requests (the dot breathes while anything is running), today's request count with input/output tokens, today's estimated cost (in the regional currency your UI language picks: ¥/₩/₫/€…), the countdown to the nearest quota-window reset, and a red badge naming the provider when a recent request failed. All four segments are clickable and lead to the usage or quota page. The countdown reads data the quota page already caches locally, so it never calls upstream; while the quota page has never been opened that segment stays hidden.

- **Charts now follow the theme**: the usage area chart and the pxpipe savings curve are no longer hard-coded colors — switch to brutal / gruvbox / nord / dracula and the charts repaint with it. The hidden chat-test page (basic-chat), previously the same block of dark grey under every theme, now follows the theme too, and the providers page's "Add OpenAI Compatible" button dropped its forced white-on-black so it no longer glares in dark themes.

### 📊 Quotas

- **Fixed the ZCode CN quota card never rendering**: the upstream billing endpoint started requiring a device-identifier header and rejected requests without it ("parameter error"), leaving the card with a notice only — and, with "hide no-quota" enabled, the whole card vanished. The request now carries a random device identifier and the card renders per-pack rows again (name, usage, expiry countdown).

- **AutoClaw quota card now shows per-pack expiry**: the official points page lists each grant with its own expiry date (e.g. a limited-time campaign grant dies the same night), but the card used to flatten everything into one full-green "奖励积分" number with no visibility into which slice dies when. The card now breaks the balance down into expiry buckets ("11-29 到期", "12-05 到期 · 3 packs"), the headline shows the nearest dying slice with a countdown, and the earliest-expiry badge on connection rows picks the dates up. The daily check-in state is now backed by the points ledger — when the task row lags, a same-day credit entry proves the day closed and lights the green "Checked in today" badge instead of the misleading "每日签到 0/1" red bar.

### 🐛 Fixed

- **Antigravity streams are no longer mistaken for empty responses**: the 1.8.6 direct-stream pre-commit gate only looked at top-level Gemini fields, while Antigravity wraps every frame in a `response` envelope — normal streams in a single-account pool were judged empty twice, returned 504 and locked the account for 30s. The gate now unwraps the provider envelope (object and array frames) before classifying content, replays the original bytes unchanged, and books abandoned attempts with the Gemini `usageMetadata`.

- **Antigravity Gemini quota groups are back**: since 2026-12-01 Google's `retrieveUserQuotaSummary` omits the Gemini group while still returning Claude/GPT groups (HTTP 200), so the gateway short-circuited and the connection/usage pages showed only two rows. When the summary lacks Gemini, the gateway now falls back to the daily host's per-model quota RPC, aggregates the real `gemini-*` buckets into 5-hour and weekly rows, and keeps the existing Claude/GPT groups. Failures degrade silently and never break `/api/usage/<id>`; no extra request when Gemini is present, and the 60s cache is unchanged.
- **Combo all-failures no longer masquerade as "out of quota"**: when every combo member failed, the client used to receive the FIRST failure's 402 (quota semantics) with the LAST failure's message, read it as a billing problem and crawl through slow quota retries while stuck reconnecting. The final status now follows the last attempt, and the "no active credentials" case honestly returns a retryable 503 so clients can tell configuration trouble from quota trouble.
- **Combos now switch away from members that cannot fit the request**: a member answering 413 (request entity too large) or a context-overflow 400 ("prompt is too long", "input token limit", …) used to terminate the whole round — even when a later member with a bigger window could take it. These failures now move on to the next member immediately without cooling any account down, restoring the core combo promise.
- **"Programming clients only" relays no longer get locked**: such sites reject anything that does not look like a coding agent with a 403, which used to be treated as a fault — 2-minute lock, a misleading "(reset after 2m)" countdown, and quota-ish framing. It now locks nothing and combos fall through instantly, and the error spells out the actionable fix: add a CLI identity header (e.g. codex_cli_rs originator / User-Agent) to the node/connection's custom headers.
- **Direct single-model streams retry transparently before the first content**: when an upstream opens HTTP 200 and then dies — empty terminal, stall, or dropped connection — before any valuable content, the gateway now retries the same model once (pre-commit window defaults to 90s; metadata and keepalives do not extend it). If the retry also fails you get an explicit 504 instead of a 0-token fake success, and the discarded attempts are booked as errors (with the usage the upstream billed) rather than green rows. Set `DIRECT_STREAM_RETRY_ATTEMPTS=1` to disable.
- **Compatible-node per-endpoint auth headers now fail visibly on save**: authHeaders only implements the models endpoint; manually written chat / responses keys were silently accepted, echoed back, and never read at request time (and wiped on the next UI save). Unknown endpoint keys are now dropped at save time and reported in the response.
- **clixad (Render WAF)**: content-blocked 403s from Render's WAF no longer lock the account; the gateway neutralizes trigger fragments with an invisible U+2060 and re-sends (two-level ladder, learned per session), and returns a readable explanation with the Render Request ID when it still cannot get through.
- **freepi client-version gate**: default version bumped to 0.6.28; on 426 the required minimum is parsed from the error body, the version source is force-refreshed and the request retried once (version only moves up; a failed lookup retries after 60s) instead of being stuck for an hour.
- **orcaterm 2-hour disconnect fix**: sign-in now uses the desktop client's PKCE flow and receives a real refresh token that rotates on every renewal — the old embedded WeChat QR only issued an access token, which the upstream no longer renews. Connections created the old way need one re-sign-in.

- **Upstream mid-stream errors are no longer disguised as answers**: when an upstream fails AFTER the stream started (e.g. a Responses `response.failed`), the gateway used to pour the error text into the assistant message and still return HTTP 200 — the client kept chatting with a dead turn and the request booked as success, hiding the failure entirely. The error now travels as a real error frame, failed requests are booked as errors (a row is written even with 0 tokens, carrying the upstream reason), and combo logs no longer declare "succeeded" the moment a stream opens.

- **Update checks no longer depend on npm alone**: the desktop and fnOS installers have always shipped on GitHub Releases, but "Check for updates" only consulted npm — so when npm had trouble (a temporarily suspended account, a publish held for review) it reported "already up to date" even though a newer release was already available. Those two install channels now take GitHub Releases as authoritative and still work when npm is fine; npm / Docker and other channels keep npm as the source and fall back to GitHub only when npm answers nothing.

## v1.8.5 (2026-11-28)

### ✨ New

- **New "Round Robin — by session" scheduling for combos and provider accounts**: when several people share one model combo (or one provider with several accounts), the old rotation only watched idle time or request counts, so a single conversation could be switched to another model/account mid-chat. With "Round Robin — by session", a new conversation rotates to the next available model (or account), while the same conversation stays with whichever one actually answered last; if it becomes unavailable the conversation moves on and is NOT stolen back when it recovers; bindings expire after 30 idle minutes. Requests without a reliable session identifier keep rotating exactly as before. Existing "Round Robin" options and saved settings are untouched (the combo option is now labeled "Round Robin — by time" and the account one "Round Robin — by request count", matching what they actually do). The new strategy takes effect only for clients that send a session identifier (e.g. `session_id` in metadata or an `x-session-id` header); other callers need no changes.

- **Trae CN catalog & multipliers aligned to the official client**: every line re-checked against the official model picker (2026-11-27 screenshots). Added GLM-5.4, Kimi-K3.1-Pro-Highspeed and Qwen4-Max — all three are locked in the picker ("Lite / Pro / Pro+ / Ultra / Express members only") and show no multiplier, so they carry the paid-tier lock and no invented price. DeepSeek-V4-Pro's multiplier follows the official 0.72x, and its off-peak wording is corrected to "50% off during idle hours, 0.72 → 0.36, idle = 22:00–08:00 Beijing time daily" (the previous "Mon–Fri busy hours" note was wrong and is gone), plus the "larger context (Max) switch: extends the window to 1M for more credits". DeepSeek-V4.1-Flash 0.06x → 0.12x (officially tagged 闲时折扣 / off-peak discount). The expired "member promo until 11-16" notes on GLM-5.3 and DeepSeek-V4.1-Flash are dropped, matching the client. Seed-2.1-Turbo's subsidy note now states the full picture: standard 0.40x, currently 50% off at 0.20x, 25% for members at 0.10x. Row order follows the picker. ⚠️ Trae exposes no usable model-catalog endpoint (403 on intl, no read path on CN), so these values come from the official client screenshots and are **not live-verified**.


- **Trae international catalog aligned to the official client**: added GPT-6.2-Astra, GPT-6.2-Sol, GPT-6-Luna and Gemini-4-Neon, and reordered the list to match the picker. Everything except Auto Mode and Doubao Seed-2.1-Turbo is locked upstream ("Lite, Pro, Pro+, Ultra users only" — the intl tiers do not include CN's Express), so those rows now carry the paid-tier badge and free accounts' actual situation — only Doubao is usable — is visible in the list. International Trae publishes no credit multipliers (its pay endpoint isn't readable), so no multipliers are added. Also **not live-verified**; the screenshots are the source.


- **HungerG (free tier) and Fast are usable on international Qoder**: the ×0 HungerG row just enabled on Qoder CN is published by the official international catalog too, and now works here as well; Fast (×0.6) is added at the same time. The catalog read moves from the command-line client's identity (ct=5) to one both regions publish under (ct=0) — on either side the catalog then differs by exactly those two rows, every other field unchanged. The desktop client's identity (ct=10) is deliberately not used: internationally it also publishes two models upstream gives no public specification for, and listing those would only mislead. Existing Qoder connections need no re-login — just "Refresh model list" on the provider page.


- **HungerG (free tier) is usable on Qoder CN**: the official ×0 HungerG model now works through 10Router (free, 1M context, image input, labelled "Free" upstream). It was previously only visible in the official desktop client's catalog — our catalog read used the command-line client's identity, so the row never appeared. Existing Qoder CN connections need no re-login; just "Refresh model list" on the provider page. It's an official free tier and can queue at peak times (handled the same way as other Qoder models).


- **GLM-5.4 added for Qoder / Qoder CN**: the official catalog shipped GLM-5.4 (×0.8, 1M context, image input, labelled "New" upstream), selectable on both the CN and international sides. It shares GLM-5.3's price but is a separate model with its own catalog row. Existing Qoder connections need no re-login — just "Refresh model list" on the provider page.


- **CodeBuddy CN (Tencent WorkBuddy) catalog & badge alignment**: the official client shipped GLM-5.4 (0.69x, 1M context, multimodal, no badge); every other model’s multiplier and badge was checked line-by-line and is unchanged — Hy4 flash “limited-time free” (0.00x, daily free credits Nov 16–30), DeepSeek “night discount”, GLM 5.3 / 5.3 Flash / Kimi “subscription priority” all stay. Existing CodeBuddy CN connections need no re-login — just “Refresh model list”.


- **Loomy catalog update**: the official client shipped a new model — DeepSeek V4.1 Flash 1017 (×2.0, 1M context, image input), priced the same as DeepSeek V4.1 Flash. Spark-X2.6's limited-time free period has ended; its credit multiplier is restored to the official ×2.5. The delisted DeepSeek V4 Flash 0731 and MiMo V2.5 are removed. All multipliers now match the official client labels (GLM 5.3 Flash ×0.8, Qwen 3.8 Flash ×0.8). Existing Loomy connections need no re-login — just "Refresh model list".


- **New models on QwenWork CN**: GLM-5.4 (launch promo, 1.2x, strong at coding/multi-step/visual tasks) and Ling-3.1-Flash (limited 90% off, 0.1x, long-horizon reasoning) are now live in the QwenWork CN catalog (verified against the official client, 2026-11-25); the static roster and capability table follow — GLM-5.4 corrected to multimodal (text+image+video+PDF, 1M context) and Ling-3.1-Flash corrected to a 1M context window. The official "Now Live" / "90% OFF" badges pass through from the live catalog. The international QwenWork gateway has not shipped these yet; the picker follows automatically once it does.

- **OpenAI Responses API now supports session continuation**: when a client continues a conversation with `previous_response_id`, the gateway now carries the earlier turns — tool calls and tool results included — into the new one. Those fields were not implemented before, so agent clients speaking the Responses protocol lost everything from the second turn onward: the model could only reply in prose and end with `stop`, which looks exactly like "tool calls keep breaking, lots of stop in the translation layer" (issue #184). Continuations are kept for 24 hours, isolated per caller API key, and stored encrypted; `store: false` means this particular response is not kept. If the response id you pass does not exist, has expired, or belongs to a different caller, you now get an explicit error instead of a silently restarted conversation — that silent restart is what read as an interrupted tool call. Clients on the Chat / Claude / Gemini protocols are unaffected and need no settings changes.


### 🐛 Fixed

- **New provider: Numes**: an OpenAI-compatible inference marketplace — frontier and open-source models served by independent providers, billed per request from a USD or Bitcoin balance (the key's currency is fixed at creation). Model ids are OpenRouter-shaped (`author/model`); ids suffixed `:free` cost nothing (GLM-5.3, GLM-5.3-Flash, DeepSeek V4.1 Flash, Kimi K3.1 Pro, Nemotron 3 Ultra 550B), while a plain id only routes to priced endpoints. 34 flagship models are pre-listed and everything else in the catalog works by id; reasoning tiers ride the standard OpenAI reasoning_effort.



- **The combo model picker no longer shows a discount as "free"**: when picking a model for a combo, QwenWork CN's GLM-5.4 (officially badged "Now Live", 1.2x) and Ling-3.1-Flash (officially badged "90% OFF", 0.1x) used to render as a green `free` — the picker treated "has a promotion" as "is free", while the same model on the provider page showed its real multiplier, so two screens gave two prices and one of them was wrong. Free now comes only from an actual 0 multiplier (officially free rows such as MiniMax-M3.1-Flash and the Standard tier keep their `free` badge), and the promotion's own name ("Now Live", "90% OFF", "Free for Members") moved into the hover tooltip to explain where the price comes from — the same rule the provider page uses. Separately: MiniMax-M3.1-Flash's new "Free for Now" badge already displayed correctly on the provider page (confirmed by probing the official catalog with real accounts — no change to the badge's data source was needed); hit "Refresh model list" on the provider page to see it.


- **"Balance first" (Lowest / Highest Balance First) now actually saves and takes effect**: picking it on a provider's detail page showed the choice as selected, yet requests kept going to the first account by manual priority. The save wrote the entire strategy table back from the current page's snapshot, so a strategy another tab or background task had just written for a different provider was overwritten along with it — sometimes including the choice you had just made (the entry was simply absent from the database). Saves now write only that one provider and merge inside the database transaction, leaving every other provider's strategy untouched. Two related gaps are fixed as well: a global "Round Robin" setting no longer overrides a provider's own balance-first choice, and accounts whose quota was never refreshed manually now get their balance filled in automatically (previously their balance was unknown, so they always sorted last — which looked exactly like balance-first not working). Accounts with an unknown balance still sort after the known ones, by manual priority. Each selection now logs `balance-lowest-first selected …` with the account and its balance, so you can verify it directly. Applies to every balance-scheduled provider (Meoo, QwenWork, DeepSeek, SiliconFlow and the rest), not just one.


- **A spent account is no longer tried first by "Lowest Balance First"**: with lowest-first selected, accounts at zero balance (or overdrawn into the negative) now sort after every account that still has credit. Before, "smallest balance goes first" meant the empty account was always first, so every request burned one round on a guaranteed upstream "insufficient credits" error before falling through. Those accounts are now treated as spent and sink to the tail, in both directions (highest-first and lowest-first). Accounts whose balance is unknown still sort after those with a known balance.


- **Seven providers now offer "Highest / Lowest Balance First" on their detail page**: QuWork, DuMate, Lingxi (WPS), DeepAI, AutoClaw (CN and Global), Clixad and FreePi. Their quota is already a per-account balance you can compare, yet their scheduling dropdown only ever offered Earliest Expiry / Round Robin / Manual — the balance choices were simply missing. The entry point is open now and behaves exactly like Meoo and QwenWork: manual priority stays the default, "Lowest Balance First" burns the smallest balance, "Highest Balance First" the largest, and each pick logs a selection line as well. (How each provider reads its balance is unchanged: AutoClaw the wallet total, Clixad / FreePi the daily credits, Lingxi the aggregated point balance.)


- **MiniMax Code (CN and Global): "Earliest Expiry First" no longer pushes the soonest-expiring account to the back**: its credits expire per batch, each with its own date, so they are one-shot packs — expiring-first means burn the nearest-to-expire batch before touching the others. It was classified as a balance provider though, so enabling expiring-first actually applied the "red-zone sink" rule: accounts below 5% remaining moved to the end, and the account with the *most* remaining (expiring 12-09) got burned first while two batches expiring 12-05 sat there waiting to lapse. It is now classified with the pack providers (like CodeBuddy and Qoder): expiring-first strictly picks the soonest-expiring account, with no red-zone sink. Quota cards, credit extraction and check-in are unaffected.


- **Antigravity Gemini 4 Hydrogen now actually answers**: the three High/Medium/Low rows were copied from the neighbouring Argon family's naming and never probed — every spelling of them (with or without the parenthesised level) answers 404 "Requested entity was not found", and each miss costs a 120-second per-model account lock plus an account walk, so a combo carrying that seat wastes a round on every request. Pulling the upstream catalog with our own 3 accounts shows Hydrogen has exactly one live entity, `gemini-4-hydrogen-sonar`. The three tier ids now route onto it and the tier still takes effect (through the upstream's own thinking-level parameter — measured 42/39/21 thinking tokens for High/Medium/Low before normal output), with window/output/image/video/PDF annotations aligned to what upstream declares, and the un-suffixed `ag/gemini-4-hydrogen` wired up too (landing on Medium, the same convention this family uses). Existing combos and per-model locks need no changes.


- **Loomy's four models no longer claim to read images**: the public Loomy endpoint (Qwen 3.8 Flash, DeepSeek V4.1 Flash, DeepSeek V4.1 Flash 1017, GLM 5.3 Flash) was marked vision-capable, but its Bearer channel is text-only in practice — image requests either fail with a 400 or return 200 with the model reading the raw image encoding as text and answering nonsense. The official web client's attachments ride a separate private upload API the current transport cannot reach. The four models are now honestly marked text-only: a combo handed an image routes it to a member that can actually read it, while text requests keep using Loomy unchanged.


- **Image `detail` normalized on Responses → Chat (DuMate 400 fix)**: Responses clients like Codex send `detail: "original"` with images — legal on the Responses API, but Chat-only upstreams such as DuMate accept just auto/low/high and reject the request with a 400 before the model runs. Both Responses→Chat conversion paths used to pass the value through untouched. They now share one normalizer: auto/low/high are kept, and missing or unknown values (including original) fall back to auto. Combos containing a DuMate member no longer fail on image requests because of this; the Chat→Responses direction is unchanged.


- **Parallel tool calls are no longer glued into one**: some upstream models (measured on the Qwen4-Max channel) keep the streaming index at 0 when they return several tool calls in one turn, announcing the new call only by a fresh id and function name. 10Router merged on that index, so two calls collapsed into one: the name came out as `get_weatherget_time` and the arguments were two JSON objects concatenated (unparseable) — clients either errored on the arguments or ran only the first tool and silently dropped the rest. Calls are now split at the stream entry by call identity (a new id or a new name); an index is rewritten only when the upstream genuinely reuses one. Chat, Responses, Claude and Gemini clients all receive the calls properly separated. Behaviour is unchanged for well-behaved upstreams that increment their indices or send later fragments without an id or name.


- **A hung first combo member hands off in seconds instead of ~249s**: when a combo tried its members in order and an earlier one's upstream merely held the connection open without ever answering, the gateway waited it out as if it were a normal delivery — and retried it internally on top (worst case about 249 seconds before reaching the next member). A client's own timeout usually fired first, so what users saw was "the whole combo froze" rather than "it fell back to the spare channel". Combo members are now tried with a dedicated short probe budget (12s by default; override with the `COMBO_PROBE_TIMEOUT_MS` environment variable), and probing does no internal retrying — moving to the next member is the retry. A member that gives no answer twice in a row is parked in a cooldown and moved to the back, so the next request goes straight to a healthy channel instead of hitting the dead seat again (parking only defers a member, it never removes it from the combo — if everything else fails it still runs as the last resort, and any real answer clears the cooldown). Stand-alone single-model requests keep their original delivery window, unchanged.


### 🧹 Catalog recalibration

- **Croli delisted**: the channel stayed unreliable after we shipped it (upstream kept changing how it gates clients — free models had already started returning 403 behind a client-version check). Croli is removed from the provider list, the model catalog and the quota panels. Requests still pointing at a croli model (a combo you built earlier, a manually locked model) will no longer be served by it — re-pick another channel in your combos / connections. Existing Croli connections are automatically marked inactive (credentials kept, nothing is ever sent through them again); delete them whenever you like. No other provider is affected.

- **The free badge on QwenWork CN "member-exclusive free" model rows now explains itself**: hovering the free badge on a model row now carries the upstream promotion's own wording (「会员限免」/「限时1折」— member-exclusive free / limited-time 10% price), making clear the free ride comes from the member perk or a running promo rather than a lasting free quota. Rows without a promotion are unchanged.



## v1.8.4 (2026-11-25)

### ✨ New

- **New provider: QuWork (quwork.cn)**: sign in with a phone number (SMS code after a slider captcha) or paste an llm_token (+ optional account token). Its OpenAI-compatible gateway serves 10 models — DeepSeek V4.1 Flash, Kimi K2.7/2.6, GLM 5.2 / 5.3 Flash, Qwen3.7/3.8, MiniMax M2.5 and more — under the `quwork/` prefix. Carries a points card (balance + permanent/limited breakdown), daily sign-in points (manual button on the connection card or automatic via Experimental — status-checked first, never blind-claimed), WeChat binding and invite/redemption-code activation (connection card Account dialog). ⚠️ QuWork gateways reject non-mainland-China IPs (HTTP 405): on an overseas server, bind a mainland proxy pool to the connection or set an outbound proxy in Settings. The account token auto-renews every ~2 hours; the llm_token never rotates (inference is unaffected). Also fixes packaged builds silently dropping undici, which made connection-level proxies fall back to direct connections.


- **New provider: OrcaTerm (Tencent Cloud)**: sign in with WeChat to your own OrcaTerm account (Tencent Cloud terminal); once connected you can run DeepSeek V4.1 Flash, DeepSeek V4, Kimi K3, GLM 5.3 / 5.2, Hunyuan 3 and 8 models in total through its native API (the `orcaterm/` prefix). Tool calling is supported (definitions ride a prompt overlay, results resume the conversation) and so is image input (DeepSeek V4.1 Flash / Kimi K3; base64 PNG/JPEG/WebP/GIF, up to 4 images, 10 MB each, 20 MB total). Credentials auto-renew every ~2 hours with deduplicated renewal requests; re-scan after a revoked grant.


- **New provider: SenseTime Raccoon (商汤小浣熊)**: sign in by scanning a QR code with WeChat (confirm inside the Raccoon mini-program); nothing needs to be installed on the server. Once connected you can run Raccoon, SenseNova, Qwen4 Max, GLM 5.3, Kimi K3.1 Pro and DeepSeek V4.1 Flash through its OpenAI-compatible API under the `xhx/` prefix. The connection's usage panel shows the points balance (available / daily / monthly / reward / top-up) and task progress (registration pack, desktop login, mobile login, invite count) — Raccoon grants points for tasks and referrals automatically, there was no daily check-in to click at the time (we probed the wrong paths; the check-in has since been added — see Unreleased). Credentials last ~30 days; re-scan when they expire.


- **New providers: AtomCode, Clixad, FreePi (three free-quota lanes)**: AtomCode (AtomGit CodingPlan) signs in with your AtomGit account and claims the free Lite tier during sign-in (300 requests per 5 hours; models qwen3.8-27b, glm5.3-flash); Clixad signs in with GitHub — 120k credits daily across 8 free models (GPT-5 Nano, GPT-6 Luna, Claude Haiku 5.5, GLM-5.3 Flash and more); FreePi signs in with GitHub (ad-funded) — 4k credits daily across particle, DeepSeek V4.1 Flash and GLM-5.3 Flash. All three carry quota cards. These ride each client's own API: upstream policy changes may break them or flag your account, at your own risk (FreePi's terms explicitly forbid proxy access).


- **New providers: AutoClaw + AutoClaw CN (智谱澳龙, unofficial)**: use your own AutoClaw (Zhipu AutoGLM desktop) account — international (sign in with z.ai: pass the slider check, authorize, then paste the localhost:18432 address the browser lands on) or China (+86 phone SMS code). Models: AutoClaw Auto / Auto Fast / GLM-5.3 Flash (free) / GLM-5.3 Coding, 1M context, reasoning low/high/max. Credits balance card and an optional daily sign-in (Experimental page). This is a reverse-engineered desktop API: accounts may be restricted, and do not keep the AutoClaw desktop app signed in to the same account while 10Router uses it.


- **Time-window sticky rotation for combos**: with a combo's "Round Robin" strategy, every request used to hop to the next model — in group-assistant use (many people interleaving) a conversation kept switching models mid-thread. Within an active period the same model now keeps answering; only after the idle window (default 5 minutes, adjustable in Settings, overridable per combo on its card) does the ring step to the next one. A per-request switch mode is still available in Settings.


- **New provider: Junie (JetBrains free lane)**: sign in with your own JetBrains account (a free account is enough) to use the free Junie Lite lane — one model for small tasks, served by JetBrains. Click sign-in, approve on the opened page, and the browser lands on a page that won't load — copy the whole address from the address bar, paste it into the connection box, and connect. Only sign in with your own account.


### 🐛 Fixed

- **Quota cards now sort by the countdown they print**: a card's header ("next reset / expiry") and the hourglass toggle (Resets first) each computed that answer their own way, so one account could show "in 17d" on the card while being placed by a different date. Both now read one value, and the header no longer drops a cycle allowance that is **spent but refills**: a CodeBuddy card's "Monthly 0/500" now reads "Monthly resets in 5d" instead of only naming packs that still have credit. The other direction is fixed too — a one-shot pack that is already burned no longer poses as "expiring soonest" and pushes its account to the front of the wall. The "Earliest package" badge on provider pages follows the same reading.


- **Qoder CN "Fast" chats again**: upstream only publishes that tier to newer client versions, and our catalog read used a lower one, so its model config was never fetched and picking 快速 failed with `model_config for "fast" not yet known`. The catalog is now read at a version that includes it; the chat request signature is unchanged. Its ×0.6 multiplier label was added too.


- **DuMate per-pack details no longer stack suffixes**: packs sharing a name used to render as 「Daily credits·2·2·2·2·2·2·2」 — the marker was re-appended on every collision — and now number in order instead (Daily credits, ·2, ·3 …). A month of daily grants is readable again.


- **Zero-credit quota packs no longer count down**: in the per-pack details' "Used up / expired" section, a pack whose credits were fully spent but whose expiry is still ahead used to keep an "expires in Xh Ym" countdown — meaningless over a balance of zero. Such packs now show the absolute expiry date instead (e.g. "expires 09-30"); countdowns are reserved for packs that still have credit. The card header's "N resource packs (available)" countdown already counted only packs with balance and is unchanged.


- **"Resets first" sort button on the quota page fixed**: the hourglass button in the quota page toolbar previously did nothing when clicked, and rendered as a squashed pink chip while active — the sort only worked within the current page and lacked the data to sort by, the page order never followed it across pages, and the button's styles clashed. Accounts are now genuinely ordered by their earliest quota reset/expiry time (across pages; only future reset/expiry times count — expired or permanent accounts sink to the end), and the button's active state renders correctly.


- **QwenWork model list "double prefix" fix**: model ids on the QwenWork / QwenWork CN provider pages used to render as `qw/qwenwork/…`, `qwc/qwenwork-cn/…` — a doubled prefix (the extra layer came from the catalog route). Imports, disables and locks made from those rows stored invalid keys, which hid models and made them unpickable in combos. Ids are now normalized to the correct `qw/qwen4-max`, `qwc/flash` shape, and the malformed keys stored server-side are cleaned up automatically. Manually added models are unaffected; models that were wrongly hidden become visible again after a refresh (if one was wrongly disabled, restore it with "+" on the provider page).


- **The combo model picker now shows QwenWork's latest models**: when adding models to a combo, QwenWork (intl / CN) used to list only the handful of models you had added by hand, out of sync with the provider detail page's live catalog; the picker now fetches the account's current model list and shows the same rate badges as the detail page (free / Nx). Manually added models and their order are unchanged, and the previous list is kept if the catalog fetch fails.


- **CrowLLM quota card fixes**: ① the card title's casing is corrected (Crowllm → CrowLLM); ② quota is no longer double-counted — the wallet balance already includes the gift credit, but the card used to add the two together and show a doubled figure (219.98 where the real balance is 109.99). The headline number now reflects the true balance, and the gift credit remains visible in the per-pack breakdown (that side is fixed in CreditDaddy and takes effect as it ships).


### 🧹 Catalog recalibration

- **AutoClaw CN's model list now matches the official client, with credit multipliers and consumption tiers**: the roster listed only 4 models under names we had invented. It now carries all 6 from the official client's own catalog — **GLM-5.4** and **GLM-5.3-FlashX-Legal** are new, names use the official wording (Auto / Auto-Fast / GLM-5.4 / GLM-5.3 / GLM-5.3-Flash / GLM-5.3-FlashX-Legal) and the order matches the client. Every row now shows the published **credit multiplier** (0.4× / 1× / 2.25× / 2.25× / 0.5× / 1.4×) plus a **tier badge** for the client's 「消耗」column (Low / Medium / High); the 「限时半价」promotion on GLM-5.4 and GLM-5.3 is carried as the official wording in the tooltip (upstream says "half price" without publishing a discounted rate, so we don't invent one). Two older claims are corrected: GLM-5.3-Flash is **not a free model** (published rate 0.5×, tier Low — the old "(free)" label is gone), and GLM-5.3 is a **text-only channel** that fails on images, now declared as such so combos stop routing image tasks to it. Context and output limits are also corrected per row against the official catalog (everything used to read 1M/131072, which clipped the larger output limits on Auto and the two flagships, while FlashX-Legal actually caps at 300K). Existing connections need no re-login.


- **MiniMax preview model delisted**: `MiniMax-M3.1-Flash-Preview` has reached the end of its transition period (the formal MiniMax M3.1 Flash shipped a full cycle ago), so all three MiniMax Code lines — MiniMax Code, MiniMax Code Global and MiniMax Code Free — dropped it; it no longer appears in the model list or `/v1/models`. We do not rewrite the old id to the formal one: requests still pointing at it (a combo you built earlier, a manually locked model) go upstream unchanged, so if upstream has retired the id you'll get an error there. Re-pick `MiniMax-M3.1 Flash` in your combos / connections. Existing connections need no re-login.


## v1.8.3 (2026-11-22)

### ✨ New

- **New providers: QwenWork + QwenWork CN （千问办公）**: Alibaba's all-in-one workplace agent (international at qwenwork.ai, China at qwenwork.cn) joins as OAuth providers — sign in with your own account via device code, pick the team whose plan to use on the authorization page, and call its models (system tiers — Standard / Advanced / Flagship, varying slightly by site — plus direct models like Qwen4-Max, DeepSeek V4.1 Flash, GLM-5.3 and more, all 1M context) with your plan's credits. The live per-account catalog, credit quota card and automatic token refresh (single-use rotating refresh tokens — the gateway is the only refresher, so don't sign the same account into the desktop app at the same time) are all wired up. 2026-11-22 update: the intl catalog root cause is fixed — the direct models ride a different endpoint (chat-modes-v2, not model/list), now integrated and matching the official client picker: all 6 intl direct models are listed and usable (Qwen4-Max / Qwen3.8-Max / DeepSeek-V4.1-Flash / GLM-5.3-Flash / Kimi-K3.1-Pro / MiniMax-M3.1-Flash) plus 3 system tiers; model rows now carry rate-multiplier badges (0.x light → 2.6x paid) and the official client icons. Remaining known issue: Free-plan accounts get 403 on the direct models (paid tiers unlock them). Also: tier rows no longer show a misleading free badge (live test — they bill from the credit pool); the rate-multiplier chip on each row IS the pricing mark, and connection subtitles now mask the email.

- **New provider: CrowLLM**: an aggregator gateway with 180+ models behind a single API key; models suffixed `:free` cost nothing (40 of them, including the Qwen 4 Max free variant — 91%+ measured daily success rate, latency on the slow side). The "Get API Key" entry rotates through an invite-link pool so new-account attribution doesn't pile onto one code.

- **New provider: Capy**: an agent platform — each request is one real agent run (threads are reused after login, **no need to keep the official desktop app running**; the headless device serves the agent's command and file operations just like the desktop app does — deployments that don't want that simply don't pair a device). Sign in with an email code; three free all-zero-priced models are included (GLM-5.3-Flash ads / DeepSeek V4.1 Flash ads / Particle-1). Measured 5-9s per turn — good for conversation, not a "fast model" in the usual sense.

### 🎨 UI

- **CrowLLM / Token Harbor moved into the Free group**: both are "paste an API key and go, with a batch of free models" providers, which matches the free-tier group's profile; they now appear in the providers page Free list and no longer duplicate in the paid API-key group.

### 🐛 Fixed

- **Mobile header and drawer fixes**: ① on narrow screens the provider detail top bar stacked the breadcrumb vertically and piled the announcement/donate icons over the title — narrow screens now show just the icon + title (hierarchy navigation lives in the sidebar menu); ② the providers page search box was wide enough to push the page title out of view — the search box is narrower and the announcement/donate buttons now appear on wider screens; ③ the usage request-details drawer overflowed the screen on phones — it now goes full-width on narrow screens.

- **LongCat thinking toggle now works**: turning thinking off had no effect on LongCat (the parameter format did not match the official API and was silently ignored); the switch is now sent in the official shape.

- **Nous connections self-heal faster**: when the upstream revoked just the access token, it used to take hours to recover; the gateway can now refresh immediately on detection.

- **Meoo invite pool + new scheduling preferences**: Meoo onboarding now rotates through 3 invite links (attribution spread); Meoo / QwenWork gain highest-balance-first / lowest-balance-first scheduling preferences, ranked by each account's credit balance.

- **Styled delete confirmation**: deleting a connection from the quota tracker no longer pops the raw native dialog; it uses the same styled confirm modal as the rest of the dashboard.

- **QwenWork supports the API Key channel**: CD sk-key scenarios can create connections via API Key (previously rejected as Invalid provider); when the access token expires, the quota card shows a re-sync hint instead of stale numbers.

## v1.8.2 (2026-11-20)

### ✨ New

- **New provider: Nous Portal (Hermes)**: sign in with your own Nous Portal account via device code — the same public OAuth client Hermes Agent uses (no secret, no redirect setup). Free models such as `qwen/qwen4-max:free` work with no credit card on the account; the full live catalog (400+ models) is available, and paid models follow your Portal plan. Refresh tokens rotate on every use and are refreshed only by the gateway, so don't sign the same account into Hermes CLI at the same time.

- **fnOS management panel: panel restart + log viewer upgrade**: ① "Service ops" gains a "Restart panel" button — the management panel itself can now be restarted in one click (the main app is untouched); ② the logs card matches the dsh panel: switch between panel events / main app log / daily request log, with line count, date and keyword filters; error lines render red, warnings yellow; the view follows the newest lines without interrupting scrollback.

- **New provider: Croli**: sign in with Google / GitHub / email through Clerk, then paste the callback URL to finish authorization. New accounts come with a credits pool: daily check-in +100 (streak bonuses), while the first-conversation gift of +200 is reported automatically when a real conversation turn completes (no synthetic probe messages) — toggleable in the dashboard; the credits panel now shows the native task center and wallet balance. Six live-probed models ship at launch (Claude Sonnet 5 / Opus 5.5, GPT-6-Luna / 6.1-Sol, GPT-5.6-Luna / 5.6-Sol).

### 🐛 Fixed

- **Nous Portal card moved to OAuth providers**: it was initially listed under Free tier; it is a full OAuth provider (free and paid plans), so its card now sits with the other OAuth providers. Sign-in and models are unchanged.

- **Claude Code tool card switches unified**: the "Filter naming" and "Exa MCP" switches were raw browser checkboxes; they now use the same slide toggle as the rest of the dashboard. Behavior unchanged. (#153)

- **Input placeholders now follow the UI language**: grey hint text in a few input boxes (sudo password, alias, chat input — 5 spots) stayed English after switching language; they now translate like everything else. (#154)

- **Trae CN quota card expiry breakdown rebuilt**: credit packs are no longer merged by name into a few rows — they are now grouped by name + expiry date (same name & same day merge into one cell, soonest-expiring first). Fixes three problems: a merged row's "expires in 1d 22h" countdown only applied to its earliest sliver of credits, making the whole row look dead tomorrow; the monthly login grant was collapsed away so the "N resource packs" count disagreed with the rows shown; and the per-pack details just repeated the card body. The headline number and segmented bar stay the same; the details now list real expiry buckets.

- **Provider detail info card now follows the UI language**: the blue info card on newly added providers was English-only; translations for simplified/traditional Chinese, Japanese and Korean are now in place.

- **Croli sign-in fixed**: authorization used to be rejected outright by Clerk ("redirect_uri does not match"); it now initiates with the registered loopback shape, so the full "authorize → paste callback → gateway key claimed automatically" flow works.

- **Authorization hints now follow the UI language**: provider authorization instructions used to be Chinese-only; they now translate (simplified/traditional Chinese, Japanese and Korean dictionaries in place).

## v1.8.1 (2026-11-19)

### ✨ New

- **Account session pool (desktop)**: multiple logged-in identities on the same site no longer bleed into each other — Chrome-style "account slots". Pick a slot in the in-shell login window, manage slots (open / clear / rename) in the dashboard's session-pool modal, and open any URL — including the "go to" menu and the service URL — in a chosen slot. **OAuth popups open per slot too**: flows that stall on a "Copy This URL" page (Google/Antigravity) now hand the callback back to the dashboard automatically inside the shell — no manual URL copying. 6 slots per site for now.
- **Codex GPT-6.2 family ships**: `gpt-6.2-sol` / `gpt-6.2-astra` plus `[1m]` extended-context and `-review` variants. Capabilities mirror upstream: Sol 500k window with audio input (a family first), Astra 272k; pricing follows the official Standard short-context tier — Sol $2/$10, Astra $8/$40 (prices double only past 272K). Upstream requires CLI >= 0.166 — the new 0.169.0 fingerprint clears the gate, and the advanced JSON-Schema keywords behind the 77-tool 400 are now stripped on the request path.
- **Dots (Xiaohongshu) free badge**: the official pricing page now lists dots3-note-prev ($0.14 input / $0.28 output per 1M tokens) while explicitly stating the service is free during the trial — the provider card shows a green "Free" badge and usage is billed at the actual $0. When Dots starts charging they will announce it in advance; the badge then retires and official prices apply.
- **Custom headers + website logo for compatible nodes**: OpenAI/Anthropic-compatible nodes can configure per-request custom headers (optional JSON — overrides the default auth header, structural headers ignored), so gateway endpoints that demand an extra token header finally work, and the connection test exercises the same headers as real traffic. A node can also declare its website: the providers wall, detail page and quota cards show the site's favicon as its logo (falling back to the generic glyph if it 404s), and the detail page gains a console link.

- **MiniMax Code credit expiry detail**: the quota card now shows per-batch expiries beside the Credits balance — buckets merged by expiry day (e.g. "12-05 · used 796 / of 1000"), with the earliest expiring batch's remaining and countdown beside the headline number; the connection row's earliest-expiry badge and earliest-expiry-first routing pick the signal up too. When your daily check-in credits (valid about a month) lapse is now visible at a glance.

### 🧹 Catalog recalibration

- **MiniMax Code scheduling preference gains Earliest Expiry First**: the dropdown previously offered only priority/balance/round-robin — the data chain was already complete (usage emits ledger expiry buckets; the auth.js sort branch doesn't care about quota category), the gap was UI-only. Pick Earliest Expiry and accounts sort ascending by their soonest-expiring bucket (check-in credits in same-day/limited buckets burn first); balance strategy resets to avoid double-priority.
- **CodeBuddy catalog, 4th edition (CN + international, Nov 16 client screenshots)**: both sides rotated the same day — Hy3 has disappeared from the client pickers and is retired per the client-list-is-authority rule; the Hy4 free-now window is renewed (Nov 16-30 daily free allowance); CN gains Hy4 flash (official release, free-now 0.00x, 960K context card; id spelling pending a live probe); CN's Kimi-K3.1-Pro now carries the subscriber-priority tag. On the international side Max (1.33x) stays unlisted for now (a routing-style target with no stable capability row or billing semantics). **The Gemini API lane also gains Gemini 4 Hydrogen / Carbon** — the official model picker's Nov 16 state (daily help = Hydrogen default, hard tasks = Carbon behind the Pro tier), with capabilities and pricing riding the existing Gemini 4 channel; no configuration needed.

### 🎨 UI

- **Quota card provider logos now open the provider management page**: the logo in each card's top-left used to jump straight to the provider's website; it now opens that provider's page inside the dashboard — accounts, models and scheduling all live there, one click closer from the quota view. The website / console link stays at the top of the provider page for when you need official resources.

### 📄 License

- **License change: starting with v1.8.1, this project adopts AGPL-3.0** (previously MIT). Released versions up to v1.8.0 remain MIT. AGPL requires any reuse — including offering it as a network service — to be released under the same license, protecting this project's reverse-engineering work from being taken closed-source. Everyday use and self-hosting are unaffected; the MIT notice for upstream-derived portions is preserved per its terms.

## v1.8.0 (2026-11-16)

### ✨ New

- **WPS Lingxi provider line (new)**: paste a WPS session cookie and go — the provider page walks you through Capture Session (bookmarklet or direct paste), or sync one from CreditDaddy's web sessions. The quota card speaks the credit language: a balance headline plus **per-day expiry buckets** (same-day packs merge, soonest first, far-out packs collapse into a "further expiry" row) and a countdown to the earliest expiry; connection rows carry an earliest-expiry badge and one-click re-capture (🍪). **Native daily check-in** — flip the Experimental toggle and every Lingxi connection claims its daily credits automatically (100/day, 200 on day seven); manual check-in lives on the connection row, and the quota card shows "Checked in today · N-day streak". Free-tier chat does not deduct credits.
- **Meoo provider line (new)**: connect via OAuth or by pasting a control-plane key; the per-project service AK resolves itself and self-heals. The quota card shows the full points ledger — balance plus **per-batch expiry** (subscription / daily-login / invite grants each carry their own expiry; daily grants roll on a 6-day window). The Experimental page adds an auto daily-claim toggle (login-equivalent action + ledger delta verdict), model rows carry price-tendency badges (cheap / moderate / pricey / premium, matching the official picker), and the connection test walks the whole chain (control plane → project AK → gateway), telling you exactly how to fix a missing project. **Nov 16 additions**: a dedicated meoo_ak_ paste entry also appears with zero connections, and the shared-cloud quota wall (a PRO/MAX feature) no longer blocks the key — the AK lands on whichever project still has an instance.
- **DeepAI Code provider line (new)** (Nov 16 addition): paste the long-lived API key the desktop app issues at Google/Apple sign-in — it is stored locally in `deepai-account.bin` and the provider-page notice gives the exact path; no session refresh to babysit. The 27-model catalog resolves live per connection so new models surface automatically: 11 unmetered free models plus 16 that spend the daily Theos grant. The quota card speaks Theos — balance headline + daily-grant detail + next refresh time. Auth rides a custom `Api-Key` header plus the Theos billing-lane header.
- **DeepAI Code panel-native browser sign-in (Meoo-style)** (Nov 16 addition): adding a connection now runs the browser sign-in inside the panel — open the DeepAI sign-in page (Google/Apple), paste the callback address from the address bar back into the panel, and the server exchanges the key and creates the connection. Nothing to install locally, no key to copy; an existing key can still be pasted manually in the same dialog.
- **DeepAI Code: no-desktop sign-in + free/quota model labels** (Nov 16 addition): the API key no longer requires installing the desktop app — the deepai-auth helper runs the same browser sign-in flow the app uses (desktop_auth callback + exchange) and prints the long-lived key after one login; the provider notice is localized. Model rows now label every model: a green Free badge for unmetered models and a Quota N badge showing the per-request Theos cost. The billing-lane header tracks the desktop's current value (4) and requests carry an explicit User-Agent (upstream rejects the Node default UA).
- **Antigravity model catalog refresh**: the Gemini 4 Hydrogen tiered family (High / Medium / Low) added, matching the IDE's 2026-11-16 model list.
- **Antigravity identity-sentence rewrites completed + fingerprint bumped to 2.32.1** (Nov 16, evening): Google started rejecting Codex CLI and pi clients by their system-prompt identity sentences (a fake 429 quota-exhausted, not a real quota limit) — both openers are now normalized into a neutral description; leftover Codex harness sections rename case-preserving (Codex → Antigravity), while pi deliberately gets no word-level rename to protect API/pip from collateral. Together with the earlier Hermes / OpenCode / Claude SDK rules, all four competing identity sentences are now covered. The client fingerprint aligns with the official IDE 2.32.1.
- **DuMate provider line (new)**: web-cookie sign-in with QR-code login (no spawned browser). The quota card speaks the credit-pool language — subscription window folded beside the balance headline, top-up packs itemised, check-in state off the body. Pack hide-preferences now use a stable composite key so expiring / reordered packs no longer inherit each other's visibility. Display name finalised as "DuMate".
- **Gemini Decision 1 provider** (#110): System One decision models answering with calibrated probabilities; model and connection tests speak the dedicated dialect (`input` field + `x-goog-api-key`), fake keys no longer pass validation.
- **Channel-level privacy redaction rules** (#117): beyond the default key / PEM / JWT / credential-assignment scans, opt-in rules now cover emails, database connection strings (credentials embedded in `postgresql://user:pass@host` URLs), private-range IPs (RFC1918 + CGNAT — Tailscale's 100.64/10 included) and CN mobile numbers. The edit dialog gained a rules JSON editor (invalid JSON blocks saving), and toggling the switch no longer wipes configured rules.
- **CreditDaddy integration deepened**: Meoo sign-in now happens in CreditDaddy (the dashboard's doomed OAuth entry is gone; CD sync + pasted keys remain), account transfer accepts control-key rows (CD-pushed connections are identical to pasted ones), and the Loomy page links CreditDaddy's latest download.
- **Daily-grant-first scheduling completed**: drained accounts auto-disable and reopen at midnight; exhaustion protection now covers the LAST account — pinned accounts, single-account pools and shrunken pools can no longer burn permanent credits; when a funded sibling is merely cooling down, the retry time follows its lock instead of midnight.
- **Model picker readability**: human-readable model names on the combos page; compatible nodes expose their live model catalog in the picker.
- **Community navigation tidy-up**: sidebar community links fold into a single accordion row; Feishu group ² entry; project home / issue filing moved to the top-right menu; the Loomy page explains the CreditDaddy workflow and invite-code support.
- **Provider wall grouping**: Loomy moved into the "OAuth Providers" group — its credential is an interactive login session rather than a free-tier key, so the new grouping matches intuition.

### 🐛 Fixed

- **Responses lost content at completion**: reasoning / text / tool calls previously collided on one output_index (upstreams typically emit everything on choice 0), so `response.completed` overwrote earlier items — output positions are now allocated independently in announcement order; Responses-namespace tools expand correctly for Chat upstreams.
- **Multi-account fallback pollution**: a failed attempt's preprocessing (media stripping for text models, RTK compression) mutated the shared request body, so a vision fallback received truncated input — every attempt now owns its body.
- **Combined cooldown judgement**: a requested model's unlock time is the LATER of its model lock and the account-wide lock — stale model-lock fields no longer hide a live account lock (GitHub monthly quota).
- **Usage imports keep the original key identity**: masked keys in backups were re-hashed into a non-existent identity — re-imports neither deduplicated (double counting) nor attributed named keys; digests are now used as-is and masks refuse to derive.
- **Backup restore keeps combo disabled models**: `disabledModels` survive restore (legacy backups compatible).
- **DuMate quota card**: incremental-pack double counting fixed; the authoritative balance bar survives an incomplete breakdown; a spent subscription no longer flags accounts with usable top-ups as rate-limited.
- **fnOS management panel (#97)**: root cause of the frequent panel log crashes (sync throws inside async callbacks escalating to process death) + crash self-healing; scheduled auto-update hardened; **auto-updates now drain active/streaming requests before restarting** (a busy round defers and retries instead of killing in-flight chats); overview and update merged into one page; logs now read panel events.
- **Trae**: FlashX 4001 downgrade handling, Doubao SOLO session re-homing, browser login preflight no longer kills the callback proxy.
- **Misc**: media-page card dragging no longer hijacked by links; zh-CN/zh-TW dictionary gaps scanned to zero (22 + 129 entries).

## v1.7.1 (2026-11-11)

### ✨ New
- **Trae direct non-sandbox channel**: Standard chat requests no longer force-allocate a remote SOLO container sandbox. They now route through a lightweight direct channel (`agent_type: "chat"`), eliminating container allocation latency and the SOLO parallel sandbox limit (`running=2`), while explicit solo/work tasks still spin up the cloud sandbox automatically.
- **Qoder supports Qwen4-Max-Preview**: QoDuck has graduated to Alibaba Qwen's latest frontier base model Qwen4-Max-Preview, live across all plans; routed via `qmodel_latest` with 0.1x limited-time multiplier; retired `lmodel` key delisted.
- **Usage stats show real model names**: Qoder's internal codenames (`kmodel_latest` etc.) in usage views and node health now display as their real product names — Kimi-K3.1-Pro, Qwen4-Max-Preview, etc. Historical usage is covered seamlessly; hover to see the raw codename.
- **Dashboard & donation enhancements**: Priority pin for monthly "Plan Credits" in quota breakdown; backer note reminder in donation modal; LAN OAuth import fix for passwordless deployments.

## v1.7.0 (2026-11-07)

### ✨ New
- **Trae split into China / International providers**: Trae CN (trae.cn) and international (trae.ai) accounts never interoperate — they are now two separate provider cards ("Trae" for international, "Trae (China)" for domestic), each with its own model catalog and sign-in entry. The site picker in the login dialog is gone, existing connections migrate with no action, and the CN data plane now points at the current official gateway.
- **Trae authorization upgraded**: sign-in now speaks the current official PKCE + authorization-code flow (both legacy and new callback shapes accepted), token/account endpoints moved to the current gateway hosts, executor requests carry per-account device fingerprints (no more shared hardcoded device id), and the international data plane fails over across gateway hosts. Existing connections need no action.

- **Media providers → Music**: a new Music category in the sidebar that generates full songs.
  - **ACE Music**: hosted ACE-Step — a song in tens of seconds, returned as a playable, downloadable MP3.
  - **StepFun StepAudio 3 Music** (free for a limited time): the official async API. A one-line description gets lyrics written for you; multi-line text is sung as-is.
  - The example card has a built-in player and download button, so you can switch model, connection and prompt and try it on the spot.
- **Qoder catalog sync**: Kimi-K3.1-Pro, Kimi-K2.8-Preview, MiniMax-M3.1-Flash; the CN site also gains Step-5-Preview and the "Fast" tier.
- **CodeBuddy catalog refresh + proxy fingerprint bump**: both CN and international now mirror the latest client model lists — adds Kimi-K3.1-Pro / MiniMax-M3.1-Flash / Xiaomi MiMo-V2.6-Pro (CN) and the GPT-6 family (intl, with first published multipliers), drops retired models on both sides, and refreshes every credit multiplier. The three badge types render faithfully: Free now (Hy3/Hy4 daily allowance through Nov 15), Sub priority, and night discounts. The proxy request fingerprint now matches the official CLI 2.180.0.
- **Model selector footer**: shows how many models are selected plus a Done button, so multi-select no longer reopens the dialog on every click.
- **LongCat-2.5 GA**: LongCat (Meituan) LongCat-2.5 — 1M context, 256K max output, image and video input, thinking toggle as before. Available on both the CN and international sites; 2.5-Preview stays online.
- **Release-notes audit script**: `npm run audit:release-notes` checks before publishing that the notes include the 📦 Install channel table and the Full Changelog compare link, and fails loudly when either is missing.
- **Theme picker + four new themes**: the theme button in the header now opens a picker anchored at the top-right — switch instantly with live mini previews. New: Gruvbox, Nord, Dracula, and Glass light/dark (iOS-style frosted sidebar and cards, with colorful page blobs showing through). Groups are Classic / Glass / Stylized; "Follow system" now lives inside Classic and Glass as a per-group toggle; the sidebar brand icon stays coral orange.
- **fnOS management panel**: the fpk ships a standalone management panel (bound to the NAS loopback by default, exposed per deployment via the fnOS gateway): one-click quick update (multi-thread segmented download + resume, automatic rollback to the previous build on failure), browser upload install for offline NASes, a daily auto-update schedule you can set, plus service ops — main-app status, log filtering, restart.


### 🐛 Fixed

- **Trae browser sign-in "Login Failed / network error" fixed**: the official authorization page only accepts an `/authorize` callback URL, but we were sending `/callback`, so the popup died on a "Login Failed, network error" screen before showing any login UI. Now aligned with the official client (`/authorize`); browser sign-in reaches the QR / phone-number login screen on both the China and international sites.
- **Reasoning-only answers were discarded as empty (#96)**: some upstreams end a turn with thinking content and no body text, which clients like Hermes Agent treat as an empty reply and drop. Combos now fall through to the next model; a single model promotes the thinking into the body instead — emitted before the finish marker, so clients actually read it.
- **Tool calls polluted with a synthetic text frame**: Claude / Gemini tool turns got extra text appended after translation; fixed.
- **Same-named resource packs overwriting each other**: with several packs (LongCat and others), the per-pack breakdown now lists them as "Bonus Pack 1/2/3" with individual expiry countdowns instead of only the last one.
- **Music generation accounts and permissions**: a content-filter rejection or task timeout no longer cools down the whole account; `/v1/audio/music` only accepts music models; per-key model allowlists apply here too; the connection picked in the example card is actually honoured.

## v1.6.6 (2026-11-03)

### ✨ New

- **Brutal theme (#95, thanks @805889095-eng)**: a third Neo-Brutalism skin — cream paper, hard black outlines, zero-blur shadows — cycling system/light/dark/brutal. Status colors, heatmap and announcement/donation cards get site-wide solid sticker treatment; fixes first-paint theme flash and mobile address-bar tint.
- **Announcements load instantly everywhere**: a new same-origin announcements API with a bundled offline fallback and silent background sync — no more "Failed to fetch" on fnOS remote access or Chinese networks; the first-visit unread badge works immediately.
- **Per-connection privacy toggle (#90)**: flip privacy redaction right in the connection editor; a 🔒 badge marks it on the connection list.

### 🐛 Fixed

- **Prerelease versions wrongly reported "up to date"**: version comparison now follows full SemVer, so `1.6.x-test.N` builds correctly see newer stable releases.
- **Unconfigured providers leaking into the combo picker**: local tools like Devin CLI no longer clutter the model selector with their static catalogs.
- **Xiaohongshu Dots3 capabilities**: 512K context + vision + reasoning declared instead of falling back to 200K defaults.
- **Streams abort instantly on client disconnect**: upstream work stops immediately instead of running on for 500 ms.
- **Gemini 3.6/3.7/3.8 tiered models 400 fix**: `none/minimal` thinking intents are floored to `low`.
- **Brutal polish**: state borders no longer clobber solid/hover variants; donation icons and the sidebar logo align with the sticker language.

## v1.6.5 (2026-10-29)

### ✨ New

- **Desktop background check & silent pre-download (#81)**: on Windows setup builds, new installer versions are automatically downloaded and verified in the background every 6h. Clicking "Check for updates" installs instantly without waiting; Portable/macOS notify without downloading; respects the "automatic update check" toggle in Settings.
- **Doubao web search & single-page fetch provider (#84)**: integrates Volcengine Doubao Web Search and Web Fetch sharing a 500 query/month free quota; maps internal error structures to standard HTTP statuses to drive seamless multi-account failover.
- **Security audit closure & DNS rebinding defense (#43)**:
  - Enforces Host header validation on trusted loopback paths (`isLocalRequest`) to block DNS rebinding attacks from malicious web pages; supports `TRUSTED_HOSTS` allowlist.
  - Documents the login rate-limiting architecture tradeoff (in-memory protection keyed to TCP peer IP).
  - Publishes deprecation roadmap for `LEGACY_FALLBACK_SECRET` and legacy `sk-<random8>` key formats (scheduled for v2.0.0).
  - Hardens Windows Root CA ACLs and locks down update status port CORS.
- **Model ecosystem evolution & upstream features**:
  - Full Claude 5.5 family support (Sonnet 5.5, Haiku 5.5, Opus 5.5) with native thinking parameters.
  - Added OpenAI GPT-6.1 Terra (500k context) and Nace Drex decision engine.
  - CommandCode CLI 1.88.0 headers and Gemini Protobuf Schema type constraint enforcement.

- **iFlytek Loomy built-in + SMS login + points card**: Loomy ships natively in the free-tier section (8 live-verified models); log in with a phone code without the desktop client; connections show a points card (permanent + daily gift points).
- **Combo entry enable/disable + billing fast-fail (#91)**: disable a combo entry without removing it (greyed out, order preserved, scheduler skips instantly); 402 payment-required cooldown raised to 30 minutes.
- **Per-endpoint custom auth headers for compatible nodes (#92)**: upstreams whose /models auth differs from chat auth (e.g. Loomy) accept a header template — one-click model import works out of the box.
- **Privacy redaction pipeline (#90)**: outbound secret redaction + inbound restore, per-connection explicit switch (off by default).
### 🐛 Fixed

- **Desktop build files packaging fix**: packaged installers now reliably include `updateScheduler.js` to avoid runtime startup crashes.
- **Installer reuse state preservation**: fixed an issue where manual update checks reset phase state and failed to reuse pre-downloaded installers.

## v1.6.2 (2026-10-28)

### ✨ New

- **Qoder queue-wait & global queue fast-fail**: aligns with official client behavior by standing in line inside the executor upon code 10605 (≤90s), allowing shallow-queue requests to pass seamlessly instead of immediately returning 429; deep queues fast-fail across sibling accounts and cool down according to upstream's estimated queue drain time.
- **Combo card drag-reorder & pin-to-top (#89)**: supports native card dragging and one-click pinning with persistent order; `/v1/models` combo list order matches the dashboard UI exactly.
- **Media & web provider ecosystem**: added Grok Web (Imagine image & chat), UC Web (Clerk session minting & persistent cookie rotation), Veo AI Free (no-login free generation), and Oxion AI gateway; delisted non-functional stubs.
- **Connection tests cover real generation**: aligned with antigravity #82 semantics, probe strips thinking suffixes so high-effort models are no longer falsely reported as 400 Bad Request.

### 🐛 Fixed

- **Proxy bypass bug for public domains starting with fc/fd/fe80 (#87)**: fixed a bug where public hosts (e.g. fda.gov, fcm.googleapis.com) were misclassified as IPv6 private networks and bypassed HTTP_PROXY.
- **Qoder error handling & stream terminal guards (#88)**: first-frame errors trigger combo fallback; Responses/Claude translators strictly drop invalid trailing chunks after a terminal error event.
- **MiniMax Code quota categorization**: correctly classified as pure credit balance, and the "Claim Credits" button is hidden when no connections exist.
- **Localization cleanups**: completed internationalization for connection bulk delete, proxy application, and batch failure warnings.

## v1.6.1 (2026-10-24)

### ✨ New

- **Antigravity per-model-family quota isolation**: the Gemini and Claude/GPT quota families are now tracked and selected independently — one family running dry no longer penalizes the other; the account-picker logs gained 🟩🟨🟥 health chips and reset countdowns.
- **Scheduling controls by quota type**: accounts are tagged as pack asset / rolling subscription / pure balance / gateway-free, and the provider page offers matching strategies (earliest-expiry-first, lowest/highest-balance-first, round-robin).
- **zcode-free trial pack adds GLM-5.3** (1024 Dev Day event, 200M/day).
- **Combo router decision logs** now carry confidence and the runner-up candidate, so tuning can tell a landslide from a coin flip.

### 🐛 Fixed

- **Antigravity connection test now covers the real generation path (#82)**: accounts flagged by Google risk control (VALIDATION_REQUIRED) no longer show a false green — the per-model test sends a minimal generate through the same executor chain as real chat, the error carries a clickable verification link (new /v3/ URLs supported), and un-graylisted models are reported red with an actionable message. Test errors are fully localized.
- **Multi-account burn-down fix**: subscription accounts split health into short/long windows — either window hitting bottom turns the row red and hands traffic over instead of pinning an exhausted account; CodeBuddy / Qoder asset packs are burned strictly by expiry (the soonest-expiring pack goes first instead of rotting away).
- **Quota cards**: drained monthly gift packs no longer count into the pooled denominator (the CodeBuddy 30/130 illusion), and expiry countdowns survive exhausted-pack removal.
- **Quota cooldown**: the unlock cap for quota-window 429s moved from 30 minutes to 24 hours — no more hammering upstream every half hour; the "resets in a while" placeholder is fixed.
- **Combo router**: decision cards treat only "recently failing" as a negative signal, so cold members stop being systematically skipped; the Drex decision request shape is fixed and the router strategy no longer silently degrades on every request.
- **System One decision providers (drex / v1m / thx)**: wired into connection tests and key validation — the "Check" button no longer always reports Invalid.
- **CD-pushed quota rows**: packs whose numbers live inside the name (e.g. LongCat) are no longer read as full/unused.

## v1.6.0 (2026-10-21)

### ✨ New

- **Upstream 9router v0.5.95 → v0.5.104 selective port**: Gemini 4 Argon across gemini/vertex/antigravity; antigravity Claude Sonnet/Opus 5.5 with family-shared quota routing; antigravity catalog refresh (default 3.8-flash-medium, IDE fingerprint 2.22.0); Codex GPT-6.1 Sol with the Responses Lite transport; gpt-5.5 family retired; PDF input capability for all current Claude models.
- **Inception Labs provider**: Mercury diffusion models (~1000 tok/s); mercury-3 at 50% off launch pricing ($0.10/$0.35); new keys include 100M free tokens; quotas arrive via the CreditDaddy generic card.
- **Combo router strategy**: fixed order/round-robin ignores model strengths; Router analyzes the prompt and routes to the best-suited member (one extra call); failures/timeouts fall back to the original order within 8s.
- **Trae CN (trae.cn) login**: site selection, callback self-verification, bare-token probing; CN/international accounts are not interchangeable and mismatches get a clear message.
- **MiniMax free lane returns + daily auto check-in on subscription lines**; M3.1 Flash official ids aligned across all lanes.
- **Header announcement system**: free-model promos and breaking changes pushed live (GitHub raw → Gitee mirror → local cache fallback).
- **API key permission picker**: allowed models/combos are now checkbox-based.
- **MiniMax Code "checked in today" badge**: CreditDaddy-pushed check-in state with streak days.
- **Earliest-Expiry-First routing hardened against overdraft**: drained gift/refill packs no longer hijack the expiry ranking, so accounts stop converging on the same reset point; Round-Robin auto-disables while Earliest Expiry First is active, with new user docs for the polling/quota-pack logic.
- **Configurable quota refresh interval**: default 5 minutes, selectable 1m/5m/15m/30m/1h instead of a forced 60s poll; Auto-Ping upgraded to three modes (off / ping-on-reset / fixed local-clock schedule), one entry shared by the quota and provider pages.
- **CodeBuddy "checked in / active" badge judged locally** (from the newest quota pack's cycle start, no external push needed); **Qoder CD Sync / Native dual-entry badges**.

### 🐛 Fixed

- **MITM bypass connect-timeout key typo**: requests were killed by a ~1ms timer and fell back to hijackable direct connections (PR #76 follow-up).
- **Trae SOLO gateway cross-site race**: tokens no longer hit the wrong site under concurrency.
- **MiniMax check-in status 404**: the status endpoint was mistakenly POSTed; now GET, check-in works.
- **Node health punished fast models**: the latency axis now uses TTFT, so long-output fast models are no longer dragged down by total duration.
- **CodeBuddy intl "daily active session" retired** (upstream cancelled the campaign); **CodeBuddy CN message guard raised to 5000**.
- **Alibaba Token Plan CN added**, all four Alibaba cards labeled Intl/CN; **Qoder promo rows** show a readable deadline; **API key validation hints** are translated.
- **Quota-pack cycling bug drained one account to overdraft (T0)**: periodic gift packs could hijack the earliest-expiry ranking and wedge the relay ring onto a single carrier; fixed with a gift-pack exclusion rule, full incident report published.
- **River AI connection test falsely reported "not supported" (issue #80)**: now covered by the generic OpenAI-compatible check.
- **Provider detail page could fail to load entirely**: a missing class-utility import behind the Round-Robin greying crashed the page on render; covered by browser-level verification now.
- **Tencent WorkBuddy 400 risk control**: DeepSeek Harness identifiers are scrubbed from outbound requests automatically.

### 🎨 UI

- Sidebar font restored to 14px with a new Community section (Feishu/Discord/Telegram/GitHub); the full changelog now opens inside the modal (fixes the fnOS shell being unable to open new tabs); the donate modal was rebuilt (AiFaDian + three vector QR codes + Star button); header announcements with an unread badge.


## v1.5.1 (2026-10-18)

### ✨ New

- **WorkBuddy / CodeBuddy Intl DeepSeek-V4.1-Flash free period & channel unblocked**: The full set of official client conversation headers (`X-Conversation-ID`, `X-Conversation-Request-ID`, `X-Conversation-Message-ID`, `X-Request-ID`, `X-Agent-Intent`, `X-Agent-Type`) is now injected on both CodeBuddy lanes, clearing the upstream 11128 "unapproved channel" WAF gate. `deepseek-v4.1-flash` on the intl gateway is marked free through Oct 31 (green `free` badge) and reverts to 0.11x automatically afterwards.
- **CodeBuddy CN compensation & gift claim**: Automatic periodic checks & background claim for CodeBuddy CN temporary compensation (e.g. 500 bonus points) and first-month gifts, guarded by experimental toggle `codeBuddyCompensation`; manual one-click claim button in provider settings; auto-refresh token on 401.
- **Combo model picker "Connected providers only"**: Filter provider choices in combo setup to easily pick active, connected models.

### 🐛 Fixes

- **CodeBuddy CN payload cap raised from 3.2MB to 32MB**: the old local guard kept rejecting genuine long sessions (payload size is correlated with, not causal to, the 11128 gate). Anything under 32MB now goes upstream.
- **Antigravity dual-window quota & full verification link**:
  - Full support for Google's official 5h/weekly dual-window quota summary for Gemini & Claude/GPT; stripped redundant standalone image entries sharing the same quota pool;
  - Preserved full 600+ character Google account verification URLs without truncation.
- **Claude SDK / CLI non-streaming response format & headers**:
  - Fixed Antigravity/Gemini non-streaming retries returning raw Gemini structures to Claude clients by translating to standard Claude Message objects (`body is JSON but not a Message (HTTP 200)`);
  - Enforced compliant `req_` request-id headers expected by Claude CLI validation.
- **Tool result image preservation**: Fixed Claude-to-OpenAI translation dropping base64 images inside `tool_result` blocks, restoring image perception for multimodal models.
- **Cross-turn tool name consistency**: Preserved original function names when identical `tool_call_id`s are reused across conversational turns (PR #66).
- **Combo auto-compact & fast fallback**: Enabled capability aggregation for unqualified combo IDs; allowed fast fallback on CodeBuddy CN extreme payload rejections.
- **Badge icon sizing**: Fixed CodeBuddy "Paid Tier" and "Sub Priority" badge icons overflowing cards in compact views.

## v1.5.0 (2026-10-15)

### ✨ New

- **"Earliest expiry first" upgraded to ring relay**: the same toggle now covers quota packs, recurring subscription windows and stored-value balances, and for dual-bucket providers (Antigravity/Gemini 5h+7d, MiniMax Code M Plan) it burns one carrier account to the bottom, steps forward only (never cuts back), and hands off invisibly below the 5% red zone — no more whole-pool synchronized drain.
- **New providers**: MiniMax Code subscription lanes (CN + Global, device-code OAuth, M Plan windows + Credits tracking), River AI (usage-based, dual OpenAI-compatible endpoints), ModelScope (20 mainstream models + passthrough), Codiv and HAL-X THX-01 (System One decision-model endpoint).
- **Generic external quota push**: companion apps (CreditDaddy first) POST parsed quotas to `/api/external-quota/<source>` and they render on the unified quota page; "same-name claim" attaches a pushed balance to the routing connection card when the alias matches the connection name.
- **Per-key model/combo allowlists**: client API keys can be restricted to a set of callable models or combos; violations return 403. Editable on the Endpoint page.
- **Gemini 4 "Argon" onboarded**: capabilities (vision + reasoning + search + 1M context) and official pricing ($2 / $10).
- **Rerank category**: a new `/v1/rerank` endpoint and model kind, wired for Cohere, Jina AI and SiliconFlow (BGE Reranker) — send a `query` plus candidate documents, get relevance scores back; drop-in precision re-ranking for RAG pipelines. A "Rerank" entry appears under Media Providers, with an interactive example card.
- **LongCat token packs**: CreditDaddy can push LongCat token-pack balances to the quota page (same-name claim attaches them to the connection card); gift/purchase packs render per-pack with the official burn-order rules.
- **Connection-status filter on the providers page**: filter the provider wall by Active / Error / Inactive / No connections — "Active" covers connected providers and keyless providers whose topology toggle is on; the popover menu matches the dashboard's own control language instead of a native select.

### 🐛 Fixes

- **"Refresh quota" on claimed connection cards now calls the pusher back** — it used to only re-read the local snapshot, so CreditDaddy never saw a request and the numbers never moved; the refresh now POSTs the pusher's callback first, with the spinner up throughout.
- **Usage topology no longer renders delisted providers** — a provider removed from the registry (e.g. Token Harbor web session) but still holding residual connection rows no longer resurrects as a ghost node.
- **Drained 0-credit packs no longer hijack the expiry countdown** — spent packs used to keep ranking their account to the front; ranking now happens on live packs only.
- **Mixed-case namespaced model ids no longer lose images** — resellers exposing `vendor/Model-Name` hit a case-sensitive capability lookup and had vision silently stripped; a case-insensitive canonical fallback fixes it.
- **Qoder DeepSeek / GLM / MiniMax tiers get vision back** — these tiers accept image input upstream, but missing capability rows stripped images; now restored per live-tested results.
- **MiniMax Code "Credits" card no longer prints the same number twice**; unclaimed river / modelscope connections now show a "same-name claim" hint instead of "Usage API not implemented".

## v1.4.0 (2026-10-10)

### ✨ New

- **Daily token limit per API key** — every client key can carry a daily cap (e.g. 100M/day); over the cap, `/v1/*` returns 429 `rate_limit_error` until the server's local midnight reset. A global master switch lives on the Endpoint page; limits can be edited or cleared per key at any time, and each row shows today's usage share live.
- **Quota card icons link to provider sites** — the provider logo on every quota card now opens the provider's website/console in a new tab.
- **"Hide zero-balance provider cards" toggle** — a second view filter on the Experiments page: connections whose packs are all at 0 balance/credits can now be hidden wholesale, independent of — and stackable with — the existing "hide cards with no quota" toggle.
- **"Needs re-auth" account state** — when an OAuth account's refresh token becomes unrecoverable, the connection row lights up "Needs re-auth" and the account is cooled down for 24h instead of being hammered every 2 minutes; re-authorizing recovers it instantly.
- **CodeBuddy catalogs aligned with the official credit page** — the international line gains the entire Claude family (Opus 5.5 / Sonnet 5.5 and 6 more), Grok-4.7, Gemini-3.8-Flash and GPT-6.1-Sol; the CN line gains GLM-5.3-FlashX (0.14x) and StepFun Step-5-Preview (0.43x); Space-Bunny returns to 0.08x as the promo window ends. New "Paid tier" and "Subscription priority" model badges.
- **New OpenCode / Token Harbor models** — the OpenCode paid lines pick up freshly listed models including Claude Haiku 5.5 (capability declaration corrected to 1M context); Token Harbor gains `claude-haiku-5.5:free`.
- **Trae Free catalog aligned with upstream** (issue #54) — 18 models added, 10 removed that upstream delisted.
- **CreditDaddy gateway status on the free-provider cards** (issue #49) — already shipped in the revised Windows v1.3.5 assets; this release brings it to every channel.
- **Platform-clustered release asset names** — Windows / macOS / fnOS packages now follow a `Name-Platform-…` convention, so same-platform assets sort together on the Release page.

### 🐛 Fixed

- **Combo context windows now reach clients** — combo entries previously wrote the aggregated capability only into a nested block; clients matching the top-level `context_window` got nothing and guessed the window from the model name — too high — until the upstream hard-failed.
- **Streaming accounting corrected both ways**: a client disconnecting right after the full answer no longer records a failure (issues #48 / #50); a truncated clean EOF no longer records success — it is logged as "truncated"; dropped malformed SSE data lines are now counted and shown in the request detail.
- **Refresh-token handling, three fixes**: a failed persist of a rotated refresh token now errors immediately instead of silently reusing the dead token and getting the whole account signed out upstream; sql.js flush failures reschedule with backoff; when the automatic 401 → refresh → retry fails, the real upstream reason is surfaced to the client.
- **StepFun CN real-name gate no longer misreported as "out of quota"** — the 403 for incomplete face verification no longer locks the model for 2 minutes; the dashboard links straight to the real-name page and combos pass through to the next candidate instantly.
- **GitHub Copilot quota split per category** — chat / completions monthly windows are no longer summed into the resource-pack total, matching the Antigravity presentation.
- **Custom connection names shown first** — connection rows no longer bury a user-set name behind the account's username/email.
- **Model catalog and capability corrections** — clients now receive context/output ceilings aligned with each provider's real values (alias drift, catalog lookup misses and combo aggregation gaps fixed together).
- **Windows installer, three fixes**: upgrades no longer pop "unable to close" or run the old version's uninstaller; a declined UAC prompt no longer fails silently.
- **fnOS packaging fix** — the standalone build's bundled slim `next` module is no longer overwritten (the root cause of installs that would not start).

## v1.3.5 (2026-10-05)

### ✨ New

- **CreditDaddy gateway status on the free-provider cards** (issue #49) — the ZCode Free / MiniMax Free / Trae Free cards now probe the local gateway port (server-side TCP probe) and show at a glance whether CreditDaddy's gateway is reachable, with a download link and guidance when it is not.
- **New Trae Free provider (`trae-free`)** — use Trae (SOLO) remote-agent credits through the local CreditDaddy gateway, same wiring as ZCode Free / MiniMax Free: no login card, shared host/port with a per-line path, 12 models (Doubao Seed Code, MiniMax M2.7, GLM 5 family, DeepSeek V4, Kimi K2.5/2.6, Qwen 3.5/3.6) and thinking-stream support. Its card now shows the official Trae (SOLO) desktop icon, extracted from the client executable.

### 🐛 Fixed

- **Upgrading no longer hits the "cannot close 10Router" dialog (Windows installers in-place updated)** — the installer now removes the previous version's uninstaller entry itself and skips that frozen code entirely, preventing the ghost-process dialog and silent exit code 2; user data is untouched.
- **A stream that dies mid-flight no longer leaves a green 0-token "success" row** (issue #48) — streaming requests write a placeholder row up front, and it was marked successful before the stream had produced anything. When the upstream then dropped, the abort path never touched the database, so that row was never corrected: a killed request sat in the Details list looking like a completed, free one. In-flight rows now read as in-flight, and an aborted stream is recorded as failed.
- **One model failing no longer marks the whole connection unavailable** (issue #46) — this was the root of it: the per-model lock was being written alongside an account-level "unavailable" flag, even though routing only ever consulted the per-model lock. Sibling models kept working while the connection showed as dead. The flag is now only set for genuinely account-wide failures.
- **A 404 on the CreditDaddy lines is no longer reported as "model not found"** (issue #47) — CreditDaddy moved its gateway endpoints to brand-scoped paths (`/gateway/zcode/…`, `/gateway/minimax/…`, `/gateway/trae/…`), so a 404 means the endpoint, not your model. The message now says so, and the card tells you what to check: that the path keeps its brand segment, and that a CreditDaddy build from before the rename still serves only the old unbranded path and should be upgraded.
- **A partially rate-limited connection now shows amber, not red** (issue #46) — a connection with one model in cooldown is still serving its other models, so it gets its own "Partial" state instead of being painted as a dead account. The status rule also had four hand-written copies that could disagree; they now share one implementation.
- **One model's quota running out no longer reads as "this account is unavailable"** (issue #46) — Google/Antigravity quota is bucketed per model, and so is the lock we store, but the message always said the account was used up. Other models on the same connection keep working for the whole window. The message now names the model and says so; requests that genuinely exhaust the whole account are worded as before.
- **Usage Overview is no longer empty while Details lists 0-token rows** (issue #48) — the two tabs read different tables, and a response that carried no token counts was dropped entirely from one while still being written (as 0 in / 0 out) to the other. The streaming path always estimated a fallback; the non-streaming paths did not. Both tabs now show the same, estimated, counts. Estimates are recorded in the dashboard only — the usage reported to your client is still exactly what the provider returned.
- **Auto-compact default trigger ratio 0.9 → 0.95** — auto-compaction now fires closer to the context limit (threshold levels and the master switch are unchanged; still adjustable on the "Experimental" card).
- **Claude Code / mirasim no longer force compaction at 160K** — the model list reported context windows using the OpenAI convention only, so Claude CLI fell back to its built-in 200K default and started compacting models like Qwen3.8-Max (1M actual) client-side. The Anthropic-convention field is now published as well, so clients read the real window.
- **Dashboard model cards no longer show 1M models as 200K** — Qoder (`qd` / `qdc`), Kiro (`kr`), CodeBuddy CN (`cbcn`) and Antigravity (`ag`) resolved capabilities by alias and fell through to the 200K floor (losing the vision / reasoning badges); Kiro's gpt-5.6 models additionally read a 1.05M window, 5× the real 272K. All four lines are now normalized to the correct 1M values.
- **Trae Free card icon now shows** — the integration shipped without the icon asset, so the card fell back to plain text initials while other screens showed a different (colored) mark. The card now uses the Trae (SOLO) desktop mark everywhere.
- **Trae Free gateway host/port settings now apply** — a missed code path in this release's integration meant LAN host and port configuration had no effect for Trae Free; requests still went to the default local address. Fixed.
- **Qoder plan credits no longer vanish without explanation** (issue #44) — when a CreditDaddy-synced web session expires, the plan-credits row silently fell back to an aggregate that reads zero. The quota card now warns that the session expired, and importing connections validates each account's web session and names the failures.
- **Windows upgrade installs no longer stall on "cannot close 10Router"** — the old app runs elevated (required for MITM on port 443), which a normal-permission installer could not kill. The installer now requests one administrator prompt to close it; declining falls back to the previous behavior, never worse. Both `10Router.Setup` and `10Router-Web-Setup` are covered.
- **Desktop update downloads are now timeout-protected** — a stalled network no longer hangs the update flow forever, and failures clean up leftover temp files.

## v1.3.3 (2026-10-04)

### ✨ New

- **New MiniMax Code Free provider (`minimax-free`)** — use MiniMax free credits (M3.1-Flash-Preview / M3 / M2.7) through the local CreditDaddy gateway, same wiring as ZCode Free: no login card, shared host/port with a per-line path, official icon and a gateway-settings section on the detail page.
- **MiniMax capability wiring matches the official client** — M3.1-Flash-Preview exposes the five official thinking-depth levels (default/low/medium/high/xhigh/max) as pass-through; M3 thinking is an on/off toggle; context reported as 1M.

### 🐛 Fixed

- **zcode-free gateway endpoint** — the ZCode gateway path now carries the `/zcode` segment, matching CreditDaddy's migration (the MiniMax line already used the same shape).
- **CreditDaddy gateway card** — the path field now shows the value that actually takes effect (prefilled, not a hidden placeholder); the remote-access instructions were corrected: the gateway is protected by an IP allowlist and checks no key, so there is nothing to enter (the old text wrongly asked for a key-bearing connection).
- **CodeBuddy CN no longer blocks tool-heavy Claude Code / codex sessions** — the `>60 tools` local cutoff locked out real MCP sessions; tool count is now reported in the rejection diagnostic only, with the 3.2MB size and message-count guards unchanged.

## v1.3.2 (2026-10-03)

### ✨ New

- **Desktop: unified HTML update window** — checking, download progress, cancel and install all live in one branded window consistent with the dashboard; fixed stray scrollbars under Windows fractional display scaling.
- **Desktop: "Update via desktop shell" button** — when the dashboard finds a new version, one click hands the download → SHA-256 verify → install flow to the tray shell; works from remote dashboards (LAN / Tailscale) too.
- **Desktop: installer & About window match the dashboard design language** — the installer/uninstaller gain a branded sidebar; "About 10Router" moved from the native dialog to a branded window.
- **Fixed: Windows upgrades no longer blocked by stale processes (important)** — the old uninstaller could not kill the background service, failing upgrades with "cannot close"; the new installer clears processes up front and the app stops its service deterministically on quit.
- **Space-Bunny added to CodeBuddy CN** (0.03x limited-time, 10/2–10/7); **APInex is back** with a live-refreshed 36-model catalog (free tier grown to 18).
- **Vendor catalog & icon refresh** — Token Harbor free tier gains qwen3.8-flash / mimo-v2.6-flash (1M window, vision); fledge-alpha-free capability row; Atria key link points to the official console; new official icons for Atria / Token Harbor / OpenCode Zen; Dahl Inference retired.

### 🐛 Fixed

- **Model capability reporting is complete** — login-free vendors (zcode-free etc.), custom models of unconnected vendors (opencode-zen etc.) and login-free static models now all publish "context window / max output" so clients stop guessing.
- **Cache hit rate algorithm fixed** — cache-dense requests are no longer silently dropped from the stat (684 rows); cache-write tokens count toward the denominator, making the number honest (agent traffic legitimately sits in the high 90s).
- **Provider detail page** — invite code chip no longer shows twice; provider notice texts fully translated (zh-CN / zh-TW).

## v1.3.1 (2026-10-02)

### ✨ New

- **GLM Coding: Z.ai OAuth sign-in (dual-auth)**: browser authorization alongside pasting an API key; quota cards work with either.
- **New Meta Muse provider (OAuth + model catalog)**: Meta's official Muse Code channel with device-flow sign-in; five Muse Spark models at official pricing.
- **New System One decision provider v1m (v1m.ir)**: a second Jev-compatible decision backend alongside Drex.
- **Codex exposes GPT-6 / GPT-5.6 `[1m]` long-context variants**: 872K window — just suffix the model name with `[1m]`.
- **Experimental "nested cycle quota bars"**: a toggle on the Experimental page restores the concentric nested track for rolling ⊂ weekly ⊂ monthly chains.

### 🐛 Fixes

- **Four upstream 9router v0.5.95 port batches (20+ items)**: codex CLI identity bumped to 0.159 plus a fix for accounts being logged out by auto-ping (refresh-token reuse); grok-cli bumped to 1.0.44 (upstream 426 wall); codebuddy 6004 rate-limit → precise cooldown; Claude trailing-turn retention and thinking-format adaptation plus tool-loop cache breakpoint; new Claude Sonnet 5.5 / Kiro Opus 5.5 models; official GPT-6 pricing and real context windows; same-name tool dedupe for DeepSeek; broader Gemini tool-schema cleaning; strict proxy no longer falls back to direct connections on resolution failure; Responses completion watchdog.
- **Quota fix pack**: reset dates become adaptive countdowns (day+hour / hour+minute / minute+second); the 5-hour timeline centers on now (±12h); the monthly window anchors the bottom of the card; qoder / qoder-cn Auto & Efficient tiers and display-name aliases no longer fall to default capabilities.
- **Sign-in & security**: enabling "Require login" no longer kicks you to the login page; the "Forgot your password?" entry is localized and documents the reset-password file format (any extension works — .txt, .md, …); hidden providers are excluded from usage stats.
- **Drex key link now points at the official invite registration** (Nace is invite-only).

## v1.3.0 (2026-10-01)

### ✨ New

- **CLI Tools "Model Combo Profiles" (Claude Card, #17)**: The Claude tool card introduces a Profiles section, enabling you to save Opus/Sonnet/Haiku mappings, API Key, and context window settings as named presets. Selecting a preset from the dropdown instantly writes to `~/.claude/settings.json` without requiring an Apply click (parity with CC-Switch). Profiles persist server-side and synchronize across NAS, Tailscale, and tunnel connections.
- **Quota Visualization Redesign: QuotaToolbar & Window Timeline**: The usage view features a responsive quota toolbar and cycle timeline (`QuotaWindowTimeline`), visualizing rolling reset countdowns across providers. Includes a non-persisted view tab toggle ("Cards" vs. "Quota windows") that always defaults to Cards on fresh page loads. Segmented pack bars align with CreditDaddy visual semantics with absolute nearest-expiry displays.
- **New Search & Fetch Providers: TinyFish & Keenable (#26)**:
  - **TinyFish** (Free Tier): Full automated support for Web Search and Web Fetch with zero balance deduction;
  - **Keenable** (Standard API Key): Realtime/pro search modes and high-fidelity webpage scraping with `live=true`;
  - Seamlessly integrated across Media Providers and `/v1/search` / `/v1/web/fetch`.
- **ZCode Free Trial Provider (`zcode-free`)**: Route Start Plan and Trust Build credits (GLM-5.3-Flash) through CreditDaddy desktop gateway, supporting remote/LAN gateway host configuration and detailed architecture documentation.
- **Qoder Itemized Resource Packs via CreditDaddy Web Session**: Uses synced browser cookies to directly query exact per-pack remaining credits and expiration dates from the web console, avoiding heuristic approximations while validating account ownership.
- **LongCat-2.5-Preview & International Portal**: Added LongCat-2.5-Preview (1M context, multimodal image/video input, thinking mode toggle) and separate `longcat.ai` provider card.
- **Desktop In-Container Password Management (`639f77a8`)**: Automatically captures and auto-fills credentials for web apps running in desktop shell containers (WorkBuddy, CodeBuddy), securely encrypted at rest via OS-level safeStorage (DPAPI).
- **System Theme Adaptive Mode**: Login and dashboard interfaces automatically track OS day/night mode, powered by pre-paint scripts to prevent screen flashing.

### 🐛 Fixes

- **Adaptive reset countdowns**: quota cards and pack bars no longer show a bare reset date — future resets now read as a countdown whose precision follows magnitude (day+hour / hour+minute / minute+second), with the full absolute time still on hover.
- **5-hour quota view centered on now**: the timeline axis is now the 12 hours around the current moment instead of the calendar day, so "now" always sits mid-track instead of clamped to the right edge by evening.
- **Usage Input Tokens Normalization**: Fixed an issue where prompt tokens on unfolded Claude usage shapes were overridden by cached token counts, resolving the 1:1 display skew for high-cache providers like `zcode-free`.
- **Fresh Install Static Model Exposure**: Ensures `noAuth` providers (opencode, mimo-free, zcode-free) expose models in `/v1/models` on brand-new installs with empty connection tables.
- **OpenAI Responses Content Filter Mapping**: Correctly maps Responses `incomplete_details.reason === "content_filter"` to Chat completion `finish_reason: "content_filter"` instead of `"length"`, preventing client SDKs from assuming context cutoffs.
- **Schemeless Proxy Normalization & Leak Prevention (#36)**: Accepts proxy URLs without explicit schemes (e.g. `127.0.0.1:7890`, normalized to `http://`). Keeps encrypted strings on parse failures to strictly prevent direct IP leak fallbacks.
- **Antigravity Upstream Stability**: Removed obsolete `requestType: "agent"` to eliminate spurious 429 errors; fixed empty string tool response 400s; added bidirectional long tool name mapping; reinforced tool schema sanitization with local `$ref` resolution.
- **Strict Bare Model Resolution (#34)**: Rejects unknown bare model names with a clear 400 error rather than guessing upstream providers and producing misleading 404s.
- **Remote Provider Management Authorization (#38)**: Restored permission for valid virtual dashboard keys to POST `/api/providers` and `/api/provider-nodes`.
- **MITM Security Hardening (#31)**: Passed `ROUTER_API_KEY` via stdin in sudo invocation scripts rather than leaking it through process command line arguments.

## v1.2.1 (2026-09-26)

### 🔒 Security

- **[Important] Locked out after turning on the log-in check (#33)**: with no password of your own, switching "Require login" on left only the hidden first-login password (on fnOS it is generated at install time into a file you never see), so every password you tried was rejected. The log-in check can no longer be turned on before you set a password, empty passwords are refused, and there is now a way back in: **"Forgot your password?"** on the login page. On fnOS, just enter a new password in **App Center → 10Router → Settings**; on any install, drop a `reset-password` file into the data folder.

### ✨ New

- **CreditDaddy integration: read-only quota overview for external dashboards**: `GET /api/usage/quotas` returns every quota-capable connection in one call, normalized the same way as the dashboard's Provider Limits, and accepts a dashboard virtual key (`sk-…`). Results are cached for 5 minutes; a forced refresh (`?force=1`) is limited to once per connection every 30 seconds, and simultaneous requests share one upstream call. No credentials are returned — note that account emails are visible to anyone holding a virtual key.
- **Imported usage now shows an estimated cost**: rows synced in by the 10router-sync plugin or CreditDaddy used to land at $0. New imports are priced on arrival, and existing history is repaired automatically at startup (a source-computed cost is never overwritten; models without a price stay at $0).
- **The "log-in check is off" banner can be hidden**: Settings → Security gains a switch under *Require login*, shown only while the check is off. Hiding the banner takes a confirmation, and it comes back automatically once you turn log-in back on and off again.
- **Automatic update checks can be turned off** (Settings → Security): for installs pinned to a version on purpose. When off, 10Router no longer contacts the update server on its own or shows new-version notices — the dashboard, the tray balloon and the CLI launcher all go quiet. "Check now" and the tray's "Check for updates" still work.
- **Encrypted OAuth import/export on single-auth cards**: the transfer buttons now appear on OAuth-only cards as well — most importantly **MiMo Desktop**, whose signed-in session is the credential you move between machines.
- **Official Qwen pricing**: new-generation Qwen flagships were priced at the cheap wildcard rate (e.g. qwen3.8-max billed at a quarter of its real price); they now use the official per-model rates.

### 🐛 Fixes

- **[Important] After a restart, remote access stayed down until someone opened the dashboard**: tunnel / Tailscale / MITM auto-resume and the other startup tasks only ran on the first page render — on a NAS used purely through `/v1` they could wait indefinitely. They now start with the server.
- **Qoder's queue throttle was returned as the model's reply**: a queued request (`10605`) reached the client as `[qoder error 403: …]` text and was logged as a success. It now fails over to the next account and cools the throttled one for the time Qoder asks for (about 30 seconds).
- **OAuth transfer import was blocked on passwordless dashboards** even from the machine itself; same-machine imports work again.
- **10router-sync plugin v1.5.0**: follows ZCode's new plan-channel ids (Start Plan traffic had stopped syncing since 09-18), counts mirasim cache in input so dashboards stop showing "input 638, cache 113M", and the mirasim correction script no longer adds the cache twice.

### 🔧 Other

- **Auth header names aligned with 10Router**: `x-10r-cli-token` / `x-10r-password` replace the inherited `x-9r-*` names. The old names are still accepted, so existing CLI launchers, plugins and scripts keep working.

## v1.2.0 (2026-09-24)

### ✨ New

- **Xiaomi MiMo splits into three cards, each owning its own account**: cloud (`xiaomi-mimo`: browser sign-in / API key, standard billing), Desktop (`mimo-desktop`: session comes from the MiMo Desktop app signed in on this machine — no API key), and Token Plan (`tp-` subscription keys). One card used to cover two credential kinds, so weekly quota and connection tests were judged by the looser side — the cloud card advertised a desktop-only weekly quota it cannot read. Existing connections created wrong under v1.1.3 are moved back by a migration.
- **MiMo V2.6 in, V2.5 retired**: the whole V2.6 line is in, and MiMo models now declare a **real context window** (1M / 128K output; they previously fell through to guessed defaults). **V2.6 Pro UltraSpeed** joins the cloud and Token Plan cards — a custom-service model: usable straight away with a contract, an upstream error without one, and nothing you have to add by hand.
- **Full StepFun integration**: four channels — China / international × pay-as-you-go / Step Plan — with short aliases `step-cn` / `step` / `stepp-cn` / `stepp`. Step Plan channels spend subscription Credits, expose a native Anthropic API (Claude Code can connect directly), and add the plan-only `step-router-v1`. LLM / TTS / STT are isolated per menu (image generation is not exposed — the provider announced its shutdown); live balance and voucher queries included.
- **ComfyUI local image generation**: connect a local ComfyUI, checkpoints are discovered automatically, SD / SDXL / Flux text-to-image workflows are assembled and served through `/v1/images/generations`.
- **Media provider lists are now drag-sortable with connected-first ordering**, sharing one sort and persistence model with the main providers page; `/v1/models` order follows suit.
- **Combos gained an "switch on empty reply" strategy** (off by default): upstreams that express content filtering as an HTTP 200 empty stream now fall through to the next model — at most 2 by default. Replaying re-bills the full input context, so be careful with large-combination prompts.
- **Pick the model for a one-by-one connection test**: the dropdown defaults to "provider default" because some credentials only cover part of the catalogue — a Desktop session only reaches the desktop models. Qoder now verifies the chosen alias against **that account's live model list** (free), and Qoder CN no longer answers "not supported".
- **"Hide no-quota" moved to Settings → Experimental**, as the quota toolbar had run out of room.

### 🔒 Security

- **No built-in default password.** With no password set (and no SSO) the dashboard **opens on this machine only**; remote requests are refused with a pointer to set one. `INITIAL_PASSWORD` is the only non-interactive bootstrap password. **If you used the old default to sign in from another device, set a password on the host once after upgrading.**
- **Provider credentials are encrypted at rest** (AES-256-GCM), with the key kept outside the database (`$DATA_DIR/credential-key`, or set `CREDENTIAL_SECRET`). A copied or synced database is no longer a credential dump. **Back the key file up with the database — without the key, credentials cannot be recovered.**
- **Usage logs no longer store full API keys** — a readable prefix plus a one-way digest; per-key stats keep working.
- **New Security card (Settings → Experimental)**: listener, password and log-in-check state, effective access and credential storage in one place, plus a **"dashboard: local access only"** switch that applies per request (the `/v1` gateway is unaffected). A warning banner sits on every page while no password is set or the check is off, and turning the check off now needs confirmation.
- **Sessions tightened**: 24h shortened to 2h with sliding renewal (no interruption while working), and this version adds an **absolute cap** — re-authentication after 30 days from the original sign-in, so a stolen session cannot be extended forever.
- **fnOS no longer resets the bootstrap password on upgrade.** The random password now lives in the data directory, which survives upgrades; previously every fpk upgrade replaced it and locked out anyone using the old one.
- **A backup taken with the wrong key no longer silently drops credentials**: it keeps the ciphertext and warns that the original key is needed to restore it (it used to report "downloaded" with none in it).
- **`/api/health` no longer echoes local paths** — the raw driver-load error it returned routinely contained absolute paths.
- **Key files on Windows are restricted by ACL** (encryption and session secrets, like the Root CA key already was); the MITM sudo password no longer encrypts with a fallback key hardcoded in the source.

### 🐛 Fixes

- **[Important] Starting with the wrong key permanently destroyed stored credentials**: restoring the database onto a machine without its key and starting once erased every OAuth token and API key, beyond recovery even after the key came back. Ciphertext is now preserved and comes back with the key.
- **[Important] Some response streams were malformed**: the stop-sequence guard injected its holdover line without a separator, merging it into the terminating frame so some clients (official SDKs included) failed to parse it; Anthropic responses also lacked the event line and used a hard-coded block index. All fixed, and non-text blocks are now dropped whole after a cut (they used to remain as an argument-less tool call a client might execute).
- **[Important] A reply that only called a tool was treated as empty**: with "switch on empty reply" enabled, a model choosing to call a tool was discarded and the next model **re-billed the entire input context**. Tool calls and reasoning now count as content, and the abandoned call's usage is still recorded.
- **Claude Code's auto-mode classifier was always unavailable through the gateway (#18)**: some upstreams accept `stop` / `stop_sequences` and ignore them. The gateway now enforces the client's stop contract in the streaming relay (the sequence itself is not emitted, usage accounting is kept, a truncated `length` is rewritten to a proper stop) and maps stop parameters in both translation directions.
- **MiMo browser sign-in was completely broken over LAN / HTTP**: OAuth `state` generation relied on an API that only exists in secure contexts, so clicking "browser" from another device via `http://LAN-IP` — the normal way a NAS install is used — threw before the flow could start.
- **SiliconFlow CN's short alias was hijacked**: `sfcn` was claimed by two providers, so SiliconFlow requests went to StepFun. It is back with its owner, and a global alias-uniqueness check guards the class.
- **StepFun connection tests answered "not supported"** even for healthy keys; they now run the standard OpenAI-compatible check.
- **Token Plan browser sign-in routed to the wrong cluster**: chat / TTS / connection tests went to the pay-as-you-go host; they now follow the endpoint the platform handed back and we stored.
- **Quota page display and interaction**: under a view filter, "Showing 1-10 of 46" disagreed with the cards on screen (it now reports what is rendered); clicking several "Hidden" chips quickly dropped most of the clicks (five restored two) — all land now; and "Only with balance" is reconnected to manual hiding, so bulk-hidden rows appear in the "Hidden" list and can be brought back by name.
- **Per-key usage merged every key on a machine into one bucket** — the grouping key was a mask identical across keys on the same machine; it now groups by key digest.
- **MiMo miscellany**: an exhausted weekly quota no longer dumps the provider's raw JSON into the connection row; bare TTS model names are no longer silently rewritten; pending browser-login sessions are capped at 8, matching the desktop app.

### 🔧 Other

- Restored 258 UI translations that had gone dead behind the brand rename (they were silently showing English).
- Expiry countdowns no longer collapse across days: 41 hours is `1d 17h`, not `1d`.
- The dashboard's Change Log now only renders released versions — you will not be told about features you do not have yet.
- Installers and docs no longer point users at an unrelated fork's package name.

## v1.1.3 (2026-09-20)

### ✨ New

- **Qoder CN fully restored + daily credits auto-claim**: qoder-cn OAuth device-code / PAT auth, model catalog and usage tracking are back; daily credit auto-claim (experimental toggle + per-card manual claim) with per-pack resource-package display (individual expiry dates, first-expiry-first-spend); official Qoder icons plus live Qwen price multipliers and off-peak half-price countdown.
- **Per-model context-window / max-output pins**: a tune icon on every model row (including auto-discovered ones) overrides `contextWindow` / `maxOutput`; leave blank to fall back to defaults. Applies to model listings and usage accounting alike.
- **Server-side auto-compaction for oversized contexts**: when a request is estimated past 90% of the effective window (threshold selectable 80/90/95%, on by default), older turns are summarized by the same model before dispatch — clients that don't self-compress (ZCode / OpenClaw / custom agents) no longer hit "prompt is too long", with reasoning models handled too; any failure passes the original through untouched. Master toggle lives under Experimental.
- **Drag-to-reorder provider cards** with persistence; disabled providers auto-sort to the bottom; the model API listing now follows card order.
- **OpenCode Free anti-abuse fix, enabled by default**; Antigravity image models added (gemini-3-pro-image / imagen-3.0 etc.); 10router-sync plugin v1.5.0 (ZCode plan-channel id adaptation + sync hardening).

### 🛠️ Improvements & Fixes

- **CodeBuddy CN strict-gateway tool-schema compatibility**: tool parameter roots shaped as anyOf/oneOf/allOf, `$ref` or type arrays are now downgraded to a plain object root before forwarding, fixing whole-request `11129` rejections from clients like ZCode (#27).
- **Quota reset badge no longer disappears**: recurring windows (e.g. MiMo weekly quota) keep showing "resets in N days" even when fully drained.
- **Qoder quota parsing fix**: daily/campaign credits on free accounts no longer show 0/0.
- **CodeBuddy intl DeepSeek reasoning_effort mapping fix** (#23).
- **Stability backports**: 4xx request-level errors no longer trip healthy accounts; successful connection tests clear stale backoff locks; stalled silent streams report in-band error frames instead of looking like normal short replies.

## v1.1.2 (2026-09-18)

### ✨ New

- **Usage dashboard overhaul**: Lifetime stats cards, a GitHub-style activity heatmap (day/week views with hover details), and a node health score table (success rate / latency / speed weighted, expandable per-model rows) on the Usage Details page. The unit-abbreviation toggle now applies globally — overview cards follow the same switch.
- **Xiaomi Token Plan egress-region matching**: Adding or editing a connection auto-selects the cn / sgp / ams cluster based on your network egress (multi-source probing, fail-open), and the connection test button now routes to the selected cluster. MiMo 429 responses carry friendly guidance, and cooldowns honor the upstream "retry after N seconds" hint.
- **10router-sync plugin v1.4.0**: New `/10router-sync:status` command — instance status and today's usage without opening the dashboard.

### 🛠️ Improvements & Fixes

- **CodeBuddy 11128 channel-level circuit breaker**: Channel-wide risk-control hits now trip a provider-level cooldown (no more per-account retry bursts amplifying risk), with bilingual guidance in the error response; extreme request sizes are backstopped locally.
- **Credential auto-refresh fixed (Cline / ClinePass)**: Background refresh no longer fails with 400 — credentials renew automatically before expiry; dead credentials are explicitly flagged as needing re-authorization.
- **Provider & chart cleanup**: Retired public endpoints removed; OpenCode Free / MiMo Code Free moved to a hidden-by-default "Trial" category; model family aggregation fixed (gpt-6, hy4, qwen3.8 etc. are no longer split); Model Type chart legend moved to the top-right with mobile responsiveness.
- **Security**: The single-connection API no longer echoes the Xiaomi desktop session credential in plaintext.

## v1.1.1 (2026-09-14)

### ✨ New

- **Earliest Expiry First multi-account routing strategy**: Solves the pain point of repeatedly exhausting a primary account while short-term promotional packages on other accounts expire unused. A dedicated toggle on the provider details page automatically prioritizes valid packages closest to expiration, with zero blocking and zero request latency.
- **Command Code usage tracking & quota dashboard (#16)**: Full support for 5-hour session rolling windows, 7-day weekly limits, and monthly plan credit allowances/spend. Dynamically detects Go / GOAT / Pro subscription tiers, with countdown timers and balance countdowns.
- **Bulk enable/disable for custom & passthrough models**: One-click bulk enable or disable for custom model catalogs on both OpenAI-compatible endpoints and built-in providers, plus a fix preventing single model updates from overwriting capability attributes.
- **Universal OAuth credential transfer with AES-256-GCM encryption**: Export credentials across all OAuth providers into secure password-protected backups (`10router-oauth-secure-v1`), with smart multi-tier deduplication during import.
- **Official brand SVG icons**: Integrated `@lobehub/icons` with official vector brand icons for 58 providers, supporting automatic light/dark theme adaptation.
- **CodeBuddy check-in & international daily active session**: Check-in upgraded to continuous background scheduling with persistent daily memo deduplication; added daily active session toggle for CodeBuddy International.
- **Desktop client improvements**: Full tri-lingual localization for menu bars, new "Go" navigation menu (open URL / return to 10Router / recent URLs manager), and long-term server log archiving by date.

### 🐛 Fixed

- **Quota panel 0 total & sentinel countdown bug**: Fixed logic where zero-credit accounts were rendered as infinite quota `0 / ∞`, and filtered out far-future sentinel timestamps (such as year 9999) that produced 2.9-million-day countdowns.
- **Quota percentage calculation**: Fixed balance-denominated quotas (e.g. Command Code $9.98) being misread as raw percentages displaying `10% 🔴`.
- **CodeBuddy quota display direction**: Inverted credit pack displays to "Remaining / Total" countdown, aligning numbers with progress bars.
- **CodeBuddy International connection testing**: Added missing IDE transport headers and auth verification handling, resolving "Provider test not supported".
- **Xiaomi MiMo Desktop Preview model errors**: Clarified errors when calling preview models without desktop login, eliminating misleading rate-limit cooldowns.
- **Instant refresh for model disabled states**: Synchronized model availability state immediately upon connection changes, allowing disabled models to be tested directly.
- **Extensive i18n cleanup**: Full English and Traditional Chinese localization across the Endpoint page, provider notices, and API key buttons.

## v1.1.0 (2026-09-11)

> **Version note**: v1.0.9 was skipped and never released — its planned content (Xiaomi MiMo desktop support, etc.) was folded into this release, which grew to minor-level scope; the version number moved straight to v1.1.0. No v1.0.9 tag or artifacts exist.

### ✨ New

- **Xiaomi MiMo Desktop support (one provider, two ways to sign in)**: `xiaomi-mimo` now accepts both an sk- API key (cloud API) and a Xiaomi MiMo desktop-app account — the desktop-exclusive `mimo-x-pro-preview` / `mimo-x-flash-preview` only accept the account cookie, so an API key alone cannot reach them. Both credentials share one provider card; enable whichever you need.
- **Xiaomi MiMo authorization-code sign-in**: after the official authorize page opens in your browser, you can **paste the code shown on that page** straight into the dialog to finish signing in — even if the local callback never connected, or already timed out. The credential is decrypted server-side only and never passes through the browser.
- **CodeBuddy international catalog completed**: every entry was re-checked against the live gateway with real requests, adding five models that were served but missing (GLM-5.1 / GLM-5v-Turbo / MiniMax-M3 / Kimi-K2.7 / DeepSeek-V4.1-Flash) plus `GPT 6.0 Astra`.
- **opencode-go catalog aligned with the official public list (18 models), with a declared endpoint per model**: some models used to fail outright because a missing endpoint declaration sent them down the wrong path; each one now declares its endpoint from the official table.
- **New `gpt-image-2.5` image-model family for Codex / OpenAI**: `gpt-image-2.5` (incl. `-flare` / `-sunburst`), `gpt-image-2`, `gpt-image-1.5` — text-to-image, editing, and multi-image references.
- **Credit-multiplier badge supports limited-time free promos**: the badge shows green `free` during the promo and **automatically** returns to the real multiplier when it ends — no one has to remember to change it back.

### 🐛 Fixed

- **Windows desktop upgrades no longer silently discard old data**: the desktop data directory is also Electron's own config directory, so Chromium fills it with files first and makes it look "non-empty", permanently skipping the old-data migration. The check is now "does the directory already contain our own database".
- **Several real Xiaomi MiMo authorization-code bugs**: the decrypted payload layout was reversed (the actual cause of `decrypt_failed`), the platform requires `app=MiMo`, the callback path is now a random string, and the result is handed back with a 302; pasting a code also keeps working after the callback listener times out.
- **Kiro requests no longer carry a top-level `systemPrompt`** (kiro.dev answers it with an immediate 400 and no retry); endpoint order now prefers the Amazon surface.
- **Claude tool `type` is now decided per provider**: this fixes MiniMax's Claude endpoint (rejected tools without `type`) without breaking DeepSeek's Claude endpoint (which only accepts its own `type` values).
- **Codex strips `\p{...}` regexes it cannot parse from tool schemas**: previously a single property escape in a tool parameter `pattern` failed the whole request with a 400, identically for every account.
- **`better-sqlite3` is skipped on Node 24**: its native addon crashes the process on load there, which used to take the whole server down.
- **AMD Token Factory catalog and capabilities rebuilt from live measurements**: missing chat models were added and a "text-only" misclassification was fixed (images were being silently dropped).
- **CodeBuddy CN's DeepSeek-V4.1-Flash output ceiling lowered to the server-published 128K**: asking for more never errors, it just makes over-limit requests more likely to hit a 400.
- **One provider no longer stores two contradictory disabled-model records**: this fixes models that appeared not to be disabled.

## v1.0.8 (2026-09-09)

### ✨ New
- **AMD Token Factory provider**: free shared OpenAI-compatible endpoints from AMD Radeon Cloud (`DeepSeek-V4-Flash` 1M context + `Qwen3.8-Flash-Next` 262K context); thinking via reasoning_effort with per-model level pickers; same shape as NVIDIA NIM
- **Antigravity quota host fix**: quota summary now queries the correct daily host (matching the native IDE), fixing systematically stale numbers; percentage reads from the backend value instead of re-deriving in the frontend
- **CodeBuddy catalogs aligned to the server (CN + intl)**: the international catalog is re-aligned (adds the Hy4-Preview / Hy3 free tier, GPT-5.6 Sol/Terra/Luna, GLM-5.3, Kimi-K3; drops retired models); the CN catalog now matches too — `DeepSeek-V4.1-Flash` supersedes `DeepSeek-V4-Flash` and the duplicate `Kimi-K3 (1)` slot is gone; every model on both gateways now carries the published credit multiplier
- **Credit-multiplier badges on the model list**: free-quota models show a green `free` chip, the rest show their modifier as `0.79x` (hover for an explanation); providers with no credit system show nothing

### 🔒 Security
- **API key HMAC secret hardening**: built-in fallback secret now triggers a production startup warning; experimental **Key secret rotation** (off by default) auto-generates a per-install secret; `generateKeyId` switched from `Math.random` to `crypto.randomBytes`
- **Dangerous-action confirm dialogs**: "Require API key" off, key-rotation enable/disable, and "Rotate all" now require explicit confirmation; rotation is double-submit protected (server 409 + client guard)

### 🐛 Fixed
- **Non-streaming requests defaulted to SSE (issue #4)**: omitting `stream` now correctly defaults to JSON (OpenAI/Anthropic spec); previously returned `text/event-stream` with trailing `data: [DONE]` that broke strict JSON clients (OpenAI SDK, WorkBuddy, curl)
- **Key rotation confirm dialog stuck open / repeated rotation**: confirm modal now auto-closes before executing; repeated rotations no longer stack "(rotated)" suffixes
- **MCP SSE idle disconnect**: long-lived MCP SSE connections now send a 25s comment heartbeat, preventing NAT/firewall silent drops
- **CodeBuddy CN whitelist false-positive (PR #5)**: Claude Code's own system prompt no longer matches the agent-identity whitelist (was triggering 11128)
- **GLM-4.6V-Flash missing vision (PR #5)**: free vision model now registered with correct capabilities
- **DeepSeek effort "max" rejected by SenseNova (PR #5)**: clamped to "xhigh" for cross-provider compatibility
- **Fetched/imported models now default to disabled (enable on demand)**: bulk imports via "Import from /models" and "Fetch Qoder Models" no longer switch everything on at once — they land in the "Disabled models" area for you to enable as needed, and `/v1/models` now only serves enabled models (a disabled model was previously still listed). Single manual adds stay enabled
- **CodeBuddy CN listing intl-only models (fixed)**: the CN catalog had picked up the GPT/Gemini family that only the international gateway serves, which failed with "model service info not found" when selected; removed from CN (kept in intl) with a test guard
- **DeepSeek-V4.1-Flash output ceiling under-reported (fixed)**: its capabilities capped output at 50K (a leftover from the pre-rename id), which truncated client requests; corrected to the model card's 1M context / 384K output / image input / switchable thinking, and the model's two alias ids now carry the same caps

## v1.0.7 (2026-09-07)

### ✨ New
- **CodeBuddy CN built-in "Total Points" quota row**: the CodeBuddy CN card now leads with a Total Points row summing the live balance of every pack (monthly refills + bonus packs) — no more adding them up yourself; it auto-hides under the "Only with balance" filter once drained; "Bonus Pack" row names are now localized
- **ZCode usage sync plugin (10router-sync)**: import ZCode's local model-usage ledger into 10Router in one step — providers pointed at 10Router are auto-excluded to prevent double counting; re-runs are idempotent via dedup; imported usage shows up in the usage page and the details tab
- **Upstream v0.5.69 selective port**: ① Google-family multi-account background refresh → serial + tiered jitter to dodge anti-abuse risk control; ② Anthropic-compatible nodes on real Claude auto-add context-management beta headers (no more silent model-swap); ③ opencode-go stable sessions (free pool no longer trips risk control); ④ Responses parallel tool-call fix (no longer merges N calls into one); ⑤ Claude Fable weekly-quota tracking; ⑥ codex adds gpt-6-astra etc.; ⑦ codebuddy-cn model catalog aligned to server contract
- **qoder catalog refresh + image passthrough**: model list aligned to server, base64 image direct send; dashboard Antigravity quota grouped by family (per-connection isolation, better than upstream)
- **Desktop tray update path + leaner menu**: desktop update banner now points to GitHub Releases; tray menu merges check-update / about / start-stop into one compact flow
- **copilot switched to VS Code extension guide**: no more MITM intercept — three-step extension config (engine layer retained, manually revertible)
- **Tray icon monochrome**: macOS template icon + Windows dark/light theme black-white adaptive

### 🐛 Fixed
- **`/responses` root-path auth gap (security)**: prefix added, path now enforces API-key check
- **Foreign `server_tool_use` poisoning history after Claude combo fallback (400)**: validate `srvtoolu_` prefix and drop foreign tool blocks
- **MCP deferred tool breaking cache anchors (400)**: anchor now pinned to the last cacheable tool
- **gemini schema tuple validation 400**: `prefixItems` conversion + array missing `items` placeholder
- **antigravity system-prompt competitor brand-clean generalization**: OpenCode naming no longer triggers 429
- **Free-model background-refresh noise + connection-test hang**: de-noised + 15s timeout

## v1.0.6 (2026-09-05)

### ✨ New

- **CodeBuddy CN auto daily check-in** (experimental, off by default): with "CodeBuddy CN auto daily check-in" enabled under Settings → Experimental, the Import / Export buttons on the CodeBuddy CN page are replaced by an automatic daily check-in (each account checks in at a random 00:00–06:00 local time to renew free quota; failures never interrupt the service and a 401 triggers one token refresh + retry) plus a manual "Check in now" button
- **Antigravity quota aligned with the official site (5h + weekly dual window)**: Antigravity quotas on the usage page now use the official retrieveUserQuotaSummary RPC as the primary source, showing exactly **4 cards** per account (Gemini Models / Claude and GPT models × {5-hour, weekly}), normalized to a 0–100 scale; falls back to the old per-model parse when the RPC is unavailable
- **OpenCode Free catalog aligned with the official free list**: adds Big Pickle / MiMo-V2.5 / Ling 3.0 Flash Fin / Nemotron 3 Ultra / Nemotron 3.5 Lightning; deliberately excludes the DeepSeek / Laguna free tiers the official docs have dropped (avoids accidental paid calls)

### 🐛 Fixes
- **Antigravity `ag/gemini-3.8-flash-*` 404**: model addressing now uses per-tier tiered entities and the IDE fingerprint is bumped to 2.11.0 (bare ids 404 with "Requested entity was not found"); adds the un-tiered `ag/gemini-3.8-flash` (routed to the medium tier)
- **"Only with balance" misses newly-checked-in quota packs**: fixed a case where CodeBuddy CN's daily full packs were hidden after older packs were renumbered and the persistent hide never cleared — the hidden set is now recomputed live so any pack with remaining balance (including fresh full packs) always shows
- **Friendly message for free-model 429 rate limits**: when a free-tier model (`oc/*-free`, `contributor-free`, APInex `free/`-prefixed, etc.) hits an upstream rate limit and returns 429, the raw English `rate_limit_exceeded` is no longer passed through — instead a friendly Chinese message is returned showing an estimated wait ("try again in ~N sec/min/hr") when the upstream supplied a reset time, otherwise advising to retry later or switch to a paid tier. Paid models and multi-account fallback are untouched

## v1.0.5 (2026-09-03)

### ✨ New

- **Desktop tray app (Windows / macOS)**: an install-and-go desktop app — system tray menu (open console / start / restart / stop / launch at login) plus an embedded window; closing the window minimizes to the tray. Shares data, keys and port with the npm CLI (the two forms run exclusively). Windows ships an NSIS installer (silent `/S` supported) and a portable exe; macOS ships separate Intel + Apple Silicon dmgs
- **CLI / desktop UI localization**: the npm CLI and the desktop tray now follow the system language (Simplified Chinese / Traditional Chinese / English); override with the `TENROUTER_LANG` env var (`zh-CN` / `zh-TW` / `en`)
- **Self-serve custom providers + new Skills-page skill**: register a custom OpenAI/Anthropic-compatible endpoint (baseUrl + upstream key + models) at runtime with a dashboard LLM key — no source change, no repackage. The Dashboard **Skills** page gains a **10router-add-provider** card and now links to the `main` branch (previously `master`, which 404'd)
- **CodeBuddy CN account JSON bulk import / export** (experimental, off by default): after enabling "CodeBuddy CN OAuth import / export" under Settings → Providers, the CodeBuddy CN detail page shows Import / Export buttons to bulk-import or export account credentials in the third-party (wb) JSON format (import dedupes by identity and skips non-CodeBuddy issuers). Import / export now require a dashboard-password confirmation (prevents anonymous token export in no-login mode)
- **Community welfare providers show by default**: GoRouter / TaBiAI now appear by default (no need to toggle them on), consistent across the provider list / Profile toggle / usage topology
- **Community welfare providers sort into one group**: in the Free Tier list, community providers (GoRouter / TaBiAI) now cluster into one adjacent block per rank group instead of interleaving with regular freeTier providers by priority/name
- **New Agnes AI dual-site providers**: international **Agnes AI** (com) + **Agnes AI (CN)** — each with Agnes 2.5 Flash / 2.5 Pro text models (512K / 1M context, vision + reasoning), plus Agnes Image 2.x Flash image models (standard images/generations endpoint; image-to-image / editing)
- **New "Experimental" settings group**: Profile gains a dedicated Experimental card gathering the developer-oriented default-off toggles (Fetch models from GitHub JSON + CodeBuddy CN import/export) for easy future expansion
- **New provider APInex (apinex.bond)**: prepaid USD-credit third-party gateway (OpenAI-compatible) with 18 models (13 paid + 5 `free/`-prefixed free models); provider pages show a copyable invite-code chip (APInex: `SLEWP68C`)
- **Upstream v0.5.65 catalog sync + new search providers**: adds GLM-5.3-Flash(Vision), GLM-4.6V, DeepSeek-V4-Flash-Vision-Exp, Grok-4.6, Claude-Fable-5.1 and more; new search providers Ollama-Search (reuses your local Ollama key) and Xquik (X/Twitter search)

### 🐛 Fixes
- **Usage table corruption after Cost/Token switch**: toggling the display mode and sorting no longer reverts some rows to currency values; Traditional Chinese usage-table headers are now fully translated
- **Usage table sorting semantics**: token / cost columns now sort model groups by their totals, matching the header arrow direction

## v1.0.4 (2026-09-01)

### ✨ New
- **3 new providers**: **TokenBom** (decentralized token marketplace — idle API keys earn credits, credits call many models; 79-model online catalog), **GoRouter** (free gateway, no recharge entry), **TaBiAI** (free gateway, no recharge entry)
- **Usage history import**: import usage data from 9Router backups (SQLite files) — merged into stats without touching config
- **Notification overhaul**: global toasts moved to top-center; browser-native alert() dialogs replaced with friendly notifications
- **Community welfare providers**: GoRouter / TaBiAI are hidden by default with a "community" badge; toggle them on in **Settings → Providers → Show community welfare providers**

### 🐛 Fixes
- **Provider ordering fixed**: connected providers first, disabled sink to bottom — no longer scrambled by priority
- **JSON catalog models invisible after enabling**: stale disable records are now cleared ("enabled but not listed" resolved)
- **B.AI / CodeBuddy CN model catalogs completed**: missing models that caused "not found" when switching are added
- **Friendly maintenance hints on connection tests**: endpoint down / Cloudflare-blocked shows a maintenance note instead of a misleading "Invalid API key"
- **Account filter reminder**: quota-pack account filter persists; an amber reminder bar shows when a non-default filter is active
- **CodeBuddy CN DeepSeek 11150**: DeepSeek-series calls no longer fail with 400 on the reasoning-effort param (auto/off); coding agents (dsh, etc.) work normally
- **CodeBuddy empty tool name (11133 / unknown tool)**: empty `function.name` in streaming tool calls is normalized, so standard clients no longer mis-detect the tool name
- **Topology still shows hidden community providers**: the usage topology now honors the "Show community providers" toggle — community welfare sites (GoRouter/TaBiAI) are hidden when it's off
- **Skills page i18n + Chinese links**: Skills page text is now localized; in Chinese (zh-CN) the links point to the Chinese skill files

## v1.0.3 (2026-08-30)

### ✨ New
- **4 new providers**: **LongCat** (Meituan), **SenseNova** (SenseTime, free beta), **Dots** (Xiaohongshu Dots Studio, free beta), **B.AI** (aggregator — one key for GPT / Claude / Gemini / DeepSeek / GLM / Kimi / Qwen and more)
- **Model JSON catalogs for custom providers**: custom nodes can pull an online model list, toggle models on/off individually, and manage them in bulk
- **fpk update check goes straight to Releases**: fnOS installs jump directly to the matching release download

### 🔒 Security
- **Progressive login rate-limit**: 5 failed password attempts → 30s / 2m / 10m / 30m lockout
- **Reject placeholder JWT keys**: copying the public `.env.example` key is ignored; a random key is generated instead
- **Fix npm package leaking build-machine secrets**: no more keys / machine IDs / data snapshots in the build artifact

### ⚠️ Notes
- npm package renamed to **`@techysy/10router`** (the old `10router` is an unrelated fork). If you installed `10router-cli`, switch to the new package; data directory unchanged.

## v1.0.2 (2026-08-29)

### 🐛 Fixes
- **Update check no longer points at a third-party package** (affected 1.0.1): version check, update command, and sidebar install command all target the correct package
- **postinstall no longer aborts install**: npm install no longer fails from the warm-up script on WSL paths

### ⚙️ Engineering
- **Test CI added**: tests + regression gate run automatically on push / PR

> ⚠️ **1.0.1 users should upgrade**: its built-in "check for updates" points to an unrelated third-party package.

## v1.0.1 (unreleased; delivered with v1.0.2)

> 1.0.1 was never published as a release (only the npm `10router-cli@1.0.1` briefly existed). The following reached Docker / fpk / standalone users with **v1.0.2**.

### 🔒 Security
- **4 MITM security fixes**: upstream TLS cert validation restored, root CA private key locked to 0600, no longer blindly killing the process on port 443, auto-cleanup of leftover hosts entries (MITM is off by default)

### ✨ New
- **Disabled providers sink to the bottom** via a settings toggle
- **Collapsible desktop sidebar**
- **OpenCode Go quota usage**
- **Gitee mirror fallback for model catalogs** (faster in CN)

### 🐛 Fixes
- **/v1/models no longer returns orphan custom models**
- **Custom node prefix uniqueness check**
- **Fix CodeBuddy executor dropping the Agent system prompt**

### ⚙️ Engineering
- **New npm distribution channel**: `npm i -g 10router-cli`
- **Generic "fetch models from GitHub JSON" capability** (Fetch Models)

## v1.0.0 (2026-08-26)

### ⚠️ Notes
1. **Data directory renamed**: `~/.9router/` → `~/.10router/` (Windows: `%APPDATA%\10router`), auto-migrated on first start
2. **SAML entityID changed**: default issuer is now `urn:10router:sp`; re-register in your IdP
3. **MITM CA renamed**: re-trust the new CA

### ✨ New
- **Rebrand**: 9Router → 10Router
- **i18n multi-region currency**: en / pt-BR / pt-PT / es / de
- **Multi-platform distribution**: Docker (amd64 / arm64), fnOS fpk (x86 / arm × url / iframe), Standalone
