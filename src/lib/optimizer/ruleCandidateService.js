// 规则候选确认服务：用户勾选候选后 upsertRule 入库，或驳回候选（Phase 3.6 服务层）。
import { getRuleCandidate, updateRuleCandidateStatus } from "./analysisJobRepository.js";
import { upsertRule } from "./ruleRepository.js";
import { gradeRuleActivation } from "./replayVerifier.js";

// avoid 类自动规则默认分段衰减配置：每 6h ×0.5，3 步归零归档。
const AVOID_DECAY = Object.freeze({ intervalMs: 6 * 60 * 60 * 1000, factor: 0.5, maxSteps: 3 });

// avoid 类最大 TTL：7 天。
const AVOID_MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// 确认候选并写入规则表；exclude 类人工确认后由 pending_review 转为 active。
export async function approveRuleCandidate(candidateId, options = {}) {
  // 读取候选记录。
  const candidate = await getRuleCandidate(candidateId);
  // 不存在返回失败。
  if (!candidate) return { ok: false, reason: "not_found" };
  // 已确认时幂等返回。
  if (candidate.status === "approved") return { ok: true, alreadyApproved: true, candidate };
  // 仅 pending 候选允许确认。
  if (candidate.status !== "pending") return { ok: false, reason: "not_confirmable", candidate };
  // 使用回放分级结果；缺失时按动作默认分级。
  const grading = candidate.replay?.gradingStatus ? { status: candidate.replay.gradingStatus, ttlMs: candidate.replay.gradingTtlMs } : gradeRuleActivation(candidate.action);
  // 人工确认通过：pending_review 转为 active。
  const status = grading.status === "pending_review" ? "active" : grading.status;
  // 写入规则表（ruleKey 幂等）。
  const upsert = await upsertRule({
    provider: candidate.provider,
    category: candidate.category,
    action: candidate.action,
    matchJson: candidate.match || {},
    extractJson: candidate.extract || {},
    decayJson: candidate.action === "avoid" ? AVOID_DECAY : null,
    ttlMs: grading.ttlMs ?? null,
    maxTtlMs: candidate.action === "avoid" ? AVOID_MAX_TTL_MS : null,
    source: candidate.source || "auto",
    namespace: "auto",
    confidence: candidate.confidence,
    status,
    evidenceJson: { candidateId: candidate.candidateId, jobId: candidate.jobId },
    now: options.now,
  });
  // 写入失败（如归档冷却期）保留候选待处理。
  if (!upsert.ok) return { ok: false, reason: upsert.reason, candidate };
  // 标记候选已确认。
  await updateRuleCandidateStatus(candidateId, "approved");
  // 返回规则与操作类型。
  return { ok: true, rule: upsert.rule, action: upsert.action };
}

// 驳回候选，不写入规则表。
export async function rejectRuleCandidate(candidateId) {
  // 更新候选状态为 rejected。
  const candidate = await updateRuleCandidateStatus(candidateId, "rejected");
  // 返回结果。
  return { ok: true, candidate };
}
