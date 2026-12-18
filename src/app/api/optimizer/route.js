// 自动优化器聚合状态与设置更新接口。
import { NextResponse } from "next/server";
import { getSettings, updateSettings } from "@/lib/db/repos/settingsRepo.js";
import {
  listOptimizerRuns,
  getLatestOptimizerAssessments,
} from "@/lib/db/index.js";
import { getCombos } from "@/lib/db/repos/combosRepo.js";
import { getProviderConnections } from "@/lib/db/repos/connectionsRepo.js";
import { getProviderNodes } from "@/lib/db/repos/nodesRepo.js";
import { buildModelsList } from "@/app/api/v1/models/route.js";
import { getDisabledModels } from "@/lib/disabledModelsDb.js";
import { getOptimizerRuntimeStatus, refreshOptimizerRuntime, setOptimizerRuntimeSettings } from "@/sse/services/optimizerRuntime.js";
import { getOptimizerSchedulerStatus } from "@/sse/services/optimizerScheduler.js";
import { isEvaluationTaskRunning, getActiveEvaluationRunId, reconcileInterruptedEvaluationRuns } from "@/lib/optimizer/evaluationTasks.js";
import { isModelDisabled, modelLeafName } from "@/lib/optimizer/modelIdentity.js";
import { generateComboPreview } from "@/lib/optimizer/comboGenerator.js";
import { resolveAnalysisTarget } from "@/lib/optimizer/analysisTarget.js";

// 返回面板需要的设置、组合、模型、动作、摘要和评估。
export async function GET() {
  // 读取全局设置。
  const settings = await getSettings();
  // 进入面板时对账上次进程遗留的 running 评估，先落 interrupted 再读取运行列表。
  await reconcileInterruptedEvaluationRuns().catch(() => []);
  // 并行读取组合、运行摘要与评估，减少面板等待。
  const [combos, runs, assessments, connections, nodes] = await Promise.all([
    getCombos(),
    listOptimizerRuns({ limit: 30 }),
    getLatestOptimizerAssessments(),
    // 已配置账号/凭据的供应商：手动规则下拉只允许从这里选择，不列出注册表全部供应商。
    getProviderConnections().catch(() => []),
    getProviderNodes().catch(() => []),
  ]);
  // 按供应商聚合账号数，别名和正式 ID 已由连接仓储统一。
  const providerAccountMap = new Map();
  for (const connection of connections) {
    const provider = typeof connection.provider === "string" ? connection.provider.trim().toLowerCase() : "";
    if (!provider) continue;
    const current = providerAccountMap.get(provider) || { provider, accounts: 0, name: "" };
    current.accounts += 1;
    providerAccountMap.set(provider, current);
  }
  // 自定义兼容节点用节点名作为展示名；内置供应商由前端按注册表显示名解析。
  for (const node of nodes) {
    const current = providerAccountMap.get(node.id);
    if (current && node.name) current.name = node.name;
  }
  // 只返回已配置账号的供应商，按展示名稳定排序。
  const providers = [...providerAccountMap.values()]
    .sort((left, right) => String(left.name || left.provider).localeCompare(String(right.name || right.provider)));
  // 读取手动禁用模型，供模型选择器提示。
  const disabled = await getDisabledModels().catch(() => []);
  // 复用真实可用模型列表；跳过兼容节点的实时目录抓取，失败时仍保留组合成员。
  const catalog = await buildModelsList(["llm"], { skipDynamicFetch: true }).catch(() => []);
  // 只保留具体模型，避免把组合自身当成评估成员。
  const catalogModels = catalog.filter((model) => model?.id && model.owned_by !== "combo");
  // 复用组合生成器的同一套证据汇总，为每个模型生成技能标签；这里只做内存计算。
  const capabilityPreview = generateComboPreview({
    models: catalogModels.map((model) => ({ id: model.id, provider: model.owned_by, capabilities: model.capabilities, catalogCapabilities: model.capabilities })),
    assessments,
    catalogCapabilities: Object.fromEntries(catalogModels.map((model) => [model.id, model.capabilities || {}])),
    extraMembers: "all",
    existingNames: combos.map((combo) => combo.name),
  });
  // 按完整模型 ID 建立技能画像索引。
  const skillsByModel = new Map(capabilityPreview.reasons.map((reason) => [reason.model, reason.skills]));
  // 目录 ID 集合用于识别只残留在旧组合中、当前已不可路由的成员。
  const catalogIds = new Set(catalogModels.map((model) => model.id));
  // 聚合目录和已授权组合成员，禁用或不可路由项不允许再发起评估。
  const modelMap = new Map();
  // 先加入当前可路由目录模型。
  for (const model of catalogModels) modelMap.set(model.id, model);
  // 再补充组合中的旧成员，确保界面能解释为什么它不能评估；不伪造能力目录。
  for (const combo of combos) {
    for (const id of combo.models || []) {
      if (!modelMap.has(id)) modelMap.set(id, { id, owned_by: id.split("/")[0], capabilities: null, notRoutable: true });
    }
  }
  // 返回模型是否禁用、同名分组和技能标签，禁用项只用于说明，不允许再发起评估。
  const models = [...modelMap.values()].map((model) => ({
    id: model.id,
    name: model.name || model.id.split("/").pop(),
    provider: model.owned_by || model.id.split("/")[0],
    capabilities: model.capabilities || null,
    leafName: modelLeafName(model.id),
    disabled: model.notRoutable === true || !catalogIds.has(model.id) || isModelDisabled(disabled, model.id, model.owned_by),
    notRoutable: model.notRoutable === true || !catalogIds.has(model.id),
    skills: skillsByModel.get(model.id) || [],
  }));
  // 刷新运行时快照但不等待它阻塞状态响应；当前内存状态仍可立即返回。
  refreshOptimizerRuntime({ settings: settings.autoOptimizer }).catch(() => {});
  // 返回聚合数据。
  return NextResponse.json({
    settings: settings.autoOptimizer,
    // 顶层的容量适配器默认模型配置，Labs tab 用于预览和修改。
    capacityAdapter: settings.capacityAdapter,
    combos: combos.map((combo) => ({ id: combo.id, name: combo.name, kind: combo.kind, models: combo.models, disabledModels: combo.disabledModels, updatedAt: combo.updatedAt })),
    models,
    // 手动规则下拉的数据源：只含有已配置账号/凭据的供应商。
    providers,
    disabledModels: disabled,
    runs,
    assessments,
    runtime: {
      ...getOptimizerRuntimeStatus(),
      scheduler: getOptimizerSchedulerStatus(),
      // 后台评估任务状态：前端据此恢复轮询和“运行中”提示。
      evaluationRunning: isEvaluationTaskRunning(),
      evaluationRunId: getActiveEvaluationRunId(),
    },
  });
}

// 保存分析模型：组合在这里展开成具体模型链，避免把组合名写进运行时配置。
async function normalizeAnalysisModelSave(analysisModel, previousAnalysisModel) {
  // 读取组合、禁用模型与当前可路由目录；目录抓取失败时不额外过滤。
  const [combos, disabled, catalog] = await Promise.all([
    getCombos().catch(() => []),
    getDisabledModels().catch(() => []),
    buildModelsList(["llm"], { skipDynamicFetch: true }).catch(() => []),
  ]);
  // 只保留具体模型，组合自身不能作为成员。
  const models = catalog.filter((model) => model?.id && model.owned_by !== "combo");
  // 目录为空时不做可用性过滤，避免供应商接口抖动误判全部成员不可用。
  const availableModels = models.length
    ? new Set(models.filter((model) => !isModelDisabled(disabled, model.id, model.owned_by)).map((model) => model.id))
    : null;
  // 纯函数负责展开、去重、限制 5 个与失败原因；旧配置用于判断是否需要重算已保存的链。
  const resolved = resolveAnalysisTarget({ analysisModel, previousAnalysisModel, combos, availableModels });
  if (!resolved.ok) {
    // 中文原因由前端映射成当前语言。
    const messages = {
      combo_not_found: "组合不存在，请同步最新成员或转为模型链",
      combo_not_text: "只能选择文本/通用组合",
      combo_no_usable_members: "组合没有可用成员",
    };
    return { ok: false, error: messages[resolved.error] || "分析模型配置无效" };
  }
  return resolved;
}

// 更新优化器设置，保留其他全局设置和未提供字段。
export async function PATCH(request) {
  // 解析请求体。
  const body = await request.json();
  // 只允许更新 autoOptimizer，不能通过此接口修改其他系统设置。
  if (!body || typeof body.autoOptimizer !== "object") return NextResponse.json({ error: "缺少 autoOptimizer 配置" }, { status: 400 });
  // 先读旧配置：组合成员已变化时保留保存时的候选链，不因为保存无关设置而静默改链。
  const current = await getSettings();
  // 组合目标先展开成具体模型链；媒体组合与零可用成员直接拒绝。
  const analysis = await normalizeAnalysisModelSave(body.autoOptimizer.analysisModel, current.autoOptimizer?.analysisModel);
  if (!analysis.ok) return NextResponse.json({ error: analysis.error }, { status: 400 });
  // 更新设置仓库，仓库负责嵌套合并和规范化。
  const settings = await updateSettings({ autoOptimizer: { ...body.autoOptimizer, analysisModel: analysis.analysisModel } });
  // 立即更新请求侧设置。
  setOptimizerRuntimeSettings(settings.autoOptimizer);
  // 强制刷新动作和评估快照。
  await refreshOptimizerRuntime({ force: true });
  // 返回最新配置；组合已过期时前端沿用既有的“组合已更新”提示。
  return NextResponse.json({ settings: settings.autoOptimizer, runtime: getOptimizerRuntimeStatus(), analysisOutdated: analysis.outdated === true });
}

// 开发期间清空优化器三张数据库表。
export async function DELETE(request) {
  // 从 URL 读取是否清空全部。
  const { searchParams } = new URL(request.url);
  const all = searchParams.get("all");
  // 非开发环境禁止，避免误删线上数据。
  if (process.env.NODE_ENV !== "development") {
    return NextResponse.json({ error: "仅开发环境允许清空优化器数据" }, { status: 403 });
  }
  // 未指定 all 时返回 400，避免意外删除。
  if (!all) {
    return NextResponse.json({ error: "请传 all=1 确认清空" }, { status: 400 });
  }
  // 引入删除函数。
  const { deleteAllOptimizerData } = await import("@/lib/db/repos/optimizerRepo.js");
  // 执行删除。
  const result = await deleteAllOptimizerData();
  // 返回清理统计。
  return NextResponse.json({ ok: true, cleared: result });
}
