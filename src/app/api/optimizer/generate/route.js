// 根据评估证据预览或创建组合；默认只预览，不写数据库。
import { NextResponse } from "next/server";
import { getCombos, createCombo, updateCombo } from "@/lib/db/repos/combosRepo.js";
import { getLatestOptimizerAssessments } from "@/lib/db/repos/optimizerRepo.js";
import { getSettings } from "@/lib/db/repos/settingsRepo.js";
import { createOptimizerRun, updateOptimizerRun, pruneOptimizerRuns } from "@/lib/db/index.js";
import { buildModelsList } from "@/app/api/v1/models/route.js";
import { getDisabledModels } from "@/lib/disabledModelsDb.js";
import { generateComboPreview } from "@/lib/optimizer/comboGenerator.js";
import { resolveSortValue, sortModelIdsBySortValue } from "@/lib/optimizer/comboSort.js";
// 繁忙度慢变量：组合生成按繁忙度降权，把经常限流的模型后置。
import { buildBusynessMap } from "@/lib/optimizer/modelBusyness.js";
import { resetComboRotation } from "open-sse/services/combo.js";

// 构造当前可路由模型目录及能力映射，键为完整模型名。
async function buildCatalog() {
  // 复用 /v1/models 的连接、自定义模型和禁用过滤，不触发上游实时目录抓取。
  const models = await buildModelsList(["llm"], { skipDynamicFetch: true });
  // 排除组合自身，只保留可作为成员的具体模型。
  const concrete = models.filter((model) => model?.id && model.owned_by !== "combo");
  // 保存完整模型到能力对象的映射。
  const capabilities = {};
  // 遍历当前可用模型。
  for (const model of concrete) capabilities[model.id] = model.capabilities || {};
  // 返回模型 ID 和能力目录。
  return { ids: concrete.map((model) => model.id), capabilities };
}

// 把组合预览转成结构化生成日志，stats 里只存字段，不存中文句子。
function buildGenerationStats({ body, preview, requestedModels }) {
  return {
    tier: body.scoreTier || null,
    // 候选范围：显式模型为手动选择，useCatalog 为实时全量目录，其余按授权组合处理。
    source: Array.isArray(body.models) && body.models.length ? "selected" : body.useCatalog === true ? "catalog" : "authorized",
    targetMode: body.comboId ? "update" : "create",
    targetComboId: body.comboId || null,
    name: preview?.name || body.name || null,
    candidateCount: requestedModels.length,
    excluded: Array.isArray(preview?.excluded) ? preview.excluded.slice(0, 500) : [],
    eligibleCount: preview?.evidenceSummary?.eligibleModels ?? preview?.reasons?.length ?? 0,
    selectedModels: Array.isArray(preview?.models) ? preview.models : [],
    selectionPolicy: preview?.selectionPolicy || null,
    outcome: { status: "preview" },
  };
}

// 回写生成日志的最终写入结果；日志失败不影响组合写入。
async function finalizeGenerationRun(logRunId, stats, outcome) {
  if (!logRunId || typeof updateOptimizerRun !== "function") return;
  try {
    await updateOptimizerRun(logRunId, { stats: { ...stats, outcome } });
  } catch {
    // 生成日志只是审计信息，写入失败不阻断组合操作。
  }
}

// 生成预览或执行创建/更新。
export async function POST(request) {
  // 解析请求体。
  const body = await request.json().catch(() => ({}));
  // 读取现有组合、评估、设置和手动禁用状态。
  const [combos, assessments, settingsRow, disabled] = await Promise.all([
    getCombos(),
    getLatestOptimizerAssessments(),
    getSettings(),
    getDisabledModels().catch(() => ({})),
  ]);
  // 优化器设置。
  const settings = settingsRow.autoOptimizer;
  // 读取当前可路由目录和能力。
  const catalog = await buildCatalog();
  // 更新目标只用于校验写入和沿用软禁用名单；预览和生成范围由下方显式候选决定，不能反过来被目标现有成员限制。
  const workbenchTarget = body.comboId ? combos.find((combo) => combo.id === body.comboId) : null;
  // 自动优化授权组合成员，仅供优化器面板中未指定范围时使用。
  const authorizedComboModels = [...new Set(combos.filter((combo) => settings.comboNames.includes(combo.name)).flatMap((combo) => combo.models))];
  // “全部可路由模型”范围可用于预览、创建和更新；目录由服务端每次实时构建，
  // 后续新增供应商无需前端刷新快照即可自动纳入，避免“加了供应商就生成不到”。
  const useCatalog = body.useCatalog === true;
  // 显式候选优先；其次是实时目录；“全部可路由模型”必须压过更新目标的现有成员，
  // 否则新增供应商的模型会被旧组合成员范围挡住。
  const explicitModels = Array.isArray(body.models) && body.models.length ? body.models : null;
  const requestedModels = explicitModels
    ? explicitModels
    : useCatalog
      ? catalog.ids
      : workbenchTarget
        ? workbenchTarget.models
        : settings.comboNames?.length ? authorizedComboModels : [];
  // 没有显式范围时不扫描全部供应商，避免意外生成到未选择的模型。
  if (!requestedModels.length) return NextResponse.json({ error: "请先勾选模型或选择至少一个组合" }, { status: 400 });
  // 显式候选、“全部可路由模型”实时目录和授权集合分别形成不可越界的白名单。
  const allowedModels = explicitModels
    ? new Set(explicitModels)
    : useCatalog
      ? new Set(catalog.ids)
      : workbenchTarget
        ? new Set(workbenchTarget.models)
        : settings.comboNames?.length ? new Set(authorizedComboModels) : null;
  // 展开手动禁用映射为 provider/model 列表。
  const manuallyDisabled = Object.entries(disabled || {}).flatMap(([provider, models]) => Array.isArray(models) ? models.map((model) => `${provider}/${model}`) : []);
  // 用户在创建前手动调整过的名单必须先经过同一套范围和禁用校验，不能直接信任请求体。
  const manualSelectionProvided = Array.isArray(body.selectedModels);
  // 限制手动选择只能来自本次候选范围，并去重、清理空值。
  const manualSelection = manualSelectionProvided
    ? [...new Set(body.selectedModels.filter((model) => typeof model === "string" && requestedModels.includes(model)))]
    : null;
  // 手动勾选非空时只评估这些模型；空数组保留到写分支返回明确错误，不会回退成全量。
  const generationModels = manualSelection || requestedModels;
  // 生成预览。
  const effectiveMaxPerProvider = manualSelectionProvided ? 0 : (body.maxPerProvider ?? settings.comboMaxModelsPerProvider);
  const effectiveMaxTotalModels = manualSelectionProvided ? 0 : (body.maxTotalModels ?? settings.comboMaxTotalModels);
  // 构建候选模型的繁忙度索引（含当前活跃冷却），供生成器降权与标注。
  const busyness = buildBusynessMap(generationModels, { includeCooldown: true });
  const preview = generateComboPreview({
    // 注入繁忙度索引。
    busyness,
    // 注入模型标签映射（键 = 模型名小写，跨供应商共享）。
    modelTags: settings.modelTags || {},
    // 目标能力固定综合文本；图片/音频默认模型由适配器配置负责。
    targetCapability: "text",
    // 分数维度固定综合，不再接受图片/音频维度。
    scoreDimension: "composite",
    // 可选档位：fast(70–79)/advanced(80+)/auto(70+)，低于 70 的候选不进入组合。
    scoreTier: body.scoreTier,
    // 面板中手动编辑的模型评分覆盖评估记录和默认评分表。
    scoreOverrides: settings.modelScores,
    // 被屏蔽的供应商不参与生成，过滤在组合生成器内按供应商执行。
    shieldedProviders: settings.shieldedProviders,
    // 生成标准：只按档位过滤分数；每供应商上限和组合总上限仍可配置，手动勾选时由用户名单决定，不裁剪。
    maxPerProvider: effectiveMaxPerProvider,
    maxTotalModels: effectiveMaxTotalModels,
    models: generationModels.map((id) => ({ id, routable: catalog.ids.includes(id) })),
    assessments,
    catalogCapabilities: body.catalogCapabilities || catalog.capabilities,
    allowedModels,
    manuallyDisabled,
    // 工作台更新只软禁用目标组合自身标记的成员，不影响其他组合中的同一模型。
    comboDisabledModels: workbenchTarget?.disabledModels || [],
    // 手动名单已经确定，不再执行供应商名额裁剪；未手动选择时使用数量策略。
    extraMembers: manualSelection ? "all" : body.extraMembers,
    existingNames: combos.map((combo) => combo.name),
    name: body.name,
  });
  // 预览只读取候选，不执行写入；更新目标的额外授权在下方写分支检查。
  // 每次预览都落一条 generation 运行记录，解决刷新后组合生成日志丢失的问题。
  const generationStats = buildGenerationStats({ body, preview, requestedModels });
  let logRunId = null;
  try {
    if (typeof createOptimizerRun === "function") {
      const run = await createOptimizerRun({ type: "generation", status: "completed", summary: "组合生成预览", stats: generationStats });
      logRunId = run?.id || null;
      // 只保留最近 50 条组合生成日志。
      if (typeof pruneOptimizerRuns === "function") await pruneOptimizerRuns(50, "generation");
    }
  } catch {
    // 日志写入失败不影响预览和组合写入。
  }
  if (body.mode !== "create" && body.mode !== "update") return NextResponse.json({ preview, logRunId });
  // 更新已有组合必须明确提供 comboId、客户端携带的预期版本号，并确认差异。
  if (body.mode === "update" && (!body.comboId || body.confirmUpdate !== true || typeof body.expectedUpdatedAt !== "string" || !body.expectedUpdatedAt)) {
    return NextResponse.json({ error: "更新已有组合必须提供 comboId、expectedUpdatedAt 并确认差异" }, { status: 400 });
  }
  // 更新目标必须存在；自动优化设置不限制用户在组合工作台中明确选择的配置操作。
  const updateTarget = body.mode === "update" ? combos.find((combo) => combo.id === body.comboId) : null;
  // 不存在时返回 404。
  if (body.mode === "update" && !updateTarget) {
    return NextResponse.json({ error: "目标组合不存在" }, { status: 404 });
  }
  // 手动提交过名单但没有任何合法项时，明确拒绝，不能回退成自动生成全部候选。
  if (manualSelectionProvided && (!manualSelection.length || !preview.models.length)) {
    return NextResponse.json({ error: "勾选的模型为空、已禁用或不在本次授权范围内，请重新生成预览", preview }, { status: 400 });
  }
  // 没有候选时禁止写入空组合。
  if (!preview.models.length) return NextResponse.json({ error: "没有符合授权范围的候选模型", preview }, { status: 400 });
  // 预览中手动编辑的排序值：只接受对象，空值/非法值回退预览自身的排序值。
  const requestedSortValues = body.sortValues && typeof body.sortValues === "object" && !Array.isArray(body.sortValues) ? body.sortValues : {};
  // 预览行和候选 ID 共用的最终排序值映射。
  const sortValueMap = Object.fromEntries((preview.reasons || []).map((reason) => [reason.model, resolveSortValue(reason, requestedSortValues)]));
  // 最终保存顺序与预览一致：排序值从小到大（小=优先 → 低分模型在前），无分哨兵排最后；同分保持预览中的原始顺序。
  const orderedModels = sortModelIdsBySortValue(preview.models, sortValueMap);
  // 创建新组合时重名必须拒绝，绝不覆盖。
  if (body.mode === "create") {
    if (preview.nameError) return NextResponse.json({ error: preview.nameError, preview }, { status: 409 });
    // 创建带标记的新组合，默认使用 fallback 策略。
    const combo = await createCombo({ name: preview.name, models: orderedModels, strategy: "fallback", disabledModels: [] });
    // 用户主动创建的配置不属于自动优化动作，不写入优化器撤销队列。
    // 刷新组合调度状态。
    resetComboRotation(combo.name);
    // 回写生成日志的最终写入结果。
    await finalizeGenerationRun(body.logRunId || logRunId, generationStats, { status: "created", comboId: combo.id, comboName: combo.name });
    // 返回新组合和预览。
    return NextResponse.json({ combo, preview, logRunId: body.logRunId || logRunId });
  }
  // 已在写入前验证目标存在和用户确认标记。
  const target = updateTarget;
  // 覆盖模式用预览成员完整替换目标成员；默认模式保留目标原有但未入选的成员。
  const generatedSet = new Set(orderedModels);
  const mergedModels = body.overwrite === true
    ? [...orderedModels]
    : [...orderedModels, ...target.models.filter((model) => !generatedSet.has(model))];
  // 覆盖会删除未被重新选入的旧成员，必须要求客户端显式确认。
  if (body.overwrite === true && body.confirmUpdate !== true) {
    return NextResponse.json({ error: "覆盖组合成员必须确认更新" }, { status: 400 });
  }
  // 更新组合顺序，并要求数据库中的版本仍是客户端预览时的版本。
  const combo = await updateCombo(target.id, { models: mergedModels }, { expectedUpdatedAt: body.expectedUpdatedAt });
  // 条件更新失败说明用户或其他请求已并发修改，不能把旧计划写成成功动作。
  if (!combo || combo.conflict) return NextResponse.json({ error: "组合已被修改，请刷新差异后重试", current: combo?.current || null }, { status: 409 });
  // 用户明确保存的配置更新不进入运行时优化动作队列。
  // 刷新调度状态。
  resetComboRotation(target.name);
  // 回写生成日志的最终写入结果。
  await finalizeGenerationRun(body.logRunId || logRunId, generationStats, { status: "updated", comboId: combo.id, comboName: combo.name });
  // 返回更新结果。
  return NextResponse.json({ combo, preview, logRunId: body.logRunId || logRunId });
}
