// 验证日志快照只删除已分析行，并在持久化失败或边界变化时保留日志。
import { describe, expect, it, vi } from "vitest";
import { cleanupAnalyzedSnapshot } from "@/lib/optimizer/logSnapshot.js";

// 创建带 ID 的合成日志条目。
function entry(id, line) {
  // 返回缓冲内部条目结构。
  return { id, line };
}

describe("optimizer log cleanup", () => {
  it("摘要已持久化时只删除快照 ID，保留分析期间追加的新行", () => {
    // 本次分析包含 ID 1 和 2。
    const snapshot = { entries: [entry(1, "A"), entry(2, "B")], ids: [1, 2] };
    // 当前缓冲额外包含分析期间追加的 ID 3。
    const current = [entry(1, "A"), entry(2, "B"), entry(3, "NEW")];
    // 用数组模拟删除后的状态。
    let remaining = [...current];
    // 注入读取和删除函数。
    const result = cleanupAnalyzedSnapshot(snapshot, {
      persisted: true,
      getEntries: () => remaining,
      removeEntries: (ids) => {
        const idSet = new Set(ids);
        remaining = remaining.filter((item) => !idSet.has(item.id));
        return { removed: 2, remaining: remaining.length };
      },
    });
    // 清理状态应为成功。
    expect(result.status).toBe("cleared");
    // 只有新行被保留。
    expect(remaining.map((item) => item.line)).toEqual(["NEW"]);
  });

  it("摘要未成功写入时一行也不删除", () => {
    // 准备一个非空快照。
    const snapshot = { entries: [entry(1, "A")], ids: [1] };
    // 删除函数不应被调用。
    const removeEntries = vi.fn();
    // 以未持久化状态执行清理。
    const result = cleanupAnalyzedSnapshot(snapshot, { persisted: false, removeEntries });
    // 返回跳过原因。
    expect(result.status).toBe("skipped_not_persisted");
    // 确认没有删除。
    expect(removeEntries).not.toHaveBeenCalled();
  });

  it("快照正文或 ID 已变化时放弃清理", () => {
    // 快照中的原始正文为 A。
    const snapshot = { entries: [entry(1, "A")], ids: [1] };
    // 当前同 ID 正文不一致，说明缓冲状态不可信。
    const current = [entry(1, "CHANGED"), entry(2, "NEW")];
    // 删除函数不应执行。
    const removeEntries = vi.fn();
    // 执行安全校验。
    const result = cleanupAnalyzedSnapshot(snapshot, { persisted: true, getEntries: () => current, removeEntries });
    // 应标记快照已变化。
    expect(result.status).toBe("skipped_snapshot_changed");
    // 不得删除任何日志。
    expect(removeEntries).not.toHaveBeenCalled();
  });
});
