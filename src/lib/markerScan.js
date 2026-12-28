import fs from "node:fs";
import path from "node:path";

/**
 * Cost controls for `GET /api/build/marker`.
 *
 * The route answers from loopback without credentials (the CLI cannot derive a
 * token for an instance whose data dir it does not know), and one answer used
 * to cost a synchronous walk of the whole client bundle — ~25 ms of blocked
 * event loop per request on a dev box, more on a NAS — repeated for every
 * request, identical or not. The gateway proxies streams on that same loop, so
 * anything that keeps re-requesting the route starves every chat.
 *
 * Two controls, both per process:
 *  - results are cached per (needle, path) and die with the build they
 *    describe: the cache key is the content of `<distDir>/BUILD_ID`, re-read
 *    on every request (a few bytes), so a build that was replaced under a
 *    running server is never answered from the previous one's cache. Without a
 *    BUILD_ID nothing is cached — it is the only proof that the tree is the
 *    same one;
 *  - scans run one at a time and no closer than `minIntervalMs`, whatever the
 *    request rate. A caller whose answer is not cached waits its turn (the
 *    CLI's own timeout for this request is 60 s); simultaneous callers asking
 *    for the same needle share one scan.
 */

const MIN_SCAN_INTERVAL_MS = 1000;
/** Distinct (needle, path) pairs remembered per build — each holds the paths it matched. */
const CACHE_MAX = 64;

export function createMarkerScan({
  distDir,
  scan,
  fsImpl = fs,
  minIntervalMs = MIN_SCAN_INTERVAL_MS,
  cacheMax = CACHE_MAX,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  if (typeof scan !== "function") throw new TypeError("createMarkerScan: scan must be a function");

  /** BUILD_ID the cache belongs to; null while the build cannot be identified. */
  let stamp;
  /** Insertion order is least-recently-used first. */
  const cache = new Map();
  let lastScanAt = -Infinity;
  let queue = Promise.resolve();

  const buildStamp = () => {
    try {
      return fsImpl.readFileSync(path.join(distDir, "BUILD_ID"), "utf8").trim() || null;
    } catch {
      return null;
    }
  };

  const cached = (key) => {
    const current = buildStamp();
    if (current !== stamp) {
      cache.clear();
      stamp = current;
    }
    const hit = stamp ? cache.get(key) : undefined;
    if (hit) {
      cache.delete(key);
      cache.set(key, hit);
    }
    return hit;
  };

  const remember = (key, result) => {
    if (!stamp) return result;
    cache.set(key, result);
    if (cache.size > cacheMax) cache.delete(cache.keys().next().value);
    return result;
  };

  return {
    /** Resolves to the scan result for (needle, pathFilter): from the cache, or from a scan run in its turn. */
    answer({ needle, pathFilter = "" }) {
      const key = `${needle}\u0000${pathFilter}`;
      const hit = cached(key);
      if (hit) return Promise.resolve(hit);

      const turn = async () => {
        // Whoever ran while this one waited may have answered the same key.
        const again = cached(key);
        if (again) return again;
        const wait = lastScanAt + minIntervalMs - now();
        if (wait > 0) await sleep(wait);
        const result = scan({ distDir, needle, pathFilter });
        lastScanAt = now();
        return remember(key, result);
      };
      // A scan that throws must not stall the callers queued behind it.
      const result = queue.then(turn, turn);
      queue = result.catch(() => {});
      return result;
    },
  };
}

let shared = null;
let sharedForDir = undefined;

/** One set of controls per process and build dir — a cache only pays off when every request shares it. */
export function getMarkerScan(distDir, scan) {
  if (!shared || sharedForDir !== distDir) {
    sharedForDir = distDir;
    shared = createMarkerScan({ distDir, scan });
  }
  return shared;
}

/** Tests only: the controls live as long as the process, like the build they describe. */
export function __resetMarkerScan() {
  shared = null;
  sharedForDir = undefined;
}
