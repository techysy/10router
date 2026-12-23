/**
 * Absolute reset clocks embedded in upstream error text.
 *
 * Three upstream families spell the same fact differently:
 *
 *   - CodeBuddy CN (6004):  "当前模型超出频率限制，请于 2026-09-28 14:30:00 后重试"
 *   - CodeBuddy INTL:       "frequency limit exceeded, please retry after 2026-09-28 12:00:00 UTC+0"
 *   - Google free tier relayed through CodeBuddy INTL:
 *       "usage exceeds frequency limit, but don't worry, your usage will reset at
 *        2026-12-22 23:36:08 UTC+8, alternatively, you can switch to the other models..."
 *
 * All three name the MOMENT the bucket frees — hours out, not a per-minute
 * hint. The engine needs it for the lock ceiling (a 30-minute cap on a
 * multi-hour window re-hits the same 429 the moment the lock lapses) and the
 * dashboard needs it for the row copy.
 *
 * Timezone handling is the part that used to be wrong in three different
 * ways, so it lives here ONCE:
 *   - "UTC" alone means +00:00 — it is NOT "no timezone, assume +08:00".
 *   - "UTC-5" is -05:00 — a pattern that only ever produced a "+" offset
 *     turned a negative one into +08:00 (a 13-hour error).
 *   - "UTC+8" / "UTC+08:00" / "UTC+0" are +08:00 / +08:00 / +00:00.
 *   - NO timezone at all falls back to the caller's default (CodeBuddy is a
 *     China-based service: +08:00).
 *
 * Deliberately dependency-free and side-effect free: the dashboard imports it
 * from a client component, so it must stay pure.
 */

/** CodeBuddy's service timezone (+08:00) — the default when upstream says nothing. */
export const CODEBUDDY_DEFAULT_TZ_OFFSET_MINUTES = 8 * 60;

/** A wall-clock stamp: "2026-12-22 23:36:08" (space or "T" separator). */
const TIMESTAMP_RE = /(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/;

/**
 * A timezone token directly after a stamp: "UTC", "GMT", "UTC+8", "UTC+08:00",
 * "UTC-5", "UTC-05:30". The sign is captured separately so a negative offset
 * survives; a bare "UTC"/"GMT" is +00:00.
 */
const TZ_RE = /^(UTC|GMT)(?:\s*([+-])(\d{1,2})(?::?(\d{2}))?)?/i;

/** "…resets at <stamp>" / "请于 <stamp> 后重试" — the cue that makes a stamp a reset clock. */
const RESET_CUE_RE = /reset|resets|retry|重置|重试|恢复/i;

/**
 * Parse the first absolute timestamp in `text` plus the timezone token that
 * follows it.
 *
 * @param {string} text
 * @param {{ defaultOffsetMinutes?: number }} [options]
 * @returns {{ epochMs: number, offsetMinutes: number, hasExplicitOffset: boolean } | null}
 */
export function parseResetTimestamp(text, options = {}) {
  const { defaultOffsetMinutes = CODEBUDDY_DEFAULT_TZ_OFFSET_MINUTES } = options;
  const s = typeof text === "string" ? text : "";
  if (!s) return null;

  const m = TIMESTAMP_RE.exec(s);
  if (!m) return null;

  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;

  // The timezone token sits immediately after the stamp (optionally separated
  // by whitespace). Anything else between them means the stamp is not followed
  // by a zone — fall back to the default rather than grabbing a token from
  // further down the sentence.
  const tail = s.slice(m.index + m[0].length);
  const trimmedTail = tail.replace(/^\s+/, "");
  let offsetMinutes = defaultOffsetMinutes;
  let hasExplicitOffset = false;

  if (trimmedTail.startsWith("Z") || trimmedTail.startsWith("z")) {
    // ISO-8601 Zulu form ("2026-09-15T12:52:06Z") — UTC by definition.
    offsetMinutes = 0;
    hasExplicitOffset = true;
  } else {
    const tz = TZ_RE.exec(trimmedTail);
    if (tz) {
      hasExplicitOffset = true;
      if (tz[2] === undefined) {
        // Bare "UTC" / "GMT" — zero offset, NOT "unknown, use the default".
        offsetMinutes = 0;
      } else {
        const hours = Number(tz[3]);
        const minutes = tz[4] === undefined ? 0 : Number(tz[4]);
        const magnitude = hours * 60 + minutes;
        offsetMinutes = tz[2] === "-" ? -magnitude : magnitude;
      }
    }
  }

  const epochMs = Date.UTC(year, month - 1, day, hour, minute, second) - offsetMinutes * 60_000;
  return { epochMs, offsetMinutes, hasExplicitOffset };
}

/**
 * The reset clock an upstream error names — but only when the text actually
 * frames the stamp as a reset ("will reset at …", "请于 … 后重试"). A bare
 * timestamp in an unrelated error must not be read as a quota window.
 *
 * The cue may sit on either side of the stamp: English puts it before
 * ("…will reset at 2026-…"), Chinese after ("请于 2026-… 后重试"). Either one
 * within `maxCueDistance` counts.
 *
 * @param {string} text
 * @param {{ defaultOffsetMinutes?: number, maxCueDistance?: number, now?: number }} [options]
 * @returns {{ epochMs: number, offsetMinutes: number, hasExplicitOffset: boolean } | null}
 */
export function findResetClock(text, options = {}) {
  const { maxCueDistance = 80 } = options;
  const s = typeof text === "string" ? text : "";
  if (!s) return null;

  const m = TIMESTAMP_RE.exec(s);
  if (!m) return null;

  const before = s.slice(Math.max(0, m.index - maxCueDistance), m.index);
  const after = s.slice(m.index + m[0].length, m.index + m[0].length + maxCueDistance);
  if (!RESET_CUE_RE.test(before) && !RESET_CUE_RE.test(after)) return null;

  return parseResetTimestamp(s, options);
}

/**
 * Milliseconds until the reset clock named in `text`, or null when there is
 * none (or it already passed).
 *
 * @param {string} text
 * @param {{ defaultOffsetMinutes?: number, now?: number }} [options]
 * @returns {number | null}
 */
export function extractResetDelayMs(text, options = {}) {
  const { now = Date.now() } = options;
  const clock = findResetClock(text, options);
  if (!clock) return null;
  const delta = clock.epochMs - now;
  return delta > 0 ? delta : null;
}

/**
 * Wall-clock rendering of a reset clock in the VIEWER's local timezone: the
 * upstream stamp is converted to an absolute instant first (see
 * parseResetTimestamp), then printed with the host's local offset — a user
 * in UTC+8 seeing "23:36:08 UTC-5" gets "12:36" the next day, not the raw
 * foreign wall clock. Pass `offsetMinutes` to render in a fixed zone instead
 * (tests / server-side copy). A reset landing on another day than `now`
 * carries the date ("12-23 05:12").
 *
 * @param {{ epochMs: number, offsetMinutes: number }} clock
 * @param {{ now?: number, offsetMinutes?: number }} [options]
 * @returns {string}
 */
export function formatResetClock(clock, options = {}) {
  const { now = Date.now() } = options;
  if (!clock || !Number.isFinite(clock.epochMs)) return "";
  const offsetMinutes = options.offsetMinutes ?? -new Date(clock.epochMs).getTimezoneOffset();
  const offset = offsetMinutes * 60_000;
  const at = new Date(clock.epochMs + offset);
  const today = new Date(now + offset);
  const hh = String(at.getUTCHours()).padStart(2, "0");
  const mm = String(at.getUTCMinutes()).padStart(2, "0");
  const sameDay =
    at.getUTCFullYear() === today.getUTCFullYear() &&
    at.getUTCMonth() === today.getUTCMonth() &&
    at.getUTCDate() === today.getUTCDate();
  if (sameDay) return `${hh}:${mm}`;
  const mo = String(at.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(at.getUTCDate()).padStart(2, "0");
  return `${mo}-${dd} ${hh}:${mm}`;
}
