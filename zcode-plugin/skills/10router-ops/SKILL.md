---
name: 10router-ops
description: Operate a 10Router instance the verifiable way — see which build is running, authenticate to the dashboard API, read or change a setting, prove that an install / upgrade / hot replace really landed, build a test package from an exact commit, dry-run then deploy it to a desktop or a NAS, list or roll back NAS backups — using the `10router status | token | api | verify | build | deploy` CLI (plain HTTP where there is no CLI). Use when the user asks to 安装/升级/热替换/部署/回滚 10Router, 打测试包, 装到 NAS 或桌面, 查看 10Router 状态 / 哪个版本在跑 / 是不是新代码, to verify a 10Router deploy, to read or change a 10Router setting from an agent or script, or to troubleshoot an instance that looks stale, half-installed or unhealthy.
---

# 10Router ops: look → act → prove

Three habits carry everything below.

1. **Add `--json`.** Every command then prints one `{ schemaVersion, ok, … }` object of IDs and raw facts on stdout — never translated text, whatever the machine's language. Text on stderr is progress for humans.
2. **Trust the exit code.** `0` ok · `1` failed — a red check, a refused artifact, a rolled-back or mismatching deploy · `2` usage error (stderr names the fix).
3. **Read-only unless told.** Only `api` with a mutating method and `deploy` / `--rollback` with `--yes` change anything (one side effect apart from those: the credential bootstrap under [Credentials](#credentials)). Run those for the change the user asked for, not because a workflow step suggests it.

## Where you stand

| You have | Commands |
|---|---|
| the npm package or the desktop app (`10router` on PATH) | `status` `token` `api` `verify` `doctor` |
| a source checkout (it contains `scripts/test-build-version.mjs`) | the same, plus `build` `deploy` |
| neither — another machine, a container | the [HTTP endpoints](#without-the-cli-plain-http), or `npx @techysy/10router <command>` there |

In a source checkout run `node cli/cli.js <command …>` from the repo root. The package is `@techysy/10router` — bare `10router` on npm is an unrelated fork.

Every command targets `http://127.0.0.1:20128` (the npm/desktop port). Another instance: `--port <n>` or `--base-url http://<host>:<port>` (a NAS install usually serves 20127). In `deploy`, `--port` means the NAS port.

## Task → command

| To | Run |
|---|---|
| see whether it is up, healthy, and which build answers | `10router status --json` |
| assert it is the build you expect | `10router verify --expect-version <v> --expect-sha <sha> --marker <literal> --json` |
| read or change a dashboard setting | `10router api GET \| PATCH /api/settings …` |
| diagnose a broken or stale install | `10router doctor --port <n> --json` |
| make a test build from an exact commit | `10router build --target desktop \| nas --ref <rev> --version X.Y.Z-test.N --json` |
| put that build on the desktop or the NAS | `10router deploy --target desktop \| nas --build <dir>` — `--yes` on request |
| list NAS backups / undo a NAS deploy | `10router deploy --target nas --backups` / `--rollback server.bak-<ts>` |

## Look, then prove

```bash
10router status --json
10router verify --expect-version 1.9.0-test.4 --expect-sha 7e4a89eba --marker "text-success-ink" --json
```

`status` reports three version notions that drift independently after an upgrade that was never restarted or a hot replace: `launcher.version` (the package this very command ran from), `disk.version` (the marker the launcher stamps when it starts), `server.version` + `server.build` (whatever answers — `{ commit, dirty, builtAt, buildId }`). It judges reachability and health only; `verify` is the assert step. A source checkout run against an installed build *will* disagree with it on version — a fact, not a fault.

`verify` runs `health` and `version` always, `commit` when `--expect-sha` is given (a prefix of at least 7 hex chars), `page` unless `--no-page` (`/login` is 200 and `/dashboard` is 200 or 307 — the SSR routes are alive, without a password), and `marker` when `--marker` is given. Exit is `0` only when every requested check is `ok`:

```json
{
  "schemaVersion": 1,
  "ok": true,
  "baseUrl": "http://127.0.0.1:20128",
  "server": {
    "version": "1.9.0-test.4",
    "build": { "commit": "7e4a89eba1c2b3d4e5f60718293a4b5c6d7e8f90", "dirty": false, "builtAt": "2026-12-27T16:12:40.000Z", "buildId": "KZpWTtnyq3oOMl5ntXGTR" }
  },
  "checks": [
    { "id": "health", "status": "ok", "reason": "ok", "facts": { "status": 200 } },
    { "id": "version", "status": "ok", "reason": "ok", "facts": { "version": "1.9.0-test.4" } },
    { "id": "commit", "status": "ok", "reason": "ok", "facts": { "commit": "7e4a89eba1c2b3d4e5f60718293a4b5c6d7e8f90", "dirty": false, "buildId": "KZpWTtnyq3oOMl5ntXGTR" } },
    { "id": "page", "status": "ok", "reason": "ok", "facts": { "dashboardStatus": 307 } },
    { "id": "marker", "status": "ok", "reason": "ok", "facts": { "matched": ["/_next/static/chunks/app/(dashboard)/dashboard/experimental/page-1b2c3d4e5f6a7b8c.js"], "path": null } }
  ]
}
```

Literal samples of every command, and every `reason` a check can have: [references/json-contract.md](references/json-contract.md).

### Choosing a marker

A marker proves the *new code* is being served, which version and commit cannot (a stale build can carry a new version number). Pick a **string literal the commit added to product code** — a CSS class, an i18n value, an error message. Not a comment (stripped at build), not a function name (minified away), nothing from a test file (not shipped). `--path <substring>` narrows the scan to matching asset paths; `facts.matched` lists what it hit. A pure-logic change may have no literal at all — then version, commit and `buildId` are the proof.

### Credentials

The CLI reads its credential from `DATA_DIR` — by default this machine's own install — and on loopback targets sends it by itself. For the default install you never handle a token. Everything else is a matter of pointing at the right data dir:

- **Another instance on this machine** (a second port, a container, a test) has its own data dir and its own credential. Prefix **every** command with it — `status`, `token`, `api` and `verify` alike:

  ```bash
  D=<its data dir>
  DATA_DIR="$D" 10router api GET /api/settings --port <n> --json
  ```

  Without `DATA_DIR` the CLI silently reads the *default* install's credential, sends that to the other instance, and `status` reports the wrong `dataDir`. No `--token` and no shell variable are needed: on loopback the derived credential is sent for you.
- **A remote box** never gets this machine's credential. Derive *its* token from the two files its server keeps and pass `--token` (or set `TENROUTER_CLI_TOKEN`). Check what you got — an empty `--token` is silently ignored:

  ```bash
  tok=$(10router token --machine-id "$(ssh nas cat /vol4/@appdata/10router/machine-id)" \
                     --cli-secret  "$(ssh nas cat /vol4/@appdata/10router/auth/cli-secret)")
  [ -n "$tok" ] || { echo "no token: check the two paths on the box" >&2; exit 1; }
  10router verify --base-url http://<nas-ip>:20127 --token "$tok" --expect-sha 7e4a89eba --json
  ```

- **A data dir the server has only just created holds no credential yet.** `token` answers `source: null` and protected routes answer 401, while `status` stays green (the loopback-open routes `/api/health`, `/api/version` and `/api/build/marker` need none). The server writes `machine-id` / `auth/cli-secret` the first time it *compares* a token, so bootstrap it with one request that carries any token, then carry on without `--token`:

  ```bash
  D=<its data dir>
  DATA_DIR="$D" 10router api GET /api/settings --port <n> --token x --json   # 401, by design
  DATA_DIR="$D" 10router api GET /api/settings --port <n> --json             # 200 now
  ```

  That GET is the one read here with a side effect: the server creates its two credential files. Nothing else about the instance changes.
- `token` makes no request, so it takes no `--port` / `--base-url` (a usage error) — point it with `DATA_DIR`.
- Treat tokens as secrets: keep them in a shell variable; never echo one into the reply, a log or a commit. Prefer not handling one at all.

### Reading a 401

`api`'s JSON is the same for every cause, and its stderr hint is in the machine's language and calls them all "a non-loopback target". On loopback `verify` cannot help either: `/api/version` is open there, so it reports `ok` with no credential and with a wrong one. Ask the CLI which credential it would use:

```bash
DATA_DIR=<dir> 10router token --json      # "source": null → nothing to send · "local" → a credential was read from <dir>
```

| What you see | Meaning | Fix |
|---|---|---|
| `source: null` | the data dir the CLI read holds no credential — a fresh instance, or the wrong dir | fresh → bootstrap it above; `status.dataDir` names the dir the CLI actually read |
| `source: "local"` and `api` still answers 401 | that credential belongs to another instance — the CLI is reading the default install's data dir, not this one's | prefix the commands with the instance's `DATA_DIR`, or pass the right `--token` |
| non-loopback, no `--token` | nothing was sent: the local credential never leaves the machine | derive the remote token, pass `--token` |
| a `--token` you passed is rejected | stale, or another box's | re-derive from that box's two files |

On non-loopback targets `verify --json` names the last three machine-readably: the `version` check's `reason` is `refused` when nothing was sent and `bad-token` when a credential was rejected.

## Change one setting

```bash
key=autoUpdateCheck
10router api GET   /api/settings --json | jq ".body.$key"                   # read that one key
10router api PATCH /api/settings --body "{\"$key\":false}" --json
10router api GET   /api/settings --json | jq ".body.$key"                   # read back
```

`--body` takes inline JSON or `@file.json`, validated before anything is sent. Output is `{ schemaVersion, status, ok, body, error }`; exit `0` only for 2xx. Print the key you need, not the whole object — settings run to some eighty keys, and an install may keep URLs or certificates in them. Without `jq`: `| node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).body.$key))"`. There is no allow-list and no dry run: `GET` / `HEAD` are safe, and `POST` / `PUT` / `PATCH` / `DELETE` are for the change the user asked for. Always read back.

> Git Bash rewrites a leading `/api/…` into `C:/Program Files/Git/api/…` before Node sees it. `10router api` repairs it and prints `note: the shell rewrote the path…` on stderr. That note is not an error.

## Build from a commit, deploy, prove (source checkout)

```bash
sha=$(git rev-parse HEAD)
out=<repo>/build-out/10router-1.9.0-test.4            # --out; see below for the default
10router build  --target desktop --ref "$sha" --version 1.9.0-test.4 --out "$out" --json
10router deploy --target desktop --build "$out" --marker "text-success-ink"        # the plan only
10router deploy --target desktop --build "$out" --marker "text-success-ink" --yes  # when the user asked for the install
```

- `--target` is a flag. `10router deploy nas …` is a usage error.
- `--version` must be `X.Y.Z-test.N`; `--allow-release` does not exist on `build` or `deploy` (passing it is a usage error). One number is one payload: another commit under the same number into the same `--out` is refused — bump `N`. Desktop and NAS builds of one version may share an `--out`.
- Without `--out`, artifacts land in `$TENROUTER_TEST_PACKAGE_ROOT/10router-<version>/` when that variable is set, else `<repo>/build-out/10router-<version>/`.
- `build` only builds in an isolated tree (desktop: a detached worktree at `<repo>/../<repo-name>-build`; NAS: the WSL clone). Your working tree is never stamped and uncommitted work never leaks into the artifact. Expect several minutes per target, with progress on stderr — run it with a long timeout or in the background.
- `build --json` prints the manifest `deploy` trusts (`build-<target>.json`, beside the artifacts): `version`, `commit`, `buildId`, and `artifacts[]` with `sha256`.

The dry-run prints what will move (each artifact with its size and sha256), the target, the steps and how it rolls back — then stops without starting a single child process.

**Desktop `--mode`:**

| mode | what it swaps | use when |
|---|---|---|
| `replace` (default) | the whole `resources\app` + `app.asar`, from the build's `win-unpacked` | always valid — the safe choice |
| `hot` | only the app-side build (`.next-cli-build` + `public`) | the commit touches nothing but `src/**`; otherwise it installs half the change while every check still passes |
| `install` | runs `Setup.exe` silently | the installer itself is what must be tested |

**NAS** (fnOS app-center layout — `--base`, `--data-dir`, `--port` override it):

```bash
10router deploy --target nas --build "$out" --marker "<literal>"            # plan
10router deploy --target nas --build "$out" --marker "<literal>" --yes      # upload → atomic swap → restart → checks
10router deploy --target nas --backups --json                                # read-only list of server.bak-* (connects)
10router deploy --target nas --rollback server.bak-1735689600 --json         # plan; --yes only for a backup the user named
```

It needs an ssh alias (`--host`, default `nas`, or `NAS_SSH`) with key auth and passwordless `sudo`. The previous service is kept as `server.bak-<epoch>`; nothing is pruned unless you pass `--keep-backups N`.

**What `deploy` refuses, and why** — all of it before anything reaches the target, unless stated:

- an artifact's sha256 differs from the manifest → `refused`: the file changed after it was built;
- desktop `replace` / `hot`: the staged tree was rebuilt since the record (its `BUILD_ID` moved) → build again — what is on disk is no longer the build that was verified;
- NAS: the fpk gate fails → `gate.fails`, nothing is uploaded;
- after acting: a failed post-swap check makes the remote script roll back → `rolledBack: true`, with `healthy` saying whether the old service came back; exit `1`;
- after acting: what answers is not what was built → `checks[].ok` is `false`; exit `1`. Do not "fix" that by re-running with fewer checks.

## Only on the user's explicit word

- `deploy … --yes` on any target (it replaces a running install and restarts the service), and `--rollback … --yes`.
- Deleting backups by hand over ssh. `--keep-backups` is never a default; it is a request.
- `api` with `POST` / `PUT` / `PATCH` / `DELETE`.

When the plan is the deliverable, print the dry-run and stop.

## Without the CLI: plain HTTP

```
GET /api/health                                     → { ok, driver, activeRequests, … }
GET /api/version                                    → { currentVersion, installChannel, build: { commit, dirty, builtAt, buildId } }
GET /api/build/marker?needle=<literal>&path=<sub>   → { supported, found, scanned, matched: [ … ] }
```

Loopback needs no credential. Anywhere else send `x-10r-cli-token: <token>` (`x-9r-cli-token` is the legacy spelling); derive it with `npx @techysy/10router token --machine-id … --cli-secret …`. A `version` body without `build`, or a 404 from `marker`, means the server predates build identity: fall back to version plus marker, or version alone, and say so. Do not scrape `/dashboard` HTML — `/login` 200 and `/dashboard` 200 or 307 is the liveness signal `verify` uses.

## When it is red

Every failure carries a machine-readable reason; read it before acting.

- `unreachable` on every check → nothing listens there. `10router doctor --port <n> --json`.
- `status`: `launcher`, `disk` and `server` disagree → a stale or half-applied state; `doctor` says which. Do not restart anything to "fix" it unasked.
- `verify` `no-build-info` / `unsupported` → the server is older than build identity; assert what it can report.
- `verify` `not-found` → the literal is absent from the served bundle: a wrong marker, or the old build is still answering. `scanned` should be greater than 0.
- `deploy` exit `1` → look for the `refused` / `gate` / `rolledBack` / `checks` key in the JSON; each is a different next step. A thrown failure (exit `1`, `ok: false`, top-level `reason`) carries `reason` — a stable English ID — optional `step` / `facts`, and `error` (human text, machine's language). Branch on `reason`, never on `error`.
- `build` / `deploy` `--json` top-level `reason` values: `ref-unknown`, `version-reused`, `worktree-unsafe`, `head-mismatch`, `tree-dirty`, `git-failed`, `windows-only`, `no-npm`, `no-engine`, `toolchain-missing`, `artifacts-incomplete`, `gate-failed`, `step-<id>-failed` (with `step`), `need-package`, `no-worktree`, `staged-tree-bad`, `not-nas-build`, `sums-bad`, `ssh-refused`, `md5-mismatch`, `failed`.
- On Git Bash a leading-slash path (`--base`, `--data-dir`, `--clone`, `verify --path`) is rewritten by the shell before Node sees it. The CLI repairs what it can (stderr names the original) and refuses the rest with a fix (`MSYS_NO_PATHCONV=1`, or a doubled leading `//`).
- `deploy --cleanup` removes the build worktree only when it is a linked, non-main worktree of the checkout; otherwise the JSON carries `cleanupRefused: { worktree, reason }` and nothing is deleted.

Design rationale — why dry-run is the default, why `replace` — is in `docs/zh-CN/spec-10router-build-deploy.md` in the repository.
