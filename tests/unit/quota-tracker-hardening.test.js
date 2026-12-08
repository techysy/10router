/**
 * 配额跟踪器健壮化 + 性能优化（2026-12-06，随 806de1e1c 的续篇）。
 *
 * 组件是 .js 里的 JSX，vitest node 环境无法渲染（同 quota-hide-zero-balance
 * 的口径），所以接线面用源码契约钉住；纯函数面（utils / quotaPageCache）直接
 * import 实测。每条契约对应一个真实病灶：
 *  - 双刷新循环：interval effect 与 visibilitychange 监听各自起表，恢复时不清旧表。
 *  - 竞态覆写：慢的旧页响应后落地，把新页的行画进旧分页；PATCH 乱序到达服务端。
 *  - 整墙重绘：每卡落地一次 setState + 全量 localStorage 序列化；页级 copied
 *    状态让复制一次 ARN 重绘全墙两遍；工具栏/卡片无 memo。
 *  - 卡死 spinner：/api/usage 挂起无限占住并发槽。
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { filterQuotaStateByConnections } from "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js";

// 工作区是 CRLF（core.autocrlf），契约统一按 LF 比对。
const read = (rel) =>
  readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), "utf8").split("\r\n").join("\n");

const INDEX = read("src/app/(dashboard)/dashboard/usage/components/ProviderLimits/index.js");
const CACHE = read("src/app/(dashboard)/dashboard/usage/components/ProviderLimits/quotaPageCache.js");
const UTILS = read("src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js");
const TOOLBAR = read("src/app/(dashboard)/dashboard/usage/components/ProviderLimits/QuotaToolbar.js");
const PACKBAR = read("src/shared/components/QuotaPackBar.js");
const TABLE = read("src/app/(dashboard)/dashboard/usage/components/ProviderLimits/QuotaTable.js");

describe("刷新循环只有一处起表（双 interval 回归）", () => {
  it("interval 与 visibilitychange 由同一个 effect 拥有，恢复前先 stop", () => {
    // 旧形状：两个 effect 各持一份 setInterval，visibility 恢复时直接再
    // setInterval 而不清理 effect 刚建的那份 → 每个 tick 双份请求。
    expect(INDEX).toContain("document.addEventListener(\"visibilitychange\", onVisibility)");
    const effect = INDEX.slice(
      INDEX.indexOf("const stop = () => {"),
      INDEX.indexOf("// The hourglass sort must rank"),
    );
    expect(effect).toContain("const start = () => {\n      stop();");
    // 全文件只允许这一个 visibilitychange 监听注册点。
    expect((INDEX.match(/addEventListener\("visibilitychange"/g) || []).length).toBe(1);
    // refreshAll 走 ref，dep 变化不再撕掉重建定时器。
    expect(INDEX).toContain("refreshAllRef.current()");
    expect(INDEX).toMatch(/\}, \[autoRefresh, hasHydratedAutoRefresh, refreshIntervalMs\]\);/);
  });

  it("refreshAll 的重入闸走 ref（state 闭包在 interval 回调里是陈旧的）", () => {
    expect(INDEX).toContain("if (refreshingAllRef.current) return;");
    expect(INDEX).toContain("refreshingAllRef.current = false;");
    expect(INDEX).not.toMatch(/if \(refreshingAll\) return;/);
  });
});

describe("请求竞态防护", () => {
  it("fetchConnections 新请求序号作废旧响应（慢的旧页不得覆写新页）", () => {
    expect(INDEX).toContain("const seq = (connectionsSeqRef.current += 1);");
    expect(INDEX).toContain("if (seq !== connectionsSeqRef.current) return null;");
  });

  it("visibility PATCH 走单链串行，编辑基于 ref 镜像（不得回到 updater 内发请求）", () => {
    expect(INDEX).toContain("visibilityPatchChainRef");
    expect(INDEX).toMatch(/const current = quotaVisibilityRef\.current;/);
    // updater 必须是纯的：React 可能双调用，旧写法把 PATCH 发两遍。
    expect(INDEX).not.toMatch(/setQuotaVisibility\(\(current\) => \{/);
  });

  it("配额读取带超时，挂起不再无限占住并发槽", () => {
    expect(INDEX).toContain("QUOTA_FETCH_TIMEOUT_MS");
    expect(INDEX).toMatch(/fetch\(url, \{ signal \}\)/);
    expect(CACHE).toContain("export function fetchTimeoutSignal");
    // finally 必须释放定时器。
    expect(INDEX).toMatch(/\} finally \{\s*done\(\);/);
  });
});

describe("整墙重绘治理（memo + 批量落地 + 稳定引用）", () => {
  it("卡片/工具栏/包条/明细表全部 memo 化", () => {
    expect(INDEX).toContain("const QuotaConnectionCard = memo(function QuotaConnectionCard({");
    expect(TOOLBAR).toContain("export default memo(QuotaToolbar);");
    expect(PACKBAR).toContain("export default memo(QuotaPackBar);");
    expect(TABLE).toContain("export default memo(QuotaTable,");
  });

  it("配额落地批量 flush：一次 setState + 一次 localStorage 写", () => {
    expect(INDEX).toContain("quotaWriteBufferRef");
    expect(INDEX).toContain("flushQuotaWrites");
    expect(INDEX).toContain("writeQuotaEntries(entries)");
    // 逐卡写只保留给删除缓存等单点路径，fetchQuota 不得再逐条写盘。
    const fetchQuota = INDEX.slice(INDEX.indexOf("const fetchQuota = useCallback"), INDEX.indexOf("// ─── Lazy revalidation"));
    expect(fetchQuota).not.toContain("writeQuotaEntry(");
    expect(fetchQuota).toContain("queueQuotaWrite(");
  });

  it("复制反馈 hook 在卡片内部（页级 copied 状态曾让全墙陪跑）", () => {
    const page = INDEX.slice(INDEX.indexOf("export default function ProviderLimits()"));
    expect(page).not.toContain("useCopyToClipboard()");
    const card = INDEX.slice(INDEX.indexOf("const QuotaConnectionCard"), INDEX.indexOf("export default function ProviderLimits()"));
    expect(card).toContain("useCopyToClipboard()");
    // memo 卡不再跟随页面渲染，语言切换必须自己订阅。
    expect(card).toContain("onLocaleChange(");
  });

  it("filterQuotaStateByConnections 无可裁剪时保持原引用（实测）", () => {
    const state = { a: { quotas: [] }, b: { quotas: [] } };
    expect(filterQuotaStateByConnections(state, [{ id: "a" }, { id: "b" }])).toBe(state);
    const pruned = filterQuotaStateByConnections(state, [{ id: "a" }]);
    expect(pruned).not.toBe(state);
    expect(Object.keys(pruned)).toEqual(["a"]);
    // 空连接列表 → 空 map，但空 state 原样返回。
    const empty = {};
    expect(filterQuotaStateByConnections(empty, [])).toBe(empty);
  });

  it("排序键 decorate 一次（比较器里不得再调 label/remaining）", () => {
    expect(UTILS).toContain("remaining: getConnectionQuotaRemaining(conn, quotaData)");
    expect(UTILS).toContain("time: getEarliestResetTime(conn)");
    expect(UTILS).not.toMatch(/getConnectionLabel\(a\) \|\| ""\)\.localeCompare/);
  });

  it("设置加载的空配置共享同一引用（每分钟一次的全墙无效化）", () => {
    expect(INDEX).toContain("const EMPTY_CONFIG = Object.freeze({});");
    expect(INDEX).toContain("s?.claudeAutoPing || EMPTY_CONFIG");
    expect(INDEX).toContain("s?.quotaVisibility || EMPTY_CONFIG");
  });

  it("初始化合并不得用磁盘缓存盖掉在途落地的新数据", () => {
    expect(INDEX).toContain("cachedAtMs(entry) >= cachedAtMs(disk)");
  });
});
