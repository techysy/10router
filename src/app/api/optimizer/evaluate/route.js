// 按需启动小样本模型能力评估。
import { NextResponse } from "next/server";
import { getSettings } from "@/lib/db/repos/settingsRepo.js";
import { getDisabledModels } from "@/lib/disabledModelsDb.js";
import { createOptimizerRun, createOptimizerAssessment, updateOptimizerRun } from "@/lib/db/index.js";
import { runModelProbes, PROBE_CAPABILITIES } from "@/lib/optimizer/probes.js";
import { isModelDisabled } from "@/lib/optimizer/modelIdentity.js";
// 繁忙度慢变量：探针限流/超时累计繁忙，通过后衰减。
import { recordModelBusy, recordModelSuccess } from "@/lib/optimizer/modelBusyness.js";
import { buildModelsList } from "@/app/api/v1/models/route.js";
import { requestOptimizerProbe } from "@/sse/services/optimizerInternal.js";
import { startEvaluationTask, isEvaluationTaskRunning, getActiveEvaluationRunId, registerActiveEvaluationRun, unregisterActiveEvaluationRun } from "@/lib/optimizer/evaluationTasks.js";
import { listProviderRateLimits } from "open-sse/services/modelRateLimitCooldown.js";
import REGISTRY from "open-sse/providers/registry/index.js";

// 构建 alias/outputAlias → canonical provider id 映射（与冷却记录 key 一致）。
const ALIAS_TO_CANONICAL = (() => {
  const map = new Map();
  for (const entry of REGISTRY) {
    if (!entry?.id) continue;
    // canonical id 自身。
    map.set(entry.id, entry.id);
    // 所有别名也指向 canonical id。
    for (const alias of (entry.alias || [])) {
      map.set(String(alias), entry.id);
    }
  }
  return map;
})();

// 评估任务锁，避免多个浏览器标签并发扫描。
let evaluationRunning = null;
// 占位值必须是 truthy，用于在第一个 await 之前同步锁住并发窗口。
const EVALUATION_PLACEHOLDER = Symbol("evaluating");

// 启动评估并等待当前小批量完成；background 模式立即返回 runId。
export async function POST(request) {
  // 已有同步评估或后台任务时拒绝并发；必须在任何异步操作之前检查。
  if (evaluationRunning || isEvaluationTaskRunning()) {
    return NextResponse.json({ error: "已有评估任务正在运行", runId: getActiveEvaluationRunId() }, { status: 409 });
  }
  // 在第一个 await 之前同步占位，防止并发启动；truthy Symbol 保证后续检查能拦截。
  evaluationRunning = EVALUATION_PLACEHOLDER;
  // 记录同步评估的 runId，供中断对账识别“本进程仍在执行”。
  let syncRunId = null;
  // 用 try/finally 保证失败也释放锁。
  try {
    // 解析模型和能力选择。
    const body = await request.json().catch(() => ({}));
    // 规范化模型列表。
    const requestedModels = [...new Set((Array.isArray(body.models) ? body.models : []).filter((model) => typeof model === "string").map((model) => model.trim()).filter(Boolean))];
    // 至少选择一个模型。
    if (!requestedModels.length) return NextResponse.json({ error: "请至少选择一个模型" }, { status: 400 });
    // 读取设置和手动禁用列表。
    const settings = (await getSettings()).autoOptimizer;
    const disabled = await getDisabledModels().catch(() => ({}));
    // 服务端重新读取可路由目录，防止绕过面板对不存在或已停用模型发起计费请求。
    const catalog = await buildModelsList(["llm"], { skipDynamicFetch: true }).catch(() => []);
    // 组合名不能作为单模型探针成员。
    const routable = new Set(catalog.filter((model) => model?.id && model.owned_by !== "combo").map((model) => model.id));
    // 记录每个请求模型的排除原因，禁用状态同时识别供应商别名和完整 ID。
    const exclusionByModel = new Map();
    // 逐个检查请求项，避免过滤后无法区分禁用与不可路由。
    for (const model of requestedModels) {
      // 手动禁用的模型不产生计费请求。
      if (isModelDisabled(disabled, model)) exclusionByModel.set(model, "manually_disabled");
      // 不存在或当前不可路由的模型同样排除。
      else if (!routable.has(model)) exclusionByModel.set(model, "not_routable");
    }
    // 先得到所有实际可评估模型；只评估用户勾选的模型，不做同名跳过或隐式全量扫描。
    const models = requestedModels.filter((model) => !exclusionByModel.has(model));
    // 未指定能力时使用探针默认集合；非法能力由执行器过滤。
    const capabilities = Array.isArray(body.capabilities) ? body.capabilities.filter((capability) => PROBE_CAPABILITIES.includes(capability)) : PROBE_CAPABILITIES;
    // 全部探测可显式放宽单次模型上限，服务端仍夹取到 200，避免无限批量。
    const requestedMaxModels = Number(body.maxModels);
    const probeSettings = Number.isFinite(requestedMaxModels) && requestedMaxModels > 0
      ? { ...settings, probeMaxModelsPerRun: Math.min(200, Math.floor(requestedMaxModels)) }
      : settings;
    // 明确记录被排除的请求项，便于面板提示。
    const excluded = requestedModels.filter((model) => exclusionByModel.has(model)).map((model) => ({
      model,
      reason: exclusionByModel.get(model),
      reusable: false,
    }));
    // 没有可评估模型时由前端提示明确错误。
    if (!models.length) {
      return NextResponse.json({ error: "所选模型均已手动禁用或当前不可路由", excluded }, { status: 400 });
    }
    // 可达性探针默认跳过当前处于限流冷却中的供应商；只有请求显式传 false 才强制探测。
    // 旧存档里可能持久化过 false，这里不再把它当作“显式关闭”，避免升级后仍重复测限流模型。
    const skipCooldownProviders = body.skipCooldownProviders === false ? false : true;
    // 冷却跳过的最终开关。
    const effectiveSkip = skipCooldownProviders;
    // 计算活跃冷却供应商集合（仅在开启时查询）。
    let activeCoolingProviders = [];
    let modelProviderMap = new Map();
    if (effectiveSkip) {
      // 查询当前进程内处于冷却期的供应商。
      const rateLimits = listProviderRateLimits();
      activeCoolingProviders = rateLimits
        .filter((entry) => entry.active)
        .map((entry) => entry.provider);
      // 从可路由目录构建 modelId → provider 映射。
      // buildModelsList 的 emit 不设置 model.provider，只有 id/owned_by；
      // owned_by 可能是 alias 或 outputAlias，必须归一化为 canonical registry id
      // 才能和冷却记录的 provider key 精确匹配。
      for (const model of catalog) {
        if (!model?.id) continue;
        const raw = model.provider || model.owned_by || "";
        const canonical = raw ? (ALIAS_TO_CANONICAL.get(raw) || raw) : "";
        modelProviderMap.set(model.id, canonical);
      }
    }
    // 全部评估：启动服务端后台任务并立即返回 runId，页面切换/刷新不影响执行。
    if (body.background === true || body.mode === "all") {
      const started = await startEvaluationTask({
        models,
        capabilities,
        settings,
        concurrency: body.concurrency,
        retries: body.retries,
        skipProviders: activeCoolingProviders,
        modelProviderOf: modelProviderMap.size > 0 ? (modelId) => modelProviderMap.get(modelId) || "" : null,
      });
      if (started.conflict) {
        return NextResponse.json({ error: "已有评估任务正在运行", runId: started.runId || getActiveEvaluationRunId() }, { status: 409 });
      }
      return NextResponse.json({ runId: started.runId, run: started.run, total: started.total, status: "running", excluded, skippedProviders: activeCoolingProviders.length }, { status: 202 });
    }
    // 创建评估运行，摘要只统计用户勾选并实际执行的数量。
    const run = await createOptimizerRun({ type: "evaluation", status: "running", summary: `实测 ${models.length} 个模型` });
    // 标记本进程正在执行，避免中断对账把同步评估误判为遗留。
    syncRunId = run.id;
    registerActiveEvaluationRun(run.id);
    // 用于保存已完成结果。
    const saved = [];
    // 收集每条评估的持久化 Promise，返回前确保全部落库。
    const writes = [];
    // 创建任务锁；占位 promise 已被外层 evaluationRunning 接管。
    const probePromise = runModelProbes({
      models,
      capabilities,
      settings: probeSettings,
      // 全部探测可显式提高并发和瞬时错误重试；单探测不传时仍为串行。
      concurrency: body.concurrency,
      retries: body.retries,
      // 跳过当前冷却中的供应商模型。
      skipProviders: activeCoolingProviders,
      modelProviderOf: modelProviderMap.size > 0 ? (modelId) => modelProviderMap.get(modelId) || "" : null,
      request: requestOptimizerProbe,
      onResult: (result) => {
        // 探针结果同步更新繁忙度：限流/超时记为繁忙，通过则衰减。
        try {
          // 通过视为模型恢复，衰减繁忙分。
          if (result.status === "pass") recordModelSuccess(result.model);
          // 限流视为繁忙信号。
          else if (result.status === "rate_limited") recordModelBusy(result.model, { source: "probe", category: "short_rate_limit", status: 429 });
          // 超时或传输错误视为轻度繁忙信号。
          else if (result.status === "timeout" || result.errorCategory === "transport") recordModelBusy(result.model, { source: "probe", category: result.errorCategory || "timeout", status: 0 });
        } catch {
          // 繁忙度记录失败不影响探针保存。
        }
        // 每条结果独立持久化，避免中途限流丢失。
        const write = createOptimizerAssessment({ runId: run.id, ...result })
          .then((assessment) => saved.push(assessment))
          .catch((error) => ({ error: error?.message || "评估结果保存失败" }));
        // 保存写入任务供结束阶段统一等待。
        writes.push(write);
      },
    }).then(async (result) => {
      // 等待所有单条写入完成，避免响应早于数据库提交。
      const writeResults = await Promise.all(writes);
      // 收集非敏感的写入失败信息。
      const writeErrors = writeResults.filter((item) => item?.error).map((item) => item.error);
      // 更新运行摘要和状态。
      const completed = await updateOptimizerRun(run.id, {
        status: "completed",
        finishedAt: new Date().toISOString(),
        summary: `完成 ${result.results.length} 项探针；跳过 ${result.skipped.length} 个模型${result.stoppedReason ? `；${result.stoppedReason}` : ""}`,
        stats: { resultCount: result.results.length, skipped: result.skipped, excluded, stoppedReason: result.stoppedReason, writeErrors },
      });
      // 返回运行和结果。
      return { run: completed, results: saved, skipped: result.skipped, excluded, stoppedReason: result.stoppedReason, writeErrors };
    }).catch(async (error) => {
      // 记录评估失败。
      await updateOptimizerRun(run.id, { status: "failed", finishedAt: new Date().toISOString(), error: error?.message || "评估失败" });
      throw error;
    });
    // 替换占位为真实 promise，finally 里统一释放。
    evaluationRunning = probePromise;
    const result = await probePromise;
    return NextResponse.json(result);
  } catch (error) {
    return NextResponse.json({ error: error?.message || "评估失败" }, { status: 500 });
  } finally {
    // 释放评估锁，并注销本进程的活动 run。
    unregisterActiveEvaluationRun(syncRunId);
    evaluationRunning = null;
  }
}

// 查询当前后台评估任务状态，供前端进入页面时恢复。
export async function GET() {
  return NextResponse.json({ running: isEvaluationTaskRunning(), runId: getActiveEvaluationRunId() });
}
