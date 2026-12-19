// 模型工具聚合状态与设置更新接口。
import { NextResponse } from "next/server";
import { getSettings, updateSettings } from "@/lib/db/repos/settingsRepo.js";
import { listOptimizerRuns, getLatestOptimizerAssessments } from "@/lib/db/index.js";
import { getCombos } from "@/lib/db/repos/combosRepo.js";
import { getProviderConnections } from "@/lib/db/repos/connectionsRepo.js";
import { getProviderNodes } from "@/lib/db/repos/nodesRepo.js";
import { buildModelsList } from "@/app/api/v1/models/route.js";
import { getDisabledModels } from "@/lib/disabledModelsDb.js";
import { getOptimizerRuntimeStatus, refreshOptimizerRuntime, setOptimizerRuntimeSettings } from "@/sse/services/optimizerRuntime.js";
import { isEvaluationTaskRunning, getActiveEvaluationRunId, reconcileInterruptedEvaluationRuns } from "@/lib/optimizer/evaluationTasks.js";
import { isModelDisabled, modelLeafName } from "@/lib/optimizer/modelIdentity.js";
import { generateComboPreview } from "@/lib/optimizer/comboGenerator.js";
// 繁忙度慢变量：模型工具展示每个模型的近期限流与繁忙级别。
import { buildBusynessMap } from "@/lib/optimizer/modelBusyness.js";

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
  // 按供应商聚合账号数。
  const providerAccountMap = new Map();
  for (const connection of connections) {
    const provider = typeof connection.provider === "string" ? connection.provider.trim().toLowerCase() : "";
    if (!provider) continue;
    const current = providerAccountMap.get(provider) || { provider, accounts: 0, name: "" };
    current.accounts += 1;
    providerAccountMap.set(provider, current);
  }
  // 自定义兼容节点用节点名作为展示名。
  for (const node of nodes) {
    const current = providerAccountMap.get(node.id);
    if (current && node.name) current.name = node.name;
  }
  const providers = [...providerAccountMap.values()]
    .sort((left, right) => String(left.name || left.provider).localeCompare(String(right.name || right.provider)));
  // 手动禁用模型。
  const disabled = await getDisabledModels().catch(() => []);
  // 当前可路由模型目录。
  const catalog = await buildModelsList(["llm"], { skipDynamicFetch: true }).catch(() => []);
  const catalogModels = catalog.filter((model) => model?.id && model.owned_by !== "combo");
  // 复用组合生成器的证据汇总，生成技能标签。
  const capabilityPreview = generateComboPreview({
    models: catalogModels.map((model) => ({ id: model.id, provider: model.owned_by, capabilities: model.capabilities, catalogCapabilities: model.capabilities })),
    assessments,
    catalogCapabilities: Object.fromEntries(catalogModels.map((model) => [model.id, model.capabilities || {}])),
    extraMembers: "all",
    existingNames: combos.map((combo) => combo.name),
  });
  const skillsByModel = new Map(capabilityPreview.reasons.map((reason) => [reason.model, reason.skills]));
  const catalogIds = new Set(catalogModels.map((model) => model.id));
  // 聚合目录和组合旧成员。
  const modelMap = new Map();
  for (const model of catalogModels) modelMap.set(model.id, model);
  for (const combo of combos) {
    for (const id of combo.models || []) {
      if (!modelMap.has(id)) modelMap.set(id, { id, owned_by: id.split("/")[0], capabilities: null, notRoutable: true });
    }
  }
  // 构建所有模型的繁忙度索引（含当前活跃冷却）。
  const busynessMap = buildBusynessMap([...modelMap.keys()], { includeCooldown: true });
  const models = [...modelMap.values()].map((model) => ({
    id: model.id,
    name: model.name || model.id.split("/").pop(),
    provider: model.owned_by || model.id.split("/")[0],
    capabilities: model.capabilities || null,
    leafName: modelLeafName(model.id),
    disabled: model.notRoutable === true || !catalogIds.has(model.id) || isModelDisabled(disabled, model.id, model.owned_by),
    notRoutable: model.notRoutable === true || !catalogIds.has(model.id),
    skills: skillsByModel.get(model.id) || [],
    // 繁忙度视图：供面板展示近期繁忙级别、限流次数与冷却状态。
    busyness: busynessMap.get(model.id) || null,
  }));
  // 刷新运行时快照，不阻塞响应。
  refreshOptimizerRuntime({ settings: settings.autoOptimizer }).catch(() => {});
  const autoOptimizer = settings.autoOptimizer || {};
  return NextResponse.json({
    settings: {
      // 模型工具只读写这些字段，分析/规则配置仍归智能路由。
      shieldedProviders: autoOptimizer.shieldedProviders || [],
      modelScores: autoOptimizer.modelScores || {},
      // 免费模型列表，供前端勾选状态回显。
      freeModels: autoOptimizer.freeModels || [],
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
      // 免费模型列表，供前端勾选状态回显。
      freeModels: autoOptimizer.freeModels || [],
      comboMaxModelsPerProvider: autoOptimizer.comboMaxModelsPerProvider,
      comboMaxTotalModels: autoOptimizer.comboMaxTotalModels,
      comboNames: autoOptimizer.comboNames || [],
      probeConcurrency: autoOptimizer.probeConcurrency,
      capacityAdapter: settings.capacityAdapter || {},
    },
  });
}
