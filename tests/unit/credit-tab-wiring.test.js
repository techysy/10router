/**
 * 积分入口从「配额窗口」内部的时间档位提升为配额跟踪器顶层 tab。
 * 组件是 .js 里的 JSX，node 环境用源码契约钉接线面（同 credit-windows /
 * quota-tracker-hardening 的口径）：默认仍进卡片视图，积分一键可达，
 * 复用同一套时间轴与筛选，不另造积分卡；窄屏 tab 可横滑不竖排。
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const read = (rel) =>
  readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), "utf8").split("\r\n").join("\n");

const INDEX = read("src/app/(dashboard)/dashboard/usage/components/ProviderLimits/index.js");
const TOOLBAR = read("src/app/(dashboard)/dashboard/usage/components/ProviderLimits/QuotaToolbar.js");
const TIMELINE = read("src/shared/components/QuotaWindowTimeline.js");
const root = fileURLToPath(new URL("../../", import.meta.url));
const locales = readdirSync(`${root}public/i18n/literals`).filter((f) => f.endsWith(".json"));

describe("配额跟踪器顶层积分 tab", () => {
  it("默认仍是卡片视图，三个顶层 tab 含积分", () => {
    expect(INDEX).toContain('const [trackerView, setTrackerView] = useState("cards");');
    const tabs = TOOLBAR.slice(TOOLBAR.indexOf("role=\"tablist\""), TOOLBAR.indexOf("</div>", TOOLBAR.indexOf("role=\"tablist\"")));
    // 积分比配额窗口常用，排在第二位；默认视图仍是 cards。
    expect(tabs.indexOf('{ value: "cards"')).toBeLessThan(tabs.indexOf('{ value: "credits"'));
    expect(tabs.indexOf('{ value: "credits"')).toBeLessThan(tabs.indexOf('{ value: "windows"'));
    expect(TOOLBAR).toContain('view: PropTypes.oneOf(["cards", "credits", "windows"])');
  });

  it("窄屏 tab 横滑不竖排，标签不折行", () => {
    const tablist = TOOLBAR.slice(TOOLBAR.indexOf("role=\"tablist\""), TOOLBAR.indexOf("── Filters"));
    expect(tablist).toMatch(/className="flex h-8 max-w-full items-center overflow-x-auto/);
    expect(tablist).toContain("whitespace-nowrap @min-[900px]:inline");
  });

  it("积分 tab 复用时间轴 credit 视图与同一套筛选，不再藏内部档位", () => {
    // 页面把顶层 tab 映射到组件初始档位；切换 tab 时组件实例保留。
    expect(INDEX).toMatch(/trackerView !== "cards" \? \(/);
    expect(INDEX).toContain('initialView={trackerView === "credits" ? "credit" : "week"}');
    expect(INDEX).toContain('providerFilter={providerFilter}');
    expect(INDEX).toContain('accountFilter={accountFilter}');
    expect(TIMELINE).toContain("useEffect(() => setView(initialView), [initialView]);");
    // 顶层已有积分入口，积分页不再露出任何「按周 / 5 小时」周期档位与翻页。
    const header = TIMELINE.slice(TIMELINE.indexOf("const creditView ="), TIMELINE.indexOf("{connections === null"));
    expect(header).toContain("{!creditView && (");
    const segmented = TIMELINE.slice(TIMELINE.indexOf("<Segmented"), TIMELINE.indexOf("/>", TIMELINE.indexOf("<Segmented")));
    expect(segmented).toContain('{ value: "week", label: translate("By week") }');
    expect(segmented).toContain('{ value: "hours", label: translate("5 hours") }');
    expect(segmented).not.toContain('{ value: "credit", label: translate("Credits") }');
    expect(TIMELINE).toContain('initialView: PropTypes.oneOf(["week", "hours", "credit"])');
  });

  it("窄屏标题不被翻页按钮挤成竖排", () => {
    expect(TIMELINE).toContain('className="min-w-[10rem] flex-1"');
    expect(TIMELINE).toContain('className="flex items-center gap-2 whitespace-nowrap text-lg font-semibold"');
  });

  it("积分视图提供「仅显示 7 天内过期账户」开关，按时间轴同源的到期行筛选", () => {
    expect(TIMELINE).toContain('const [onlyExpiring, setOnlyExpiring] = useState(false);');
    expect(TIMELINE).toContain('role="switch"');
    expect(TIMELINE).toContain('translate("Only expiring in 7 days")');
    expect(TIMELINE).toContain('view === "credit" && onlyExpiring');
    // 判定必须看账户自己的到期积分行（含注入 credit lane），不能只看
    // creditSummary.rows —— 后者去重后丢掉 CodeBuddy 逐包行会误筛。
    expect(TIMELINE).toContain('return isExpiringCreditRow(q, now ?? 0, { hasCreditParent });');
    expect(TIMELINE).toContain('if (q?.credit === true)');
    expect(TIMELINE).not.toContain('expiringIds.has(c.id)');
  });
});

describe("积分 tab 词条齐备", () => {
  // 34 语种的 literals 表只收有实际译文的词条；未翻译的英文 key 走运行时
  // 回退（同既有配额窗口标签），因此门禁只要求中英两语真译文齐备。
  it.each(["zh-CN.json", "zh-TW.json"].map((f) => [f]))("%s 保留积分所需译文", (file) => {
    const table = JSON.parse(readFileSync(`${root}public/i18n/literals/${file}`, "utf8"));
    for (const key of ["Cards", "Quota windows", "Credits", "Credit windows"]) {
      expect(table[key], `${file} ${key}`).toBeTruthy();
      expect(table[key], `${file} ${key}`).not.toBe(key);
    }
  });

  it("其余语种文件仍可解析，英文原词作回退", () => {
    for (const file of locales) {
      const table = JSON.parse(readFileSync(`${root}public/i18n/literals/${file}`, "utf8"));
      expect(table).toBeTypeOf("object");
      for (const key of ["Only expiring in 7 days", "Only accounts with credits expiring in 7 days"]) {
        expect(table[key], `${file} ${key}`).toBeTruthy();
        // 上一轮把 34 个词典都写成了英文原词，界面照旧显示英文 —— 必须钉住真译文。
        expect(table[key], `${file} ${key} 未翻译`).not.toBe(key);
      }
    }
  });
});
