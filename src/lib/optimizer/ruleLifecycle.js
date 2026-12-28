// 规则生命周期状态机只读视图：状态列表、到达时间与允许迁移说明（纯函数，便于单测与 UI 展示）。

// 状态顺序：待审核 → 生效 → 衰减 → 已归档。
export const RULE_LIFECYCLE_STATES = Object.freeze(["pending_review", "active", "decaying", "archived"]);

// 允许的迁移关系与触发条件。
export const RULE_LIFECYCLE_TRANSITIONS = Object.freeze({
  // 待审核规则：人工通过转 active，驳回/归档转 archived。
  pending_review: [{ to: "active", trigger: "approved" }, { to: "archived", trigger: "archived" }],
  // 生效规则：进入衰减或直接归档。
  active: [{ to: "decaying", trigger: "decayed" }, { to: "archived", trigger: "archived" }],
  // 衰减规则：继续衰减或耗尽归档。
  decaying: [{ to: "archived", trigger: "archived" }],
  // 已归档不可自动迁出（7 天冷却期后才允许同 ruleKey 重建）。
  archived: [],
});

// 状态先后顺序：用于把更后面的当前状态视为已经历过前面的状态。
const RULED_STATE_AFTER = Object.freeze({
  pending_review: ["active", "decaying", "archived"],
  active: ["decaying", "archived"],
  decaying: ["archived"],
  archived: [],
});

// 根据规则字段与生命周期事件构造只读状态机视图。
export function buildRuleLifecycleView(rule = {}, events = []) {
  // 事件列表按时间升序排列（输入可能为倒序）。
  const ordered = [...(Array.isArray(events) ? events : [])].sort((left, right) => String(left.createdAt || "").localeCompare(String(right.createdAt || "")));
  // 各状态到达时间表。
  const reachedAt = {};
  // 创建事件对应初始状态。
  const createdEvent = ordered.find((event) => event.eventType === "created");
  if (createdEvent?.createdAt) reachedAt.pending_review = reachedAt.pending_review || createdEvent.createdAt;
  // 生效状态到达时间：规则字段或审核通过/创建事件。
  const approvedEvent = ordered.find((event) => event.eventType === "approved");
  if (rule.activatedAt) reachedAt.active = rule.activatedAt;
  else if (approvedEvent?.createdAt) reachedAt.active = approvedEvent.createdAt;
  else if (createdEvent?.createdAt && rule.status !== "pending_review") reachedAt.active = rule.createdAt || createdEvent.createdAt;
  // 衰减状态到达时间：最近一次衰减事件。
  const decayedEvent = [...ordered].reverse().find((event) => event.eventType === "decayed");
  if (decayedEvent?.createdAt) reachedAt.decaying = decayedEvent.createdAt;
  // 归档状态到达时间。
  const archivedEvent = ordered.find((event) => event.eventType === "archived");
  if (rule.archivedAt) reachedAt.archived = rule.archivedAt;
  else if (archivedEvent?.createdAt) reachedAt.archived = archivedEvent.createdAt;
  // 当前状态，非法值回退到 unknown。
  const current = RULE_LIFECYCLE_STATES.includes(rule.status) ? rule.status : "unknown";
  // 构造状态节点列表。
  const states = RULE_LIFECYCLE_STATES.map((state) => ({
    state,
    current: state === current,
    reached: state === current || Boolean(reachedAt[state]) || (RULED_STATE_AFTER[state] && RULED_STATE_AFTER[state].includes(current)),
    timestamp: reachedAt[state] || null,
  }));
  // 返回只读视图。
  return {
    current,
    states,
    transitions: RULE_LIFECYCLE_TRANSITIONS[current] || [],
    eventCount: ordered.length,
    lastEventAt: ordered.length ? ordered[ordered.length - 1].createdAt || null : null,
    orderedEvents: ordered,
  };
}
