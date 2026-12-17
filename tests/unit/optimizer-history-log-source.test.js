// 历史扫描日志来源：归档尾部与实时缓冲的 watermark 去重（history / issues 共用）。
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  collectHistoryLogInputs,
  pickUnarchivedLines,
  readArchiveTailLines,
} from "@/lib/optimizer/historyLogSource.js";

// 每个用例创建的临时目录，结束后统一删除。
const tempDirs = [];

// 创建临时目录并登记清理。
async function makeTempDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "opt-history-source-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("history log source", () => {
  it("以最后一条重叠行为 watermark，只返回归档之后的新行", () => {
    const buffer = ["line-1", "line-2", "line-3", "line-4"];
    // 归档已覆盖到 line-2，缓冲里 line-3/line-4 尚未落盘。
    const live = pickUnarchivedLines(buffer, ["line-1", "line-2"]);
    expect(live).toEqual(["line-3", "line-4"]);
  });

  it("缓冲最后一行已归档时返回空数组，避免同一事件被计两次", () => {
    const buffer = ["line-1", "line-2"];
    expect(pickUnarchivedLines(buffer, ["line-1", "line-2"])).toEqual([]);
  });

  it("没有归档时返回完整缓冲（dev 模式唯一来源）", () => {
    const buffer = ["line-1", "line-2"];
    expect(pickUnarchivedLines(buffer, [])).toEqual(buffer);
    expect(pickUnarchivedLines(buffer, null)).toEqual(buffer);
  });

  it("归档尾部与缓冲完全不重叠时保留完整缓冲，宁可重复也不丢 recent 信号", () => {
    const buffer = ["line-1", "line-2", "line-3"];
    // 归档停在更早的位置或已滚过整个缓冲：无法证明覆盖关系，按信号优先。
    expect(pickUnarchivedLines(buffer, ["old-a", "old-b"])).toEqual(buffer);
  });

  it("忽略非字符串与空行，不把无效行带进解析器", () => {
    expect(pickUnarchivedLines(["", null, "line-1", 2, "line-2"], [])).toEqual(["line-1", "line-2"]);
  });

  it("读取归档尾部：文件大于上限时丢弃被截断的首行", async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, "app-2026-12-17.log");
    const lines = ["aaaa", "bbbb", "cccc", "dddd"];
    await fs.writeFile(file, `${lines.join("\n")}\n`, "utf8");
    // 上限只够覆盖最后两行左右，首行会被截断。
    const tail = await readArchiveTailLines(file, 1024);
    expect(tail.lines.at(-1)).toBe("dddd");
    // 限制到 12 字节时应只保留末尾完整行。
    const narrow = await readArchiveTailLines(file, 12);
    expect(narrow.lines.every((line) => lines.includes(line))).toBe(true);
    expect(narrow.lines.at(-1)).toBe("dddd");
  });

  it("无归档目录时只返回实时缓冲", async () => {
    const dir = await makeTempDir();
    const result = await collectHistoryLogInputs({ logDir: path.join(dir, "logs"), bufferLines: ["line-1"] });
    expect(result.archiveFile).toBeNull();
    expect(result.liveLines).toEqual(["line-1"]);
  });

  it("有当日归档时用归档尾部去重缓冲，并返回归档文件名与写入时间", async () => {
    const dir = await makeTempDir();
    const logDir = path.join(dir, "logs");
    await fs.mkdir(logDir, { recursive: true });
    const archive = path.join(logDir, "app-2026-12-17.log");
    await fs.writeFile(archive, "a-1\na-2\n", "utf8");
    // 缓冲里前两行已落盘，第三行是新的。
    const result = await collectHistoryLogInputs({ logDir, bufferLines: ["a-1", "a-2", "a-3"] });
    expect(result.archiveFile).toBe("app-2026-12-17.log");
    expect(result.liveLines).toEqual(["a-3"]);
    expect(Number.isFinite(result.archiveLastWriteAt)).toBe(true);
    // 只匹配按天归档文件，其他文件名不影响 watermark。
    await fs.writeFile(path.join(logDir, "app-debug.log"), "noise\n", "utf8");
    const again = await collectHistoryLogInputs({ logDir, bufferLines: ["a-1", "a-2", "a-3"] });
    expect(again.liveLines).toEqual(["a-3"]);
  });
});
