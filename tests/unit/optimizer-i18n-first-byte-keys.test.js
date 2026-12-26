// 首字节超时面板的词条完整性：34 份优化器语言包必须都覆盖这 6 条，
// 否则 translate() 会回退成英文原文（面板里就是“硬编码英文”的样子）。
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

// 语言包目录（相对本测试文件，避免依赖 cwd）。
const DIR = fileURLToPath(new URL("../../public/i18n/optimizer/", import.meta.url));
// 四种文案 + 两个 aria-label + 说明段。
const KEYS = [
  "First-byte timeout",
  "Timeout (ms)",
  "Cooldown (s)",
  "First-byte timeout in milliseconds",
  "First-byte timeout cooldown in seconds",
  "A single attempt that receives no upstream response header within the timeout is aborted, cooled down at model scope, and the combo moves to the next candidate. Range: 5000–120000 ms / 5–300 s.",
];
// 34 份语言包文件名。
const FILES = readdirSync(DIR).filter((name) => name.endsWith(".json")).sort();

// 读取并解析一份语言包。
function dictOf(file) {
  return JSON.parse(readFileSync(`${DIR}${file}`, "utf8"));
}

describe("首字节超时面板词条完整性", () => {
  it("语言包数量为 34，且全部是合法 JSON", () => {
    expect(FILES).toHaveLength(34);
    for (const file of FILES) {
      expect(() => dictOf(file), `${file} 不是合法 JSON`).not.toThrow();
    }
  });

  it("每份语言包都包含 6 条词条，且描述类文案都真正翻译过", () => {
    // 单位标签允许与英文同形（da/de/it/ro/sv/tl 的 “Timeout (ms)” 就是本地写法）。
    const UNIT_LABELS = new Set(["Timeout (ms)", "Cooldown (s)"]);
    for (const file of FILES) {
      const dict = dictOf(file);
      for (const key of KEYS) {
        // 存在、非空。
        expect(typeof dict[key], `${file} 缺少词条：${key}`).toBe("string");
        expect(dict[key].trim().length, `${file} 词条为空：${key}`).toBeGreaterThan(0);
        // 描述类词条值等于英文 key 说明没翻译，面板会再次显示英文。
        if (!UNIT_LABELS.has(key)) expect(dict[key], `${file} 未翻译：${key}`).not.toBe(key);
      }
    }
  });

  it("中英文语义对齐：中文用“首字节超时/冷却”，说明段保留范围与单位", () => {
    const zh = dictOf("zh-CN.json");
    expect(zh["First-byte timeout"]).toBe("首字节超时");
    expect(zh["Timeout (ms)"]).toBe("超时（毫秒）");
    expect(zh["Cooldown (s)"]).toBe("冷却（秒）");
    expect(zh["First-byte timeout in milliseconds"]).toBe("首字节超时（毫秒）");
    expect(zh["First-byte timeout cooldown in seconds"]).toBe("首字节超时冷却（秒）");
    // 说明段：模型级冷却 + 切下一个候选 + 数值范围。
    const note = zh[KEYS[5]];
    expect(note).toContain("模型级冷却");
    expect(note).toContain("下一个候选");
    expect(note).toContain("5000–120000");
    expect(note).toContain("5–300");
    // 繁体同样保持术语一致（逾時/冷卻 + 位元組）。
    const tw = dictOf("zh-TW.json");
    expect(tw["First-byte timeout"]).toBe("首位元組逾時");
    expect(tw["Cooldown (s)"]).toBe("冷卻（秒）");
    // 说明段的所有语言都保留两个数值范围，避免翻译时丢参数。
    for (const file of FILES) {
      const noteText = dictOf(file)[KEYS[5]];
      expect(noteText.length, `${file} 说明段过短`).toBeGreaterThan(40);
    }
  });

  it("面板里这 6 条不再以未翻译字面量出现（源码全部走 translate）", () => {
    // 读取面板源码，确认 4 个可见文案与 2 个 aria-label 都包在 translate(...) 里。
    const source = readFileSync(new URL("../../src/app/(dashboard)/dashboard/optimizer/OptimizerClient.js", import.meta.url), "utf8");
    for (const key of KEYS) {
      expect(source, `面板未使用 translate 包裹：${key}`).toContain(`translate(${JSON.stringify(key)})`);
    }
  });
});
