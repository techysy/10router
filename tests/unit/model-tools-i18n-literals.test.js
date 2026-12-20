// 模型工具文案归位校验：三语同键集、组件静态 key 可命中、迁移词条不在 optimizer。
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const MODEL_TOOLS_DIR = path.join(ROOT, "public/i18n/model-tools");
const OPTIMIZER_DIR = path.join(ROOT, "public/i18n/optimizer");
const LITERALS_DIR = path.join(ROOT, "public/i18n/literals");
const CLIENT = path.join(ROOT, "src/app/(dashboard)/dashboard/model-tools/ModelToolsClient.js");

// 读取词典。
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

// 迁移清单中的 move / delete 词条：新词典必须有，旧词典必须没有。
const MOVED_KEYS = [
  "Model Tools",
  "Shield Provider",
  "Reachability Probe",
  "Adapter Default Models",
  "Generate Combos by Score",
  "Capability probe",
  "Combo generation",
  "Assessment reference",
  "Score",
  "Structured",
  "Verified probe",
];

describe("model-tools i18n", () => {
  it("zh-TW / ja 与 zh-CN 键集完全一致", () => {
    const source = readJson(path.join(MODEL_TOOLS_DIR, "zh-CN.json"));
    for (const locale of ["zh-TW", "ja"]) {
      const target = readJson(path.join(MODEL_TOOLS_DIR, `${locale}.json`));
      const missing = Object.keys(source).filter((key) => !(key in target));
      const extra = Object.keys(target).filter((key) => !(key in source));
      expect(missing, `${locale} 缺少 ${missing.length} 个 key`).toEqual([]);
      expect(extra, `${locale} 多出 ${extra.length} 个 key`).toEqual([]);
    }
  });

  it("所有 locale 都有 Sort 与探针状态译文，不再回落英文原文", () => {
    const files = fs.readdirSync(MODEL_TOOLS_DIR).filter((file) => file.endsWith(".json"));
    // 除英文源语言外，每个 locale 都必须有这些 key 的本地化值。
    expect(files.length).toBeGreaterThan(30);
    const required = ["Sort", "Probe status: {status}; reason: {reason}"];
    const missing = [];
    const untranslated = [];
    for (const file of files) {
      const dictionary = readJson(path.join(MODEL_TOOLS_DIR, file));
      for (const key of required) {
        const value = dictionary[key];
        if (typeof value !== "string" || !value.trim()) missing.push(`${file}:${key}`);
        else if (value.trim() === key) untranslated.push(`${file}:${key}`);
        // 模板占位符必须原样保留，避免翻译后丢失参数。
        else if (key.includes("{") && !(value.includes("{status}") && value.includes("{reason}"))) untranslated.push(`${file}:${key}:placeholder`);
      }
    }
    expect(missing).toEqual([]);
    expect(untranslated).toEqual([]);
  });

  it("迁移词条已从 optimizer 删除并写入 model-tools", () => {
    for (const locale of ["zh-CN", "zh-TW", "ja"]) {
      const optimizer = readJson(path.join(OPTIMIZER_DIR, `${locale}.json`));
      const modelTools = readJson(path.join(MODEL_TOOLS_DIR, `${locale}.json`));
      for (const key of MOVED_KEYS) {
        expect(key in optimizer, `${locale} optimizer 仍包含 ${key}`).toBe(false);
        expect(key in modelTools, `${locale} model-tools 缺少 ${key}`).toBe(true);
      }
    }
  });

  it("组件静态 translate key 在 model-tools 或公共词典中可命中", () => {
    const source = fs.readFileSync(CLIENT, "utf8");
    const keys = new Set();
    const pattern = /translate(?:Template)?\(\s*"((?:[^"\\]|\\.)*)"/g;
    let match;
    while ((match = pattern.exec(source))) keys.add(JSON.parse(`"${match[1]}"`));
    const dictionary = readJson(path.join(MODEL_TOOLS_DIR, "zh-CN.json"));
    const literals = readJson(path.join(LITERALS_DIR, "zh-CN.json"));
    const missing = [...keys].filter((key) => !(key in dictionary) && !(key in literals));
    expect(missing).toEqual([]);
  });
});
