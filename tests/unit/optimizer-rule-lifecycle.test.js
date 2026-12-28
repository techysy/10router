// 验证规则生命周期只读状态机视图与 traceId 时间线路由参数校验。
import { describe, expect, it } from "vitest";
import { buildRuleLifecycleView, RULE_LIFECYCLE_STATES, RULE_LIFECYCLE_TRANSITIONS } from "@/lib/optimizer/ruleLifecycle.js";
import { GET as traceGet } from "../../src/app/api/optimizer/rules/trace/route.js";
import { GET as tracesGet } from "../../src/app/api/optimizer/rules/traces/route.js";
import { beginTrace, clearTraces, finishTrace, record } from "../../open-sse/services/prefilterTrace.js";

describe("ruleLifecycle.buildRuleLifecycleView", () => {
  it("状态与迁移表覆盖 pending_review/active/decaying/archived", () => {
    expect(RULE_LIFECYCLE_STATES).toEqual(["pending_review", "active", "decaying", "archived"]);
    expect(RULE_LIFECYCLE_TRANSITIONS.pending_review.map((item) => item.to)).toEqual(["active", "archived"]);
    expect(RULE_LIFECYCLE_TRANSITIONS.active.map((item) => item.to)).toEqual(["decaying", "archived"]);
    expect(RULE_LIFECYCLE_TRANSITIONS.decaying.map((item) => item.to)).toEqual(["archived"]);
    expect(RULE_LIFECYCLE_TRANSITIONS.archived).toEqual([]);
  });

  it("待审核规则只到达 pending_review，允许通过或归档", () => {
    const view = buildRuleLifecycleView({ status: "pending_review", createdAt: "2026-12-17T00:00:00.000Z" }, [{ eventType: "created", createdAt: "2026-12-17T00:00:00.000Z" }]);
    expect(view.current).toBe("pending_review");
    expect(view.states.find((item) => item.state === "pending_review")).toMatchObject({ current: true, reached: true, timestamp: "2026-12-17T00:00:00.000Z" });
    expect(view.states.find((item) => item.state === "archived").reached).toBe(false);
    expect(view.transitions.map((item) => item.trigger)).toEqual(["approved", "archived"]);
  });

  it("审核通过后 active 为当前状态，前面状态视为已到达", () => {
    const view = buildRuleLifecycleView(
      { status: "active", createdAt: "2026-12-17T00:00:00.000Z", activatedAt: "2026-12-17T00:05:00.000Z" },
      [{ eventType: "created", createdAt: "2026-12-17T00:00:00.000Z" }, { eventType: "approved", createdAt: "2026-12-17T00:05:00.000Z" }],
    );
    expect(view.current).toBe("active");
    expect(view.states.find((item) => item.state === "active")).toMatchObject({ current: true, reached: true, timestamp: "2026-12-17T00:05:00.000Z" });
    expect(view.states.find((item) => item.state === "pending_review").reached).toBe(true);
    expect(view.states.find((item) => item.state === "decaying").reached).toBe(false);
  });

  it("衰减与归档事件驱动时间与当前状态", () => {
    const decayed = buildRuleLifecycleView(
      { status: "decaying", createdAt: "2026-12-17T00:00:00.000Z" },
      [{ eventType: "created", createdAt: "2026-12-17T00:00:00.000Z" }, { eventType: "decayed", createdAt: "2026-12-17T06:00:00.000Z" }],
    );
    expect(decayed.current).toBe("decaying");
    expect(decayed.states.find((item) => item.state === "decaying").timestamp).toBe("2026-12-17T06:00:00.000Z");
    expect(decayed.transitions.map((item) => item.to)).toEqual(["archived"]);

    const archived = buildRuleLifecycleView(
      { status: "archived", archivedAt: "2026-12-17T18:00:00.000Z" },
      [{ eventType: "created", createdAt: "2026-12-17T00:00:00.000Z" }, { eventType: "archived", createdAt: "2026-12-17T18:00:00.000Z" }],
    );
    expect(archived.current).toBe("archived");
    expect(archived.states.find((item) => item.state === "archived")).toMatchObject({ current: true, reached: true, timestamp: "2026-12-17T18:00:00.000Z" });
    expect(archived.states.find((item) => item.state === "decaying").reached).toBe(true);
    expect(archived.transitions).toEqual([]);
    expect(archived.lastEventAt).toBe("2026-12-17T18:00:00.000Z");
  });
});

describe("api /api/optimizer/rules/trace", () => {
  it("缺少 traceId 返回 400", async () => {
    const response = await traceGet({ url: "http://localhost/api/optimizer/rules/trace" });
    const data = await response.json();
    expect(response.status).toBe(400);
    expect(data.error).toContain("traceId");
  });

  it("最近请求列表只读返回 prefilterTrace 摘要", async () => {
    clearTraces();
    // 构造一条已完成的请求追踪。
    const traceId = beginTrace({ comboName: "main", kind: "llm" });
    record(traceId, { candidateCount: 5, availableCount: 3, finalModel: "p/a" });
    finishTrace(traceId, { outcome: "served", finalStatus: 200, finalModel: "p/a" });
    const response = await tracesGet({ url: "http://localhost/api/optimizer/rules/traces?limit=50" });
    const data = await response.json();
    expect(response.status).toBe(200);
    expect(data.traces[0]).toMatchObject({ id: traceId, comboName: "main", candidateCount: 5, availableCount: 3, outcome: "served", finalModel: "p/a" });
    clearTraces();
  });
});
