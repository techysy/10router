# `--json` contract of the 10router ops commands

Literal output of `10router status | token | api | verify | build | deploy`, captured on 2026-12-28
(Windows 10, Git Bash, CLI 1.8.9 with the ops/dev commands, `TENROUTER_LANG=en`). Tokens and
user-specific paths are replaced; everything else is byte-for-byte what the commands printed.

Rules that hold for every command:

- `--json` prints **one JSON object on stdout** — nothing else. Progress, children's output and hints go to stderr.
- Exit code `0` ok · `1` failed · `2` usage error. A usage error prints nothing on stdout: the reason is on stderr.
- `schemaVersion` is `1` everywhere today. Fields are additive within a version; a removal bumps it.
- IDs, `reason` codes and enum-like values are stable English. **`error` strings are human text and follow the machine's language**, and so do the hints on stderr — show them to the user, branch on exit codes and keys instead.

---

## `status` — what is installed and which build answers

```bash
10router status --port 20197 --json        # a second instance on another port
```

```json
{
  "schemaVersion": 1,
  "ok": true,
  "launcher": { "version": "1.8.9" },
  "disk": { "version": null },
  "dataDir": "C:\\Users\\<you>\\AppData\\Roaming\\10router",
  "server": {
    "url": "http://127.0.0.1:20197",
    "reachable": true,
    "healthStatus": 200,
    "health": { "ok": true, "driver": "better-sqlite3", "lastDriverError": null, "activeRequests": 0 },
    "versionStatus": 200,
    "version": "1.8.9",
    "installChannel": null,
    "build": {
      "commit": "72b1ae5cda822ec6035433024f04eabfc14c556b",
      "dirty": true,
      "builtAt": "2026-12-27T17:09:38.699Z",
      "buildId": "uXeTQoMA7d4lTAFDkHmm2"
    }
  }
}
```

| field | meaning |
|---|---|
| `ok` | reachable **and** `/api/health` said `ok: true`. Nothing else is judged — a green `status` says nothing about credentials: on loopback `/api/version` answers without one, so a missing token first shows on a protected `api` call |
| `launcher.version` | version of the package this command ran from |
| `disk.version` | the marker the launcher stamps when it starts; `null` when this data dir was never started by it |
| `server.reachable` | `false` → `server.error` says why (`unreachable`, a timeout, a connection error) and every other `server.*` field is absent |
| `server.versionStatus` | HTTP status of `/api/version`; `401` / `403` means no token was sent (see [Reading a 401](../SKILL.md#reading-a-401)) |
| `server.build` | `{ commit, dirty, builtAt, buildId }`; **absent (`null`) on a server older than build identity** |
| `server.installChannel` | the channel the server was built for, when it reports a non-empty one; else `null` |

Exit `1` when unreachable or unhealthy — the report is still printed.

---

## `token` — the credential `api` / `verify` send

```bash
10router token --json
```

```json
{
  "schemaVersion": 1,
  "token": "3f9c1a7e52b4d680",
  "source": "local"
}
```

(token value illustrative.) `source` is `local` (derived from this machine's / `DATA_DIR`'s files) or `args` (`--machine-id` + `--cli-secret`).

On a data dir the server has not yet written its files to:

```json
{
  "schemaVersion": 1,
  "token": null,
  "source": null
}
```

Exit `1`. Without `--json`, stdout stays empty and stderr says `No local token: …`. `source` is the machine-readable way to tell a fresh data dir (`null`) from a wrong one (`local`, yet the instance still answers 401) — `api` cannot: its JSON is the same for both. The bootstrap is one request that carries any token — see [Credentials](../SKILL.md#credentials).

`token` takes no `--port` / `--base-url` (it makes no request): both are a usage error.

---

## `api` — one call against the dashboard API

```bash
10router api GET /api/version --json
10router api GET /api/settings --json
```

```json
{
  "schemaVersion": 1,
  "status": 200,
  "ok": true,
  "body": {
    "currentVersion": "1.8.9",
    "latestVersion": null,
    "hasUpdate": false,
    "installChannel": "",
    "releaseUrl": null,
    "diskVersion": null,
    "updateCheck": true,
    "build": {
      "commit": "72b1ae5cda822ec6035433024f04eabfc14c556b",
      "dirty": true,
      "builtAt": "2026-12-27T17:09:38.699Z",
      "buildId": "uXeTQoMA7d4lTAFDkHmm2"
    }
  },
  "error": null
}
```

A protected route without a usable token — the same JSON when the token sent was rejected; only the stderr hint differs, in the machine's language:

```json
{
  "schemaVersion": 1,
  "status": 401,
  "ok": false,
  "body": { "error": "Unauthorized" },
  "error": null
}
```

| field | meaning |
|---|---|
| `status` | HTTP status; `null` when the server was not reached |
| `ok` | `true` for 2xx only — and that is also the exit code rule |
| `body` | the parsed JSON body; the raw text when it is not JSON; `""` for an empty body; `null` when the server was not reached |
| `error` | network error / timeout text; `null` otherwise |

`PATCH` answers with the saved settings in `body` — the same object `GET /api/settings` returns (abridged):

```json
{
  "schemaVersion": 1,
  "status": 200,
  "ok": true,
  "body": {
    "requireLogin": true,
    "autoUpdateCheck": true,
    "requireApiKey": true,
    "dailyTokenLimitEnabled": true
  },
  "error": null
}
```

On Git Bash the path repair is reported on stderr (`note: the shell rewrote the path to C:/Program Files/Git/api/settings; using /api/settings`); the request itself is unaffected.

---

## `verify` — assert the build that answers

```bash
10router verify --port 20197 --expect-version 1.8.9 --expect-sha 72b1ae5cd --marker autoUpdateCheck --json
```

```json
{
  "schemaVersion": 1,
  "ok": true,
  "baseUrl": "http://127.0.0.1:20197",
  "server": {
    "version": "1.8.9",
    "build": {
      "commit": "72b1ae5cda822ec6035433024f04eabfc14c556b",
      "dirty": true,
      "builtAt": "2026-12-27T17:09:38.699Z",
      "buildId": "uXeTQoMA7d4lTAFDkHmm2"
    }
  },
  "checks": [
    { "id": "health", "status": "ok", "reason": "ok", "facts": { "status": 200 } },
    { "id": "version", "status": "ok", "reason": "ok", "facts": { "version": "1.8.9" } },
    { "id": "commit", "status": "ok", "reason": "ok", "facts": { "commit": "72b1ae5cda822ec6035433024f04eabfc14c556b", "dirty": true, "buildId": "uXeTQoMA7d4lTAFDkHmm2" } },
    { "id": "page", "status": "ok", "reason": "ok", "facts": { "dashboardStatus": 307 } },
    { "id": "marker", "status": "ok", "reason": "ok", "facts": { "matched": ["/_next/static/chunks/app/(dashboard)/dashboard/profile/page-be17e901c5cd05a9.js"], "path": null } }
  ]
}
```

Wrong expectations — everything else still green, exit `1`:

```json
{
  "schemaVersion": 1,
  "ok": false,
  "baseUrl": "http://127.0.0.1:20197",
  "server": {
    "version": "1.8.9",
    "build": {
      "commit": "72b1ae5cda822ec6035433024f04eabfc14c556b",
      "dirty": true,
      "builtAt": "2026-12-27T17:09:38.699Z",
      "buildId": "uXeTQoMA7d4lTAFDkHmm2"
    }
  },
  "checks": [
    { "id": "health", "status": "ok", "reason": "ok", "facts": { "status": 200 } },
    { "id": "version", "status": "red", "reason": "mismatch", "facts": { "expected": "0.0.1", "actual": "1.8.9" } },
    { "id": "commit", "status": "red", "reason": "mismatch", "facts": { "expected": "deadbee", "actual": "72b1ae5cda822ec6035433024f04eabfc14c556b" } },
    { "id": "page", "status": "ok", "reason": "ok", "facts": { "dashboardStatus": 307 } },
    { "id": "marker", "status": "ok", "reason": "ok", "facts": { "matched": ["/_next/static/chunks/app/(dashboard)/dashboard/profile/page-be17e901c5cd05a9.js"], "path": null } }
  ]
}
```

Nothing listening — every requested check reports exactly that, exit `1`:

```json
{
  "schemaVersion": 1,
  "ok": false,
  "baseUrl": "http://127.0.0.1:20196",
  "server": { "version": null, "build": null },
  "checks": [
    { "id": "health", "status": "red", "reason": "unreachable", "facts": {} },
    { "id": "version", "status": "red", "reason": "unreachable", "facts": {} },
    { "id": "page", "status": "red", "reason": "unreachable", "facts": {} }
  ]
}
```

### Reasons, per check

Only requested checks appear: `health` and `version` always; `commit` with `--expect-sha`; `page` unless `--no-page`; `marker` with `--marker`.

| check | `reason` | `facts` | what it means |
|---|---|---|---|
| health | `ok` | `status` | `/api/health` answered `ok: true` |
| health | `not-ok` | `status` | reached, but the body did not say `ok: true` |
| any | `unreachable` | `{}` | nothing answered `/api/health`; the other checks say the same rather than guessing |
| version | `ok` | `version` | equals `--expect-version` when one was given |
| version | `mismatch` | `expected`, `actual` | another version is serving |
| version | `refused` | `status` | `/api/version` answered non-200 and **no token was sent** — a non-loopback target without `--token`. Never on loopback: `/api/version` is open there, so the check passes with no credential and with a wrong one |
| version | `bad-token` | `status` | a token was sent and rejected: another machine's, or another data dir's |
| version | `no-server-version` | — | 200 without a `currentVersion` |
| commit | `ok` | `commit`, `dirty`, `buildId` | `build.commit` starts with `--expect-sha` |
| commit | `mismatch` | `expected`, `actual` | built from another commit |
| commit | `no-build-info` | — | the server reports no `build` — older than build identity |
| commit | `refused` / `bad-token` | `status` | same as the version check |
| page | `ok` | `dashboardStatus` | `/login` 200 and `/dashboard` 200 or 307 |
| page | `login` / `dashboard` | `status` | that route answered something else |
| marker | `ok` | `matched[]`, `path` | the literal is in the served bundle |
| marker | `not-found` | `scanned`, `path` | absent from `scanned` assets |
| marker | `unsupported` | `reason` | the route is missing (`HTTP 404` — older server) or cannot see its build dir (`next dev`) |
| marker | `unauthorized` / `bad-token` | `status` | the route refused (non-loopback only — it is open on loopback): no token was sent, or a rejected one was |

`status` is `ok` or `red`. `ok` at the top level means every check is `ok`. A usage problem — unknown flag, `--expect-sha` that is not 7–40 hex chars — is exit `2` with `usage error: … (see: 10router verify --help)` on stderr.

---

## `build` — the manifest `deploy` trusts

`build --json` prints the manifest it wrote to `build-<target>.json` beside the artifacts. Desktop:

```json
{
  "schemaVersion": 1,
  "target": "desktop",
  "version": "1.9.0-test.3",
  "ref": "13d456b3d",
  "commit": "13d456b3db0f128cd2daa54f3675c51367b83f47",
  "pushed": false,
  "dirty": false,
  "builtAt": "2026-12-27T18:42:11.754Z",
  "buildId": "9gKSwi26dj4zR6y_-yXjy",
  "worktree": "F:\\src\\10router-build",
  "winUnpacked": "C:\\Users\\<you>\\AppData\\Local\\Temp\\10router-eb-out-1.9.0-test.3\\win-unpacked",
  "packaging": "full",
  "artifacts": [
    { "name": "10Router-Win-Setup-1.9.0-test.3.exe", "bytes": 113485411, "sha256": "69caa5b5bf090e4daa2478914516a8d6aa1ec6a3de6c1719c573c98bb86f4fa8" },
    { "name": "10Router-Win-Setup-1.9.0-test.3.exe.blockmap", "bytes": 120187, "sha256": "f77905a1c863e148b8048189d7c88aef0986740209e78d8c164c2a5b8e6cce63" },
    { "name": "10Router-Win-Portable-1.9.0-test.3.exe", "bytes": 113222283, "sha256": "9af5e4fbc6be28d8e75ea8132917c5ddc5bba88a498f52309e7c6d0601aa3efb" }
  ],
  "toolchain": { "node": "v22.23.2", "platform": "win32 x64" }
}
```

NAS (`--target nas`; no `worktree` / `winUnpacked` / `packaging`, but `platform` and `gate`):

```json
{
  "schemaVersion": 1,
  "target": "nas",
  "version": "1.9.0-test.3",
  "ref": "13d456b3d",
  "commit": "13d456b3db0f128cd2daa54f3675c51367b83f47",
  "pushed": false,
  "dirty": false,
  "builtAt": "2026-12-27T18:24:20.241Z",
  "buildId": "KZpWTtnyq3oOMl5ntXGTR",
  "platform": "x86",
  "artifacts": [
    { "name": "10router-1.9.0-test.3-iframe-x86.fpk", "bytes": 37169280, "sha256": "79eba01080e71a722afcd0e991ab99ba93af8e953bcfdcc528f42d5b2bd171fb" },
    { "name": "10router-1.9.0-test.3-server.tar.gz", "bytes": 36798326, "sha256": "ac35532be84eab6c381c2aff28269c73eca4ab48b53a22b3ea084b3f4ec4b519" },
    { "name": "10router-1.9.0-test.3-url-x86.fpk", "bytes": 37165902, "sha256": "58e27e768283c05731f23c1134b26f13109e4cf0b09b61427f2e5c67b2c03437" },
    { "name": "SHA256SUMS-fpk-1.9.0-test.3.txt", "bytes": 203, "sha256": "40fe32e32334be9d6f0c316eb2a1a2ec616378cada810a02537bd28a5f62744f" }
  ],
  "gate": { "sizeMb": 35.1, "entries": 5772, "nodeModulesFiles": 2113 },
  "toolchain": { "node": "v22.23.2", "platform": "win32 x64", "wslDistro": null }
}
```

| field | meaning |
|---|---|
| `ref` / `commit` | what was asked for, and the one commit it resolved to (always 40 hex chars) |
| `pushed` | `false` → the commit is on no remote branch; a warning only |
| `dirty` | always `false` for the isolated tree; kept for symmetry with `/api/version` |
| `buildId` | Next's `BUILD_ID` of that build — what `deploy` later demands from the target |
| `packaging` | desktop only: `full` (Setup + Portable + `win-unpacked`) · `dir` (`win-unpacked` only) · `none` (no artifacts — `deploy --mode hot` only) |
| `artifacts[]` | `name`, `bytes`, `sha256` of every file in the output directory |
| `gate` | NAS only: what the fpk gate measured |

A ref that does not exist stops before any worktree or clone is touched, exit `1`:

```json
{
  "schemaVersion": 1,
  "ok": false,
  "target": "nas",
  "reason": "ref-unknown",
  "error": "--ref no-such-ref-xyz does not name a commit in F:\\src\\10router"
}
```

Every thrown failure has this shape: `schemaVersion`, `ok: false`, `target`, a stable English `reason`, optional `step` / `facts`, and `error` (human text in the machine's language). `reason` values: `ref-unknown`, `version-reused`, `worktree-unsafe`, `head-mismatch`, `tree-dirty`, `git-failed`, `windows-only`, `no-npm`, `no-engine`, `toolchain-missing`, `artifacts-incomplete`, `gate-failed`, `step-<id>-failed` (with `step`), `need-package`, `no-worktree`, `staged-tree-bad`, `not-nas-build`, `sums-bad`, `ssh-refused`, `md5-mismatch`, or `failed`. Branch on `reason`; match on `error` only for display.

`--allow-release` does not exist on `build` or `deploy` — passing it is a usage error. Usage problems are exit `2` on stderr, e.g. `--version must look like X.Y.Z-test.N`.

On Git Bash a leading-slash path (`--clone`, `--base`, `--data-dir`, `verify --path`) is rewritten before Node sees it; the CLI repairs it when the shell identifies the MSYS root (and notes the original on stderr, never in the JSON) and otherwise refuses it with a usage error that names the fix (`MSYS_NO_PATHCONV=1`, or a doubled leading `//`).

---

## `deploy` — the plan, then the verdict

Without `--yes` the output is the plan and `dryRun` is `true`. Desktop, `replace`:

```json
{
  "schemaVersion": 1,
  "ok": true,
  "target": "desktop",
  "mode": "replace",
  "version": "1.9.0-test.3",
  "commit": "13d456b3db0f128cd2daa54f3675c51367b83f47",
  "buildId": "9gKSwi26dj4zR6y_-yXjy",
  "buildDir": "F:\\测试包\\10router-1.9.0-test.3",
  "targetAddress": "C:\\Users\\<you>\\AppData\\Local\\Programs\\10Router",
  "artifacts": [
    { "name": "win-unpacked/resources/app", "ok": true, "sha256": "BUILD_ID 9gKSwi26dj4zR6y_-yXjy" }
  ],
  "steps": ["artifacts", "stop", "ps1", "start", "verify"],
  "verification": ["version", "commit", "buildId", "marker"],
  "dryRun": true
}
```

NAS, hot replace (two of the four artifacts shown):

```json
{
  "schemaVersion": 1,
  "ok": true,
  "target": "nas",
  "mode": "hot-replace",
  "version": "1.9.0-test.3",
  "commit": "13d456b3db0f128cd2daa54f3675c51367b83f47",
  "buildId": "KZpWTtnyq3oOMl5ntXGTR",
  "buildDir": "F:\\测试包\\10router-1.9.0-test.3",
  "targetAddress": "nas:/vol4/@appcenter/10router",
  "artifacts": [
    {
      "name": "10router-1.9.0-test.3-server.tar.gz",
      "ok": true,
      "reason": null,
      "expected": "ac35532be84eab6c381c2aff28269c73eca4ab48b53a22b3ea084b3f4ec4b519",
      "actual": "ac35532be84eab6c381c2aff28269c73eca4ab48b53a22b3ea084b3f4ec4b519",
      "bytes": 36798326,
      "sha256": "ac35532be84eab6c381c2aff28269c73eca4ab48b53a22b3ea084b3f4ec4b519"
    },
    {
      "name": "SHA256SUMS-fpk-1.9.0-test.3.txt",
      "ok": true,
      "reason": null,
      "expected": "40fe32e32334be9d6f0c316eb2a1a2ec616378cada810a02537bd28a5f62744f",
      "actual": "40fe32e32334be9d6f0c316eb2a1a2ec616378cada810a02537bd28a5f62744f",
      "bytes": 203,
      "sha256": "40fe32e32334be9d6f0c316eb2a1a2ec616378cada810a02537bd28a5f62744f"
    }
  ],
  "steps": ["artifacts", "gate", "ssh", "upload", "remote", "verify"],
  "verification": ["version", "commit", "buildId"],
  "dryRun": true
}
```

| field | meaning |
|---|---|
| `mode` | desktop: `replace` / `hot` / `install` · NAS: `hot-replace` / `backups` / `rollback` |
| `targetAddress` | desktop: the install directory · NAS: `<host>:<base>` |
| `artifacts[]` | NAS: every file re-hashed on the spot (`expected` from the manifest, `actual` from disk) · desktop `replace`/`hot`: the tree, anchored by its `BUILD_ID` · desktop `install`: `Setup.exe` with its hash |
| `steps` | what `--yes` would run |
| `verification` | the closed-loop checks after acting |
| `dryRun` | `true` whenever `--yes` was absent |

### What `--yes` adds

After acting, the plan is joined by:

| key | when | shape |
|---|---|---|
| `checks` | every real deploy | `[{ id: "version" \| "commit" \| "buildId" \| "marker", ok, expected, actual, reason? }]` |
| `served` | every real deploy | the target's `/api/version` body after the install |
| `backup` | NAS hot replace | `"server.bak-<epoch>"` — the service as it was before |
| `pruned` | NAS with `--keep-backups N` | names of the backups removed to leave `N` |
| `cleanedUp` | desktop with `--cleanup` | the build worktree that was removed |
| `rolledBack` + `healthy` + `backup` | NAS: a post-swap check failed and the remote script restored `backup` | `rolledBack` is `true`, `healthy` is `true` when the old service answered again, else `false` |
| `gate` | NAS: the fpk gate refused | `{ ok: false, fails: [ … ] }` — nothing was uploaded |
| `rollbackDone` | `--rollback … --yes` | the backup that was restored |

`ok` is `true` only when every `checks[].ok` is.

### Refusals

A changed artifact — already in the dry-run, exit `1`, nothing contacted:

```json
{
  "schemaVersion": 1,
  "ok": false,
  "target": "nas",
  "mode": "hot-replace",
  "version": "1.9.0-test.3",
  "commit": "13d456b3db0f128cd2daa54f3675c51367b83f47",
  "buildId": "KZpWTtnyq3oOMl5ntXGTR",
  "buildDir": "F:\\测试包\\10router-1.9.0-test.3",
  "targetAddress": "nas:/vol4/@appcenter/10router",
  "artifacts": [
    {
      "name": "SHA256SUMS-fpk-1.9.0-test.3.txt",
      "ok": false,
      "reason": "changed",
      "expected": "0000000000000000000000000000000000000000000000000000000000000000",
      "actual": "40fe32e32334be9d6f0c316eb2a1a2ec616378cada810a02537bd28a5f62744f",
      "bytes": 203,
      "sha256": "40fe32e32334be9d6f0c316eb2a1a2ec616378cada810a02537bd28a5f62744f"
    }
  ],
  "steps": ["artifacts", "gate", "ssh", "upload", "remote", "verify"],
  "verification": ["version", "commit", "buildId"],
  "dryRun": true,
  "refused": [
    {
      "name": "SHA256SUMS-fpk-1.9.0-test.3.txt",
      "ok": false,
      "reason": "changed",
      "expected": "0000000000000000000000000000000000000000000000000000000000000000",
      "actual": "40fe32e32334be9d6f0c316eb2a1a2ec616378cada810a02537bd28a5f62744f",
      "bytes": 203,
      "sha256": "40fe32e32334be9d6f0c316eb2a1a2ec616378cada810a02537bd28a5f62744f"
    }
  ]
}
```

`reason` is `changed` (hash differs) or `missing` (file not in the build directory).

A desktop tree rebuilt since the record, exit `1`:

```json
{
  "schemaVersion": 1,
  "ok": false,
  "target": "desktop",
  "reason": "staged-tree-bad",
  "error": "C:\\Users\\<you>\\AppData\\Local\\Temp\\10router-eb-out-1.9.0-test.3\\win-unpacked\\resources\\app was rebuilt since the build record (BUILD_ID or version moved on) — rebuild, or use --mode install"
}
```

`deploy … --json` failures from a thrown error look like the `build` failure above: `reason` (e.g. `staged-tree-bad`, `need-package`, `no-worktree`, `not-nas-build`, `sums-bad`, `ssh-refused`, `md5-mismatch`, `step-upload-failed`, `step-remote-failed`, `step-ps1-failed`), optional `step`, and `error`. `--cleanup` that refuses to delete a non-disposable worktree keeps exit `0` when the deploy itself was green and adds `cleanupRefused: { worktree, reason }` (with no `cleanedUp`).

`--rollback` without `--yes` is the plan only — no ssh:

```json
{
  "schemaVersion": 1,
  "ok": true,
  "target": "nas",
  "mode": "rollback",
  "version": null,
  "commit": null,
  "buildId": null,
  "buildDir": null,
  "targetAddress": "nas:/vol4/@appcenter/10router",
  "artifacts": [],
  "steps": ["rollback"],
  "verification": [],
  "dryRun": true
}
```

`--backups` is the exception to dry-run: it connects and lists, exit `0`, adding `backups: [{ name, bytes }]`.

No usable record in `--build` is a usage error, exit `2`, on stderr — `no build-desktop.json in <dir> — not a desktop build; run 10router build --target desktop first`. So are `10router deploy nas …` (`unknown argument: nas`) and a flag for the other target (`--host applies to --target nas only`).

---

## Without the CLI: the HTTP endpoints

| request | loopback | elsewhere | body |
|---|---|---|---|
| `GET /api/health` | open | open | `{ ok, driver, lastDriverError, activeRequests }` |
| `GET /api/version` | open | `x-10r-cli-token` | `{ currentVersion, installChannel, build?, … }` — `build` absent on servers older than build identity |
| `GET /api/build/marker?needle=<literal>[&path=<substring>]` | open | `x-10r-cli-token` | `{ supported, found, scanned, matched }` — 404 where the route does not exist |

`marker` answers `supported: false` with a `reason` when the server cannot see its own build directory (development mode).
