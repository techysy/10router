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
import { resetComboRotation } from "open-sse/services/combo.js";
import { isModelDisabled } from "@/lib/optimizer/modelIdentity.js";
import { resolveAnalysisTarget } from "@/lib/optimizer/analysisTarget.js";
// 共享聚合：供应商账号列表与模型清单，避免与模型工具接口各写一份。
import { buildProviderAccounts, buildDashboardModels } from "@/lib/optimizer/dashboardSnapshot.js";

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
  // 聚合已配置账号的供应商，别名和正式 ID 已由连接仓储统一；已移除供应商不再出现。
  const { providers, providerNames } = buildProviderAccounts({ connections, nodes, filterRemovedProviders: true });
  // 读取手动禁用模型，供模型选择器提示。
  const disabled = await getDisabledModels().catch(() => []);
  // 构建模型清单：附带技能标签并过滤已移除供应商残留成员，禁用或不可路由项不允许再发起评估。
  const models = await buildDashboardModels({ combos, assessments, disabled, filterRemoved: true, includeBusyness: false });
  // 刷新运行时快照但不等待它阻塞状态响应；当前内存状态仍可立即返回。
  refreshOptimizerRuntime({ settings: settings.autoOptimizer }).catch(() => {});
  // 返回聚合数据。
  return NextResponse.json({
    settings: settings.autoOptimizer,
    // 组合轮换策略属于顶层设置，智能路由基础设置页统一读写。
    comboRotation: {
      comboStrategy: settings.comboStrategy || "fallback",
      comboStickyRoundRobinLimit: settings.comboStickyRoundRobinLimit ?? 0,
      // 空闲窗口最小 1 分钟；旧数据为 0 时按引擎默认 5 分钟回显。
      comboStickyWindowMinutes: Number(settings.comboStickyWindowMinutes) > 0 ? Number(settings.comboStickyWindowMinutes) : 5,
    },
    // 顶层的容量适配器默认模型配置，Labs tab 用于预览和修改。
    capacityAdapter: settings.capacityAdapter,
    combos: combos.map((combo) => ({ id: combo.id, name: combo.name, kind: combo.kind, models: combo.models, disabledModels: combo.disabledModels, updatedAt: combo.updatedAt })),
    models,
    // 手动规则下拉的数据源：只含有已配置账号/凭据的供应商。
    providers,
    // 自定义节点展示名：前端据此把 owned_by 解析成友好名称。
    providerNames,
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
    // 供应商级临时冷却池（{ providerId: { until, lastAt, strikes } }），前端冷却池视图据此实时展示不可用供应商。
    channelBlocks: settings.channelBlocks || {},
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
  // 只允许更新 autoOptimizer 与组合轮换设置，不能通过此接口修改其他系统设置。
  if (!body || typeof body.autoOptimizer !== "object") return NextResponse.json({ error: "缺少 autoOptimizer 配置" }, { status: 400 });
  // 先读旧配置：组合成员已变化时保留保存时的候选链，不因为保存无关设置而静默改链。
  const current = await getSettings();
  // 组合目标先展开成具体模型链；媒体组合与零可用成员直接拒绝。
  const analysis = await normalizeAnalysisModelSave(body.autoOptimizer.analysisModel, current.autoOptimizer?.analysisModel);
  if (!analysis.ok) return NextResponse.json({ error: analysis.error }, { status: 400 });
  // 组合轮换策略字段（顶层设置）白名单化处理。
  const updates = { autoOptimizer: { ...body.autoOptimizer, analysisModel: analysis.analysisModel } };
  const rotation = body.comboRotation && typeof body.comboRotation === "object" ? body.comboRotation : null;
  let rotationChanged = false;
  if (rotation) {
    // 策略只接受三种已知值，非法值回退 fallback。
    if (typeof rotation.comboStrategy === "string") {
      updates.comboStrategy = ["fallback", "round-robin", "session-round-robin"].includes(rotation.comboStrategy) ? rotation.comboStrategy : "fallback";
      rotationChanged = true;
    }
    // 空闲窗口（分钟）：最小 1，上限 1440，与引擎 normalizeStickyWindowMinutes 对齐。
    if (rotation.comboStickyWindowMinutes !== undefined && Number.isFinite(Number(rotation.comboStickyWindowMinutes))) {
      updates.comboStickyWindowMinutes = Math.min(1440, Math.max(1, Math.round(Number(rotation.comboStickyWindowMinutes))));
      rotationChanged = true;
    }
    // 会话粘住最大轮次：0 表示不限制。
    if (rotation.comboStickyRoundRobinLimit !== undefined && Number.isFinite(Number(rotation.comboStickyRoundRobinLimit))) {
      updates.comboStickyRoundRobinLimit = Math.min(1000, Math.max(0, Math.round(Number(rotation.comboStickyRoundRobinLimit))));
      rotationChanged = true;
    }
  }
  // 更新设置仓库，仓库负责嵌套合并和规范化。
  const settings = await updateSettings(updates);
  // 轮换设置变化后清空内存游标，下一次请求从新策略开始。
  if (rotationChanged) resetComboRotation();
  // 立即更新请求侧设置。
  setOptimizerRuntimeSettings(settings.autoOptimizer);
  // 强制刷新动作和评估快照。
  await refreshOptimizerRuntime({ force: true });
  // 返回最新配置；组合已过期时前端沿用既有的“组合已更新”提示。
  return NextResponse.json({
    settings: settings.autoOptimizer,
    comboRotation: {
      comboStrategy: settings.comboStrategy || "fallback",
      comboStickyRoundRobinLimit: settings.comboStickyRoundRobinLimit ?? 0,
      // 与 GET 保持一致：旧数据为 0 时回显默认 5 分钟。
      comboStickyWindowMinutes: Number(settings.comboStickyWindowMinutes) > 0 ? Number(settings.comboStickyWindowMinutes) : 5,
    },
    runtime: getOptimizerRuntimeStatus(),
    analysisOutdated: analysis.outdated === true,
  });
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
