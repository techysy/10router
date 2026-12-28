"use strict";

/**
 * `10router <status | token | api | verify>` — the agent-facing operations
 * surface, in one place so cli.js only needs a single dispatch hook.
 *
 * All four follow doctor's rules: read-only towards the install, `--json` is a
 * versioned contract of IDs / reason codes / raw facts, exit 0 ok · 1 failed ·
 * 2 usage error. They only ever talk to a server over HTTP; nothing here starts,
 * stops, heals or stamps anything.
 */

const COMMANDS = {
  status: require("./status"),
  token: require("./token"),
  api: require("./api"),
  verify: require("./verify"),
};

function isOpsCommand(name) {
  return Object.prototype.hasOwnProperty.call(COMMANDS, name);
}

async function dispatch(name, argv = [], deps = {}) {
  return COMMANDS[name].run(argv, deps);
}

module.exports = { COMMANDS, isOpsCommand, dispatch };
