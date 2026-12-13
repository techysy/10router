// 按需启动小样本模型能力评估。
import { NextResponse } from "next/server";
import { getSettings } from "@/lib/db/repos/settingsRepo.js";
import { getDisabledModels } from "@/lib/disabledModelsDb.js";
import { createOptimizerRun, createOptimizerAssessment, updateOptimizerRun } from "@/lib/db/index.js";
import { getLatestOptimizerAssessments } from "@/lib/db/repos/optimizerRepo.js";
import { runModelProbes, PROBE_CAPABILITIES } from "@/lib/optimizer/probes.js";
import { isModelDisabled, modelLeafName } from "@/lib/optimizer/modelIdentity.js";
import { buildModelsList } from "@/app/api/v1/models/route.js";
import { requestOptimizerProbe } from "@/sse/services/optimizerInternal.js";

// 评估任务锁，避免多个浏览器标签并发扫描。
let evaluationRunning = null;
// 占位值必须是 truthy，用于在第一个 await 之前同步锁住并发窗口。
const EVALUATION_PLACEHOLDER = Symbol("evaluating");

// 启动评估并等待当前小批量完成。
export async function POST(request) {
  // 已有评估时拒绝并发；必须在任何异步操作之前检查，避免两个并发请求同时通过。
  if (evaluationRunning) return NextResponse.json({ error: "已有评估任务正在运行" }, { status: 409 });
  // 在第一个 await 之前同步占位，防止并发启动；truthy Symbol 保证后续检查能拦截。
  evaluationRunning = EVALUATION_PLACEHOLDER;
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
    // 先得到所有实际可评估模型。
    const eligibleModels = requestedModels.filter((model) => !exclusionByModel.has(model));
    // 全量评估时保留每个供应商的模型；默认同名模型只选择一个可用供应商实测。
    const fullEvaluation = body.fullEvaluation === true;
    // 未指定能力时使用探针默认集合；非法能力由执行器过滤。
    const capabilities = Array.isArray(body.capabilities) ? body.capabilities.filter((capability) => PROBE_CAPABILITIES.includes(capability)) : PROBE_CAPABILITIES;
    // 读取最近评估，用于判断其他供应商的同名模型是否已经覆盖本次能力。
    const latestAssessments = fullEvaluation ? [] : await getLatestOptimizerAssessments().catch(() => []);
    // 建立“完整模型 ID -> 已评估能力集合”，只看本供应商自己的记录。
    const capabilitiesByModel = new Map();
    // 逐行整理历史评估。
    for (const row of latestAssessments) {
      // 忽略没有模型或能力的异常记录。
      if (!row?.model || !row.capability) continue;
      // 首次出现时创建能力集合。
      const owned = capabilitiesByModel.get(row.model) || new Set();
      // 登记能力。
      owned.add(row.capability);
      // 写回索引。
      capabilitiesByModel.set(row.model, owned);
    }
    // 建立“同名模型 -> 已覆盖能力集合”，用于跨供应商复用评估范围。
    const capabilitiesByName = new Map();
    // 汇总所有历史记录的能力；是否通过由生成器判断，这里仅避免重复探针。
    for (const row of latestAssessments) {
      // 读取小写供应商内模型名。
      const leafName = modelLeafName(row?.model);
      // 没有名称或能力时跳过。
      if (!leafName || !row.capability) continue;
      // 首次出现时创建集合。
      const owned = capabilitiesByName.get(leafName) || new Set();
      // 登记已测能力。
      owned.add(row.capability);
      // 写回索引。
      capabilitiesByName.set(leafName, owned);
    }
    // 已安排实测的同名模型集合，键为去除供应商前缀后的小写模型名。
    const scheduledNames = new Set();
    // 保存最终真正执行探针的模型。
    const models = [];
    // 逐个选择探针代表，保证请求顺序稳定。
    for (const model of eligibleModels) {
      // 读取供应商内模型名。
      const leafName = modelLeafName(model);
      // 当前模型自己已经有任意历史记录时，尊重用户的主动重新评估，不因其他供应商而跳过。
      const hasOwnHistory = (capabilitiesByModel.get(model)?.size || 0) > 0;
      // 本次请求中是否已安排同名代表。
      const scheduledHere = leafName && scheduledNames.has(leafName);
      // 历史同名记录是否覆盖本次请求的全部能力。
      const coveredByHistory = leafName && capabilities.length > 0 && capabilities.every((capability) => capabilitiesByName.get(leafName)?.has(capability));
      // 非全量模式下，本次重复或历史已完整覆盖的同名模型跳过；缺能力时仍会补测。
      if (!fullEvaluation && !hasOwnHistory && leafName && (scheduledHere || coveredByHistory)) {
        exclusionByModel.set(model, "duplicate_name_skipped");
        continue;
      }
      // 登记该名称已经安排实测。
      if (leafName) scheduledNames.add(leafName);
      // 加入实际执行列表。
      models.push(model);
    }
    // 明确记录被排除和同名跳过的请求项，便于面板提示。
    const excluded = requestedModels.filter((model) => exclusionByModel.has(model)).map((model) => ({
      model,
      reason: exclusionByModel.get(model),
      reusable: exclusionByModel.get(model) === "duplicate_name_skipped",
    }));
    // 没有实际探针时，区分“合法模型都已有同名覆盖”和“没有任何可评估模型”。
    if (!models.length) {
      // 只要存在通过范围校验、但因同名覆盖而跳过的模型，就按无需重复评估成功返回。
      const allSkippedByName = eligibleModels.length > 0 && eligibleModels.every((model) => exclusionByModel.get(model) === "duplicate_name_skipped");
      // 不创建空运行，也不调用付费探针。
      if (allSkippedByName) return NextResponse.json({ run: null, results: [], skipped: [], excluded, stoppedReason: null, allReused: true });
      // 全部禁用或不可路由仍由前端提示明确错误。
      return NextResponse.json({ error: "所选模型均已手动禁用或当前不可路由", excluded }, { status: 400 });
    }
    // 同名跳过数量用于运行摘要，避免用户误以为每个供应商都已实测。
    const reusedNameCount = excluded.filter((item) => item.reason === "duplicate_name_skipped").length;
    // 创建评估运行。
    const run = await createOptimizerRun({ type: "evaluation", status: "running", summary: `实测 ${models.length} 个模型${reusedNameCount ? `；同名复用跳过 ${reusedNameCount} 个` : ""}` });
    // 用于保存已完成结果。
    const saved = [];
    // 收集每条评估的持久化 Promise，返回前确保全部落库。
    const writes = [];
    // 创建任务锁；占位 promise 已被外层 evaluationRunning 接管。
    const probePromise = runModelProbes({
      models,
      capabilities,
      settings,
      request: requestOptimizerProbe,
      onResult: (result) => {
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
    // 释放评估锁。
    evaluationRunning = null;
  }
}
