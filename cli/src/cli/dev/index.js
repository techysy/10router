"use strict";

/**
 * `10router <build | deploy>` — the commands that make a build from an explicit
 * ref and put it on a machine, in one place so cli.js needs a single hook.
 *
 * Unlike ops/ these change things: builds happen only in an isolated tree, and
 * everything that touches an install or a host is a dry-run unless `--yes`. Same
 * reporting contract as ops/ and doctor — `--json` is a versioned envelope of IDs
 * and raw facts, exit 0 ok · 1 failed · 2 usage error. They require a source
 * checkout and say so when there is none.
 */

const COMMANDS = {
  build: require("./build"),
  deploy: require("./deploy"),
};

function isDevCommand(name) {
  return Object.prototype.hasOwnProperty.call(COMMANDS, name);
}

async function dispatch(name, argv = [], deps = {}) {
  return COMMANDS[name].run(argv, deps);
}

module.exports = { COMMANDS, isDevCommand, dispatch };
