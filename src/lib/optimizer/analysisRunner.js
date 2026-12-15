// 手动与定时分析共享的进程内任务锁和执行入口。
import { getSettings } from "@/lib/db/repos/settingsRepo.js";
import { getCombos } from "@/lib/db/repos/combosRepo.js";
import { getDisabledModels } from "@/lib/disabledModelsDb.js";
import { runOptimizerAnalysis } from "./analysisService.js";
import { applyOptimizerSuggestions } from "./actionsService.js";
import { callOptimizerAi } from "@/sse/services/optimizerInternal.js";

// 当前分析 Promise，非空时表示已有任务运行。
let analysisRunning = null;
// 最近启动时间，用于最小运行间隔。
let lastStartedAt = 0;

// 查询是否已有分析任务。
export function isOptimizerAnalysisRunning() {
  // 返回锁状态。
  return !!analysisRunning;
}

// 执行一次受锁保护的分析，返回状态码和结果，不直接构造 HTTP 响应。
export async function executeOptimizerAnalysis(options = {}) {
  // 读取最新设置。
  const settings = options.settings || (await getSettings()).autoOptimizer;
  // 运行中拒绝第二个任务。
  if (analysisRunning) return { status: 409, error: "已有分析任务正在运行" };
  // 检查最小间隔；force 只跳过间隔，不跳过互斥锁。
  const now = Date.now();
  if (!options.force && now - lastStartedAt < settings.minAnalysisIntervalSeconds * 1000) {
    return { status: 429, error: "分析过于频繁，请稍后重试" };
  }
  // 记录启动时间。
  lastStartedAt = now;
  // 创建共享任务；先同步占用锁，禁用模型读取放到任务内部，避免并发请求在 await 期间穿透。
  analysisRunning = (async () => {
    // 读取手动禁用模型，分析产生的建议必须跳过这些模型；读取失败时不阻断分析。
    const disabledModels = await getDisabledModels().catch(() => ({}));
    // 执行分析与自动应用。
    return runOptimizerAnalysis({ settings, callAi: callOptimizerAi, disabledModels });
  })()
    .then(async (result) => {
      // 生产默认读取最新设置，测试可注入内存读取器。
      const readLatestSettings = options.getLatestSettings || (async () => (await getSettings()).autoOptimizer);
      // 分析可能耗时很久，应用前必须重新读取设置，不能继续使用启动时的授权快照。
      const latestSettings = await readLatestSettings();
      // 手动显式申请应用时绕过总开关，仍受两个动作开关约束；定时任务必须总开关开启。
      const shouldApply = options.apply === true || (options.apply !== false && latestSettings.enabled && (latestSettings.autoDisable || latestSettings.autoReorder));
      // 明确返回跳过原因，便于面板区分“没有建议”和“设置已变化”。
      if (!shouldApply) return { ...result, actionResults: { applied: 0, results: [], skipped: "settings_changed_or_disabled" } };
      // 读取组合以限制最新授权范围。
      const combos = await getCombos();
      const allowedCombos = new Set(latestSettings.comboNames || []);
      // 过滤越界组合建议；无 comboName 的建议由动作服务展开到最新授权目标。
      const scoped = result.suggestions.filter((suggestion) => !suggestion.comboName || allowedCombos.has(suggestion.comboName));
      // 执行建议，并把设置重读器传入逐项授权检查。
      const actionResults = await applyOptimizerSuggestions(scoped, {
        runId: result.run.id,
        settings: latestSettings,
        getLatestSettings: readLatestSettings,
        apply: options.apply === true,
        rejected: result.run.suggestions?.rejected || [],
      });
      // 返回分析及动作结果。
      return { ...result, actionResults };
    })
    .finally(() => {
      // 无论成功失败都释放锁。
      analysisRunning = null;
    });
  try {
    // 等待任务结果。
    const result = await analysisRunning;
    return { status: 200, ...result };
  } catch (error) {
    // 统一错误结构，详细运行记录已落库。
    return { status: 500, error: error?.message || "分析失败", run: error?.optimizerRun || null };
  }
}
