// 模型工具聚合状态与设置更新接口。
import { NextResponse } from "next/server";
import { getSettings, updateSettings } from "@/lib/db/repos/settingsRepo.js";
import { listOptimizerRuns, getLatestOptimizerAssessments } from "@/lib/db/index.js";
import { getCombos } from "@/lib/db/repos/combosRepo.js";
import { getProviderConnections } from "@/lib/db/repos/connectionsRepo.js";
import { getProviderNodes } from "@/lib/db/repos/nodesRepo.js";
import { getDisabledModels } from "@/lib/disabledModelsDb.js";
import { getOptimizerRuntimeStatus, refreshOptimizerRuntime, setOptimizerRuntimeSettings } from "@/sse/services/optimizerRuntime.js";
import { isEvaluationTaskRunning, getActiveEvaluationRunId, reconcileInterruptedEvaluationRuns } from "@/lib/optimizer/evaluationTasks.js";
// 共享聚合：供应商账号列表与模型清单，避免与智能路由接口各写一份。
import { buildProviderAccounts, buildDashboardModels } from "@/lib/optimizer/dashboardSnapshot.js";

// 返回模型工具需要的设置、组合、模型、评估和两类运行记录。
export async function GET() {
  // 读取全局设置。
  const settings = await getSettings();
  // 进入模块时对账上次进程遗留的 running 评估。
  await reconcileInterruptedEvaluationRuns().catch(() => []);
  // 并行读取模块所需数据。
  const [combos, evaluationRuns, generationRuns, assessments, connections, nodes] = await Promise.all([
    getCombos(),
    listOptimizerRuns({ type: "evaluation", limit: 50 }),
    listOptimizerRuns({ type: "generation", limit: 50 }),
    getLatestOptimizerAssessments(),
    getProviderConnections().catch(() => []),
    getProviderNodes().catch(() => []),
  ]);
  // 聚合已配置供应商账号与自定义节点展示名；已移除供应商不再出现。
  const { providers, providerNames } = buildProviderAccounts({ connections, nodes, filterRemovedProviders: true });
  // 手动禁用模型。
  const disabled = await getDisabledModels().catch(() => []);
  // 构建模型清单：附带繁忙度与技能标签，并过滤已移除供应商残留成员。
  const models = await buildDashboardModels({ combos, assessments, disabled, filterRemoved: true, includeBusyness: true });
  // 刷新运行时快照，不阻塞响应。
  refreshOptimizerRuntime({ settings: settings.autoOptimizer }).catch(() => {});
  const autoOptimizer = settings.autoOptimizer || {};
  return NextResponse.json({
    settings: {
      // 模型工具只读写这些字段，分析/规则配置仍归智能路由。
      shieldedProviders: autoOptimizer.shieldedProviders || [],
      modelScores: autoOptimizer.modelScores || {},
      // 逐模型排序值映射，前端据此回显并预填组合排序。
      modelSortValues: autoOptimizer.modelSortValues || {},
      // 供应商排序值：小=优先；前端回显与拖拽后重组都依赖它。
      providerOrder: autoOptimizer.providerOrder || {},
      // 手动标记的免费模型 ID 列表；免费模型在 SWRR 里跳过 quota 维度。
      freeModels: Array.isArray(autoOptimizer.freeModels) ? autoOptimizer.freeModels : [],
      // 逐模型推荐/价格标签：{ "provider/model": { role, price } }，仅用于卡片展示与人工标注。
      modelTags: autoOptimizer.modelTags || {},
      comboMaxModelsPerProvider: autoOptimizer.comboMaxModelsPerProvider,
      comboMaxTotalModels: autoOptimizer.comboMaxTotalModels,
      // 组合授权范围用于候选范围提示。
      comboNames: autoOptimizer.comboNames || [],
      // 探针并发沿用现有字段。
      probeConcurrency: autoOptimizer.probeConcurrency,
      capacityAdapter: settings.capacityAdapter || {},
    },
    combos: combos.map((combo) => ({ id: combo.id, name: combo.name, kind: combo.kind, models: combo.models, disabledModels: combo.disabledModels, updatedAt: combo.updatedAt })),
    models,
    providers,
    // 自定义节点展示名：键为小写前缀/节点 ID，前端据此把 owned_by 映射到友好名称。
    providerNames,
    disabledModels: disabled,
    assessments,
    evaluationRuns,
    generationRuns,
    runtime: {
      evaluationRunning: isEvaluationTaskRunning(),
      evaluationRunId: getActiveEvaluationRunId(),
      scheduler: getOptimizerRuntimeStatus(),
    },
  });
}

// 更新模型工具设置子集；只合并传入字段，保留智能路由配置。
export async function PATCH(request) {
  const body = await request.json().catch(() => ({}));
  const autoPatch = body && typeof body.autoOptimizer === "object" && body.autoOptimizer ? body.autoOptimizer : null;
  const capacityPatch = body && typeof body.capacityAdapter === "object" && body.capacityAdapter ? body.capacityAdapter : null;
  if (!autoPatch && !capacityPatch) return NextResponse.json({ error: "缺少可更新的设置" }, { status: 400 });
  const current = await getSettings();
  // 适配器按能力子字段合并，保留 enabled / roundRobin 等未展示字段。
  let nextCapacity;
  if (capacityPatch) {
    nextCapacity = { ...(current.capacityAdapter || {}) };
    for (const [capability, value] of Object.entries(capacityPatch)) {
      nextCapacity[capability] = { ...(nextCapacity[capability] || {}), ...(value || {}) };
    }
  }
  const updates = {};
  if (autoPatch) updates.autoOptimizer = autoPatch;
  if (nextCapacity) updates.capacityAdapter = nextCapacity;
  const settings = await updateSettings(updates);
  setOptimizerRuntimeSettings(settings.autoOptimizer);
  await refreshOptimizerRuntime({ force: true });
  const autoOptimizer = settings.autoOptimizer || {};
  return NextResponse.json({
    settings: {
      shieldedProviders: autoOptimizer.shieldedProviders || [],
      modelScores: autoOptimizer.modelScores || {},
      // 逐模型排序值映射，前端据此回显并预填组合排序。
      modelSortValues: autoOptimizer.modelSortValues || {},
      // 供应商排序值：前端拖拽与手动输入后都需要从响应回填。
      providerOrder: autoOptimizer.providerOrder || {},
      // 手动标记的免费模型 ID 列表。
      freeModels: Array.isArray(autoOptimizer.freeModels) ? autoOptimizer.freeModels : [],
      // 逐模型推荐/价格标签，保存后需要回填前端。
      modelTags: autoOptimizer.modelTags || {},
      comboMaxModelsPerProvider: autoOptimizer.comboMaxModelsPerProvider,
      comboMaxTotalModels: autoOptimizer.comboMaxTotalModels,
      comboNames: autoOptimizer.comboNames || [],
      probeConcurrency: autoOptimizer.probeConcurrency,
      capacityAdapter: settings.capacityAdapter || {},
    },
  });
}
