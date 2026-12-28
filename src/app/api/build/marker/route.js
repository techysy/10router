import fs from "node:fs";
import path from "node:path";

import { getMarkerScan } from "@/lib/markerScan";

/**
 * `GET /api/build/marker?needle=<literal>&path=<substring>` — does the RUNNING
 * build's client bundle still contain a literal?
 *
 * The last mile of a deploy: `/api/version` says which commit is answering, but
 * a hot replace that synced half a tree, or a build whose stamp and content
 * disagree, still passes a version check. Searching the served assets for a
 * string only the new code contains closes that gap — the same assertion that
 * used to be a hand-written grep over `.next-cli-build` after every round.
 *
 * Read-only by construction: only `.js` / `.css` files under the build's own
 * `static/` directory are opened (paths come from the directory walk, never
 * from the request), and the inputs are used with `includes` only.
 *
 * Reachable WITHOUT credentials from loopback (LOCAL_OR_AUTH_API_PATHS): the
 * CLI cannot derive a token for an instance whose data dir it does not know.
 * A scan is a synchronous walk of the bundle, so that openness is paired with
 * the cost controls in src/lib/markerScan.js — a per-build result cache and
 * at most one scan per second — plus a refusal of cross-site browser requests.
 */

const MAX_NEEDLE = 200;
const MAX_PATH_FILTER = 200;
// Bounds so one call cannot read the whole disk: the client bundle is a few
// hundred files / a few MB; media under static/ is skipped by extension.
const MAX_FILES = 5000;
const MAX_TOTAL_BYTES = 128 * 1024 * 1024;
const SCANNED_EXTENSIONS = new Set([".js", ".css"]);

/**
 * Pure decision over a directory tree. `pathFilter` narrows the scan to assets
 * whose URL path contains it (e.g. "dashboard/experimental"), so a marker that
 * legitimately lives in several routes can be pinned to one.
 */
export function scanBuildAssets({
  distDir,
  needle,
  pathFilter = "",
  fsImpl = fs,
  maxFiles = MAX_FILES,
  maxTotalBytes = MAX_TOTAL_BYTES,
} = {}) {
  const staticDir = path.join(distDir, "static");
  const result = { found: false, matched: [], scanned: 0, truncated: false };
  const target = typeof needle === "string" ? needle.trim() : "";
  if (!target) return result;

  let total = 0;
  const visit = (dir) => {
    let entries;
    try {
      entries = fsImpl.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (result.scanned >= maxFiles || total >= maxTotalBytes) {
        result.truncated = true;
        return;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(full);
        continue;
      }
      if (!entry.isFile() || !SCANNED_EXTENSIONS.has(path.extname(entry.name))) continue;
      const urlPath = `/_next/static/${path.relative(staticDir, full).split(path.sep).join("/")}`;
      if (pathFilter && !urlPath.includes(pathFilter)) continue;
      let size = 0;
      try {
        size = fsImpl.statSync(full).size;
      } catch {
        continue;
      }
      if (size > maxTotalBytes - total) {
        result.truncated = true;
        return;
      }
      let text;
      try {
        text = fsImpl.readFileSync(full, "utf8");
      } catch {
        continue;
      }
      total += size;
      result.scanned += 1;
      if (text.includes(target)) result.matched.push(urlPath);
    }
  };
  visit(staticDir);
  result.found = result.matched.length > 0;
  return result;
}

export async function GET(request) {
  const noStore = { headers: { "Cache-Control": "no-store" } };
  // Fetch Metadata is sent by every browser and a page cannot forge it; the CLI
  // sends none. A page on another origin has no business here, and making the
  // browser re-request this route is exactly how it would turn the scan below
  // into sustained load.
  if (request.headers.get("sec-fetch-site") === "cross-site") {
    return Response.json({ error: "cross-site requests are refused" }, { status: 403, ...noStore });
  }
  const { searchParams } = new URL(request.url);
  const needle = (searchParams.get("needle") || "").trim();
  const pathFilter = (searchParams.get("path") || "").trim();
  if (!needle) {
    return Response.json({ error: "needle is required" }, { status: 400 });
  }
  if (needle.length > MAX_NEEDLE || pathFilter.length > MAX_PATH_FILTER) {
    return Response.json({ error: "needle or path is too long" }, { status: 400 });
  }

  const distDir = process.env.TENROUTER_BUILD_DIST_DIR || null;
  if (!distDir) {
    return Response.json(
      {
        supported: false,
        needle,
        path: pathFilter || null,
        found: null,
        matched: [],
        scanned: 0,
        truncated: false,
        reason: "no-build-dir",
      },
      noStore
    );
  }
  const scan = await getMarkerScan(distDir, scanBuildAssets).answer({ needle, pathFilter });
  return Response.json({ supported: true, needle, path: pathFilter || null, ...scan }, noStore);
}
