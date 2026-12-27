/**
 * zcode-plugin/skills/10router-ops — the skill that tells agents how to drive
 * `10router status | token | api | verify | build | deploy`. A skill is only as
 * good as the commands it types, and this repository has already shipped one wrong
 * hint (`10router deploy nas …` in fpk-local.sh — a usage error everyone then typed),
 * so this suite pins the skill to the CLI rather than to prose:
 *   - frontmatter: name matches the directory, description present and within the limit;
 *   - every `10router <word>` in the skill is a command cli.js dispatches today;
 *   - every `--flag` typed next to a command is one that command's parser or help
 *     text knows, or one of the flags every command shares;
 *   - build / deploy always take `--target` (the positional form is a usage error);
 *   - every ```json block parses, carries the schemaVersion its command emits, and
 *     only uses check ids / modes / steps the CLI really produces.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = path.join(ROOT, "cli", "src", "cli");
const SKILL_NAME = "10router-ops";
const SKILL_DIR = path.join(ROOT, "zcode-plugin", "skills", SKILL_NAME);

const ops = require(path.join(CLI, "ops", "index.js")).COMMANDS;
const dev = require(path.join(CLI, "dev", "index.js")).COMMANDS;
const devShared = require(path.join(CLI, "dev", "shared.js"));
const devManifest = require(path.join(CLI, "dev", "manifest.js"));
const en = JSON.parse(readFileSync(path.join(CLI, "i18n", "locales", "en", "core.json"), "utf8"));

const KNOWN_COMMANDS = [...Object.keys(ops), ...Object.keys(dev), "doctor"];
const SCHEMA_VERSION = {
  status: ops.status.SCHEMA_VERSION,
  token: ops.token.SCHEMA_VERSION,
  api: ops.api.SCHEMA_VERSION,
  verify: ops.verify.SCHEMA_VERSION,
  build: devManifest.SCHEMA_VERSION,
  deploy: devManifest.SCHEMA_VERSION,
};

/** The files that implement each command's argument parsing. */
const PARSER_SOURCES = {
  status: ["ops/status.js", "ops/shared.js"],
  token: ["ops/token.js", "ops/shared.js"],
  api: ["ops/api.js", "ops/shared.js"],
  verify: ["ops/verify.js", "ops/shared.js"],
  build: ["dev/build.js", "dev/shared.js"],
  deploy: ["dev/deploy.js", "dev/shared.js"],
};

const read = (rel) => readFileSync(path.join(CLI, ...rel.split("/")), "utf8");
/** Long options a parser compares `arg` against — not every `"--x"` literal in the file (git's `--force` lives there too). */
const parserFlags = (source) => [...source.matchAll(/\barg\s*===\s*"(--[a-z][a-z0-9-]*)"/g)].map((m) => m[1]);
const flagsIn = (text) => new Set([...text.matchAll(/(--[a-z][a-z0-9-]*)/g)].map((m) => m[1]));

/** Every long option a command accepts: what its parser compares, its help text, the shared flags. */
function acceptedFlags(command) {
  const sources = PARSER_SOURCES[command] || [];
  const set = new Set(["--json", "--help", "--base-url", "--port", "--token"]);
  for (const rel of [...sources, "ops/shared.js"]) for (const f of parserFlags(read(rel))) set.add(f);
  const help = en[`ops.${command}.help`] || en[`dev.${command}.help`] || en["doctor.help"] || "";
  for (const f of flagsIn(help)) set.add(f);
  return set;
}

function markdownFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const file = path.join(dir, name);
    if (statSync(file).isDirectory()) out.push(...markdownFiles(file));
    else if (name.endsWith(".md")) out.push(file);
  }
  return out;
}

const files = markdownFiles(SKILL_DIR);
const texts = new Map(files.map((f) => [f, readFileSync(f, "utf8")]));
const skill = texts.get(path.join(SKILL_DIR, "SKILL.md")) || "";

/**
 * What an agent would type: each logical line of a fenced block (backslash
 * continuations joined, shell comments dropped) and each inline code span —
 * with the line it sits on, for exemptions stated in the surrounding prose.
 */
function codeUnits(text) {
  const units = [];
  let fence = false;
  let pending = null;
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.replace(/\s+$/, "");
    if (/^\s*```/.test(line)) {
      fence = !fence;
      pending = null;
      continue;
    }
    if (fence) {
      if (pending !== null) line = pending + " " + line;
      if (line.endsWith("\\")) {
        pending = line.slice(0, -1);
        continue;
      }
      pending = null;
      const comment = line.indexOf(" #");
      units.push({ code: comment === -1 ? line : line.slice(0, comment), line });
      continue;
    }
    for (const m of line.matchAll(/`([^`\n]+)`/g)) units.push({ code: m[1], line });
  }
  return units;
}

const COMMAND_MENTION = /10router\s+([a-z][a-z-]*)/g;

function jsonBlocks(text) {
  return [...text.matchAll(/```json\r?\n([\s\S]*?)```/g)].map((m) => ({ body: m[1], index: m.index }));
}

/** The command a JSON sample documents: the last backticked heading or typed command above it. */
function governingCommand(text, index) {
  const before = text.slice(0, index);
  const mentions = [...before.matchAll(/(?:^#+\s+`([a-z]+)`|10router\s+([a-z]+))/gm)];
  const last = mentions.at(-1);
  return last ? last[1] || last[2] : null;
}

describe("zcode-plugin/skills/10router-ops — frontmatter", () => {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skill);

  it("starts with a frontmatter block", () => {
    expect(match).not.toBeNull();
  });

  it("name equals the directory name", () => {
    expect(/^name:\s*(.+)$/m.exec(match[1])[1].trim()).toBe(SKILL_NAME);
  });

  it("description says when to trigger, in one line within the limit", () => {
    const description = /^description:\s*(.+)$/m.exec(match[1])[1].trim();
    expect(description.length).toBeGreaterThan(80);
    expect(description.length).toBeLessThanOrEqual(1024);
    // It is a plain YAML scalar: either sequence would make the frontmatter stop parsing.
    expect(description).not.toContain(": ");
    expect(description).not.toContain(" #");
    for (const command of KNOWN_COMMANDS.filter((c) => c !== "doctor")) expect(description).toContain(command);
  });
});

describe("zcode-plugin/skills/10router-ops — commands it types", () => {
  for (const [file, text] of texts) {
    const rel = path.relative(SKILL_DIR, file).split(path.sep).join("/");
    const units = codeUnits(text);

    it(`${rel}: every "10router <word>" it types is a command cli.js dispatches`, () => {
      const typed = units.flatMap((u) => [...u.code.matchAll(COMMAND_MENTION)].map((m) => m[1]));
      expect(typed.length).toBeGreaterThan(0);
      expect(typed.filter((c) => !KNOWN_COMMANDS.includes(c))).toEqual([]);
    });

    it(`${rel}: every flag typed next to a command is one that command accepts`, () => {
      const unknown = [];
      for (const { code } of units) {
        const commands = [...code.matchAll(COMMAND_MENTION)].map((m) => m[1]).filter((c) => KNOWN_COMMANDS.includes(c));
        if (!commands.length) continue;
        const accepted = new Set(commands.flatMap((c) => [...acceptedFlags(c)]));
        for (const m of code.matchAll(/(--[a-z][a-z0-9-]*)/g)) {
          if (!accepted.has(m[1])) unknown.push(`${m[1]} after ${commands.join("/")}: ${code.trim()}`);
        }
      }
      expect(unknown).toEqual([]);
    });

    it(`${rel}: build and deploy always take --target`, () => {
      const positional = units
        .filter(({ code, line }) => /10router\s+(?:build|deploy)\b/.test(code) && !/--target\b/.test(code) && !/usage error/.test(line))
        .map(({ code }) => code.trim());
      expect(positional).toEqual([]);
      // A positional target is only ever quoted as the wrong form, on a line that says so.
      const unexplained = text
        .split(/\r?\n/)
        .filter((line) => /10router\s+(?:build|deploy)\s+(?:nas|desktop)\b/.test(line) && !/usage error/.test(line));
      expect(unexplained).toEqual([]);
    });
  }

  it("SKILL.md sends the agent to the CLI with --json and names the exit-code contract", () => {
    expect(skill).toContain("`--json`");
    for (const code of ["`0`", "`1`", "`2`"]) expect(skill).toContain(code);
  });
});

describe("zcode-plugin/skills/10router-ops — JSON samples", () => {
  const DEPLOY_MODES = ["replace", "hot", "install", "hot-replace", "backups", "rollback"];
  const DEPLOY_STEPS = new Set(
    [{ target: "desktop" }, { target: "nas" }, { target: "nas", backups: true }, { target: "nas", rollback: "server.bak-1" }]
      .flatMap((opts) => dev.deploy.stepsFor(opts))
  );

  for (const [file, text] of texts) {
    const rel = path.relative(SKILL_DIR, file).split(path.sep).join("/");
    const blocks = jsonBlocks(text);

    it(`${rel}: has JSON samples`, () => {
      expect(blocks.length).toBeGreaterThan(0);
    });

    for (const [i, block] of blocks.entries()) {
      const command = governingCommand(text, block.index);
      let sample = null;
      try {
        sample = JSON.parse(block.body);
      } catch {
        sample = null; // asserted below
      }

      it(`${rel} sample ${i + 1} (${command}): parses, and carries that command's schemaVersion`, () => {
        expect(sample, block.body).not.toBeNull();
        expect(KNOWN_COMMANDS).toContain(command);
        expect(sample.schemaVersion).toBe(SCHEMA_VERSION[command]);
        // `token` prints the credential, `build` the manifest — neither has a verdict field.
        if (["status", "api", "verify", "deploy"].includes(command)) expect(typeof sample.ok).toBe("boolean");
      });

      if (sample && typeof sample.error === "string") {
        it(`${rel} sample ${i + 1}: the failure shape is a string message`, () => {
          expect(typeof sample.error).toBe("string");
          expect(sample.error.length).toBeGreaterThan(0);
        });
      }

      if (sample && command === "verify") {
        it(`${rel} sample ${i + 1}: only real check ids and statuses`, () => {
          expect(sample.checks.length).toBeGreaterThan(0);
          for (const c of sample.checks) {
            expect(ops.verify.ORDER).toContain(c.id);
            expect(["ok", "red"]).toContain(c.status);
          }
          expect(sample.ok).toBe(sample.checks.every((c) => c.status === "ok"));
        });
      }

      if (sample && command === "deploy" && sample.mode !== undefined) {
        it(`${rel} sample ${i + 1}: a real mode, real steps`, () => {
          expect(DEPLOY_MODES).toContain(sample.mode);
          for (const step of sample.steps || []) expect(DEPLOY_STEPS).toContain(step);
        });
      }

      if (sample && command === "build") {
        it(`${rel} sample ${i + 1}: a real target, and for a successful build a full commit`, () => {
          expect(devShared.TARGETS).toContain(sample.target);
          if (sample.commit !== undefined) {
            expect(sample.commit).toMatch(/^[0-9a-f]{40}$/);
            for (const a of sample.artifacts) expect(a.sha256).toMatch(/^[0-9a-f]{64}$/);
          }
        });
      }
    }
  }
});

describe("zcode-plugin/skills/10router-ops — links", () => {
  it("relative links in SKILL.md resolve to files in the skill", () => {
    const targets = [...skill.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1].split("#")[0]).filter((p) => p && !/^[a-z]+:/i.test(p));
    expect(targets.length).toBeGreaterThan(0);
    for (const target of targets) expect(existsSync(path.resolve(SKILL_DIR, target)), target).toBe(true);
  });
});
