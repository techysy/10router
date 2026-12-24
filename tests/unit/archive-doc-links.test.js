// 引入测试框架 API。
import { describe, expect, it } from "vitest";
// 引入文件系统接口：建临时目录、写文件、删目录。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
// 引入路径拼接接口。
import { dirname, join } from "node:path";
// 引入系统临时目录。
import { tmpdir } from "node:os";
// 引入被测脚本的三个纯函数。
import { analyzePlan, collectLinks, verifyResult } from "../../scripts/archive-doc-links.mjs";

// 待归档文件的源目录（相对 fixture 根）。
const SRC = "docs/zh-CN";
// 待归档文件的目标目录（相对 fixture 根）。
const DST = "docs/zh-CN/archive";
// 当前测试用的临时目录，afterEach 物理删除。
let fixtureRoot = "";

// 写一个文件，自动建父目录。
function writeFile(relPath, content) {
  // 拼出绝对路径。
  const abs = join(fixtureRoot, relPath);
  // 确保父目录存在。
  mkdirSync(dirname(abs), { recursive: true });
  // 写入内容。
  writeFileSync(abs, content, "utf8");
}

// 删掉文件。
function removeFile(relPath) {
  // 物理删除，force 忽略不存在。
  rmSync(join(fixtureRoot, relPath), { force: true });
}

// 建一套标准 fixture：
// - a.md 是待归档文件，内部出链指向未归档的 b.md（深度变化后需补 ../）
// - b.md 留在原地
// - index.md 留在原地，用相对链接指向 a.md（深度变化后需改写）
// - README.md 用仓库相对路径串引用 a.md（A 类）
function setupFixture() {
  // 建临时目录。
  fixtureRoot = mkdtempSync(join(tmpdir(), "10router-archive-"));
  // 待归档文件：出链指向 b.md。
  writeFile(join(SRC, "a.md"), "# A\n\n[b](b.md)\n");
  // 不归档的同级文件。
  writeFile(join(SRC, "b.md"), "# B\n");
  // 留在原地的索引：相对链接指向 a.md。
  writeFile(join(SRC, "index.md"), "# Index\n\n[a](a.md)\n");
  // 路径字符串引用。
  writeFile("docs/README.md", "# Docs\n\n见 docs/zh-CN/a.md\n");
}

// 每个用例前建 fixture。
beforeEach(() => {
  // 建目录与文件。
  setupFixture();
});

// 每个用例后物理删除临时目录，不进回收站。
afterEach(() => {
  // 强制递归删除。
  rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("archive-doc-links", () => {
  it("collectLinks 提取行内、引用式与 href 三种写法", () => {
    // 混合三种写法的文本。
    const text = [
      "[行内](docs/a.md)",
      "",
      "[引用]: docs/b.md",
      "",
      '<a href="docs/c.md">C</a>',
    ].join("\n");
    // 收集全部链接。
    const links = collectLinks(text);
    // 三种写法各命中一次。
    expect(links).toHaveLength(3);
    // 目标值按收集顺序排列。
    expect(links.map((link) => link.target)).toEqual(["docs/a.md", "docs/b.md", "docs/c.md"]);
  });

  it("collectLinks 不把纯锚点与外部地址当作待校验目标", () => {
    // 锚点、外链、mailto 混排。
    const text = "[锚](#section)\n\n[外链](https://example.com/a.md)\n\n[邮件](mailto:a@b.c)\n";
    // 收集全部链接。
    const links = collectLinks(text);
    // 三条都被提取（分类发生在解析阶段，不在提取阶段）。
    expect(links).toHaveLength(3);
    // 目标值原样保留。
    expect(links[0].target).toBe("#section");
  });

  it("analyzePlan 识别 A 类路径字符串引用", () => {
    // 建立引用图谱。
    const plan = analyzePlan({ root: fixtureRoot, src: SRC, dst: DST, names: ["a.md"] });
    // README 里有一处路径串引用。
    expect(plan.exactRefs).toHaveLength(1);
    // 命中文件是 docs/README.md。
    expect(plan.exactRefs[0].file).toBe("docs/README.md");
    // 旧写法与建议写法。
    expect(plan.exactRefs[0].old).toBe("docs/zh-CN/a.md");
    expect(plan.exactRefs[0].suggest).toBe("docs/zh-CN/archive/a.md");
  });

  it("analyzePlan 识别 B 类指向链接并给出改写建议", () => {
    // 建立引用图谱。
    const plan = analyzePlan({ root: fixtureRoot, src: SRC, dst: DST, names: ["a.md"] });
    // index.md 里有一处指向 a.md 的链接。
    expect(plan.inboundLinks).toHaveLength(1);
    // 命中文件与行号。
    expect(plan.inboundLinks[0].file).toBe("docs/zh-CN/index.md");
    expect(plan.inboundLinks[0].line).toBe(3);
    // 建议改写为归档目录下的相对路径。
    expect(plan.inboundLinks[0].suggest).toBe("archive/a.md");
  });

  it("analyzePlan 识别 C 类出链并建议补 ../", () => {
    // 建立引用图谱。
    const plan = analyzePlan({ root: fixtureRoot, src: SRC, dst: DST, names: ["a.md"] });
    // a.md 内部有一处出链。
    expect(plan.outboundLinks).toHaveLength(1);
    // 命中文件是待归档文件自身。
    expect(plan.outboundLinks[0].file).toBe("docs/zh-CN/a.md");
    // 建议补一层 ../ 回到原目录。
    expect(plan.outboundLinks[0].suggest).toBe("../b.md");
  });

  it("analyzePlan 对同批归档的相互链接不报断链", () => {
    // 让 a.md 与 index.md 一起归档：两者互链，深度同步变化。
    writeFile(join(SRC, "index.md"), "# Index\n\n[a](a.md)\n");
    // 建立引用图谱，两个文件同批归档。
    const plan = analyzePlan({ root: fixtureRoot, src: SRC, dst: DST, names: ["a.md", "index.md"] });
    // index.md 的链接在归档后仍解析到 index 目录下的 a.md，不算断链。
    expect(plan.inboundLinks).toHaveLength(0);
    // a.md 的出链同理（b.md 未归档，需要补 ../，仍然报出）。
    expect(plan.outboundLinks).toHaveLength(1);
  });

  it("verifyResult 在文件未归档时报未就位", () => {
    // 校验归档结果。
    const result = verifyResult({ root: fixtureRoot, src: SRC, dst: DST, names: ["a.md"] });
    // 整体不通过。
    expect(result.ok).toBe(false);
    // 未就位命中一项。
    expect(result.missing).toHaveLength(1);
    expect(result.missing[0].file).toBe("docs/zh-CN/archive/a.md");
  });

  it("verifyResult 在旧路径残留时报残留", () => {
    // 模拟已归档但 README 未同步路径串。
    writeFile(join(DST, "a.md"), "# A\n");
    // 校验归档结果。
    const result = verifyResult({ root: fixtureRoot, src: SRC, dst: DST, names: ["a.md"] });
    // 整体不通过。
    expect(result.ok).toBe(false);
    // README 的旧路径串被命中。
    expect(result.stale).toHaveLength(1);
    expect(result.stale[0].file).toBe("docs/README.md");
    expect(result.stale[0].suggest).toBe("docs/zh-CN/archive/a.md");
  });

  it("verifyResult 在指向链接未改写时报断链", () => {
    // 模拟已归档但 index.md 的相对链接未改。
    writeFile(join(DST, "a.md"), "# A\n");
    // 校验归档结果。
    const result = verifyResult({ root: fixtureRoot, src: SRC, dst: DST, names: ["a.md"] });
    // 整体不通过。
    expect(result.ok).toBe(false);
    // index.md 的链接仍指向原位置，判为断链。
    expect(result.brokenInbound).toHaveLength(1);
    expect(result.brokenInbound[0].file).toBe("docs/zh-CN/index.md");
    // 应指向归档后的路径。
    expect(result.brokenInbound[0].should).toBe("docs/zh-CN/archive/a.md");
  });

  it("verifyResult 在归档文件出链未补 ../ 时报内链断裂", () => {
    // 模拟已归档且出链未改。
    writeFile(join(DST, "a.md"), "# A\n\n[b](b.md)\n");
    // 校验归档结果。
    const result = verifyResult({ root: fixtureRoot, src: SRC, dst: DST, names: ["a.md"] });
    // 整体不通过。
    expect(result.ok).toBe(false);
    // 归档文件内部链接断裂。
    expect(result.brokenOutbound).toHaveLength(1);
    expect(result.brokenOutbound[0].file).toBe("docs/zh-CN/archive/a.md");
    // 应指向回原目录下的 b.md。
    expect(result.brokenOutbound[0].should).toBe("docs/zh-CN/b.md");
  });

  it("verifyResult 把归档目录内的历史引用记为 historical 而非残留", () => {
    // 模拟已归档：文件就位，原位置删除。
    writeFile(join(DST, "a.md"), "# A\n\n历史提交里提到 docs/zh-CN/a.md\n");
    removeFile(join(SRC, "a.md"));
    // index.md 的链接改成归档目录下的相对路径。
    writeFile(join(SRC, "index.md"), "# Index\n\n[a](archive/a.md)\n");
    // 归档目录外的 README 路径串同步为新路径，避免混入 stale。
    writeFile("docs/README.md", "# Docs\n\n见 docs/zh-CN/archive/a.md\n");
    // 校验归档结果。
    const result = verifyResult({ root: fixtureRoot, src: SRC, dst: DST, names: ["a.md"] });
    // 归档区内不算断链，整体通过。
    expect(result.stale).toHaveLength(0);
    expect(result.historical).toHaveLength(1);
    expect(result.historical[0].file).toBe("docs/zh-CN/archive/a.md");
    expect(result.ok).toBe(true);
  });

  it("verifyResult 在全部改写完成后通过", () => {
    // 模拟完整归档：文件就位。
    writeFile(join(DST, "a.md"), "# A\n\n[b](../b.md)\n");
    // 原位置删除。
    removeFile(join(SRC, "a.md"));
    // index.md 的链接改成归档目录下的相对路径。
    writeFile(join(SRC, "index.md"), "# Index\n\n[a](archive/a.md)\n");
    // README 的路径串同步为新路径。
    writeFile("docs/README.md", "# Docs\n\n见 docs/zh-CN/archive/a.md\n");
    // 校验归档结果。
    const result = verifyResult({ root: fixtureRoot, src: SRC, dst: DST, names: ["a.md"] });
    // 全部四类问题为空。
    expect(result.missing).toHaveLength(0);
    expect(result.stale).toHaveLength(0);
    expect(result.brokenInbound).toHaveLength(0);
    expect(result.brokenOutbound).toHaveLength(0);
    // 总闸门通过。
    expect(result.ok).toBe(true);
  });
});
