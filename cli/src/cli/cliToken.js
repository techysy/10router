"use strict";

/**
 * The CLI token — the credential local tooling presents to the dashboard guard
 * for `/api/*`: the npm launcher, and `10router status | api | verify`. Same
 * formula as the server's machineId.getConsistentMachineId('9r-cli-auth'), so a
 * token can also be derived for ANOTHER machine (the NAS) from the two files its
 * server keeps — `10router token --machine-id … --cli-secret …`.
 *
 * Kept apart from api/client.js on purpose. That module loads http/https and the
 * native node-machine-id binding; the ops commands must stay loadable when those
 * are broken — that is exactly when an agent reaches for them.
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const os = require("os");

const APP_NAME = "10router";
// The server renamed x-9r-cli-token → x-10r-cli-token and still accepts both;
// send both so this launcher also works against a server older than the rename.
const CLI_TOKEN_HEADERS = ["x-10r-cli-token", "x-9r-cli-token"];
const CLI_TOKEN_SALT = "9r-cli-auth";

function getDataDir() {
  if (process.env.DATA_DIR) return process.env.DATA_DIR;
  if (process.platform === "win32") {
    return path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), APP_NAME);
  }
  return path.join(os.homedir(), `.${APP_NAME}`);
}

/** Where the server keeps the two inputs. `dataDir` is injectable for tests. */
function cliTokenFiles(dataDir = getDataDir()) {
  return {
    machineIdFile: path.join(dataDir, "machine-id"),
    cliSecretFile: path.join(dataDir, "auth", "cli-secret"),
  };
}

/** Pure. Empty when either input is missing — never a token from half a secret. */
function deriveCliToken(rawMachineId, cliSecret) {
  if (!rawMachineId || !cliSecret) return "";
  return crypto.createHash("sha256").update(rawMachineId + CLI_TOKEN_SALT + cliSecret).digest("hex").substring(0, 16);
}

/**
 * Read-only: null when this machine has never started the server. Unlike
 * getCliToken() in api/client.js this never falls back to the machine id
 * library and never creates a secret just to answer a question.
 */
function readLocalCliToken(dataDir = getDataDir()) {
  const { machineIdFile, cliSecretFile } = cliTokenFiles(dataDir);
  try {
    const raw = fs.readFileSync(machineIdFile, "utf8").trim();
    const secret = fs.readFileSync(cliSecretFile, "utf8").trim();
    return deriveCliToken(raw, secret) || null;
  } catch {
    return null;
  }
}

/** Headers for an explicitly supplied token (remote box, or derived above). */
function cliTokenHeadersFor(token) {
  return token ? Object.fromEntries(CLI_TOKEN_HEADERS.map((h) => [h, token])) : {};
}

module.exports = {
  APP_NAME,
  CLI_TOKEN_HEADERS,
  CLI_TOKEN_SALT,
  cliTokenFiles,
  cliTokenHeadersFor,
  deriveCliToken,
  getDataDir,
  readLocalCliToken,
};
