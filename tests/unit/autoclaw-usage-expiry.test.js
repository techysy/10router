import { describe, expect, it } from "vitest";
import {
  getAutoclawUsage,
  bucketByExpiry,
  expiryDayOf,
  ledgerSignedInToday,
  MAX_BUCKETS,
  __test__,
} from "../../open-sse/services/usage/autoclaw.js";
import { extractEarliestPackageExpiry, extractDisplayPackageExpiry } from "../../open-sse/services/usage/expiryExtractor.js";
import { extractConnectionBalance } from "../../open-sse/services/usage/balanceExtractor.js";

const { bucketRow } = __test__;

// 集成用例（run() 链路，getAutoclawUsage 内部用 Date.now()）的 expires_at 必须
// 动态锚定：写死 2026-11-29 深夜的一批在 11-30 起被「已过期」剔除、桶名消失
// （ae85ba95c 拆过单测层的同族炸弹，这批漏网）。锚 +08:00 日界：TODAY_END 恒为
// 今天 23:59:59（未过期、day=今天），FAR_NOON 恒为 6 天后正午 12:00——正午锚定
// 让 +103s 的同日并格永不跨日。
const beijingAnchor = (offsetDays, hour) => {
  const bj = new Date(Date.now() + 8 * 3600 * 1000);
  const base = Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate(), hour, 0, 0);
  return Math.floor((base + offsetDays * 86400 * 1000 - 8 * 3600 * 1000) / 1000);
};
const TODAY_END = beijingAnchor(0, 23) + 59 * 60 + 59;
const FAR_NOON = beijingAnchor(6, 12);

// 官方积分明细口径（2026-11-29 用户截图 + CN 号 ledgers/expiring-instances 实测）：
// 逐包到期只存在于 points/expiring-instances（wallets v2 是分类抹平数），实例
// 形状 { wallet_id, balance, effective_at, expires_at }（epoch 秒）。
const inst = (over = {}) => ({
  wallet_id: "wlt_x",
  wallet_type: "earned",
  wallet_scope: "campaign",
  balance: 10000,
  effective_at: 1795885460,
  expires_at: 1796490260,
  status: "active",
  ...over,
});

describe("autoclaw expiryDayOf", () => {
  it("reads epoch seconds / ms and ISO prefixes alike", () => {
    expect(expiryDayOf(1796490260)).toBe("2026-12-05");
    expect(expiryDayOf(1796490260000)).toBe("2026-12-05");
    expect(expiryDayOf("2026-11-29T23:59:59+08:00")).toBe("2026-11-29");
    expect(expiryDayOf(null)).toBe("");
    expect(expiryDayOf(0)).toBe("");
  });
});

describe("autoclaw bucketByExpiry", () => {
  it("merges same-day instances and keeps the earliest timestamp", () => {
    // now 必须显式冻结：默认参数 Date.now() 会让这条在 2026-12-05T17:04Z 后
    // 把三包全判「already dead」清空（同 account-session-round-robin 的
    // 2026-11-29 日期炸弹同族）。
    const now = new Date("2026-11-29T12:00:00+08:00").getTime();
    const rows = bucketByExpiry([
      inst({ expires_at: 1796490260, balance: 10000 }),
      inst({ wallet_id: "wlt_y", expires_at: 1796490363, balance: 300 }),
      inst({ wallet_id: "wlt_z", expires_at: 1796490429, balance: 200 }),
    ], MAX_BUCKETS, now);
    expect(rows).toHaveLength(1);
    expect(rows[0].balance).toBe(10500);
    expect(rows[0].packs).toBe(3);
    expect(rows[0].expireAt).toBe(new Date(1796490260 * 1000).toISOString());
    expect(rows[0].day).toBe("2026-12-05");
  });

  it("sorts by day ascending and drops expired / zero / undated instances", () => {
    const now = new Date("2026-11-29T12:00:00+08:00").getTime();
    const rows = bucketByExpiry(
      [
        inst({ expires_at: 1796490260, balance: 10000 }),
        inst({ wallet_id: "wlt_old", expires_at: 1795881599, balance: 9000 }), // 11-28 23:59+08, already past
        inst({ wallet_id: "wlt_zero", expires_at: 1796600000, balance: 0 }),
        inst({ wallet_id: "wlt_forever", expires_at: null, balance: 500 }),
        inst({ wallet_id: "wlt_far", expires_at: 1799000000, balance: 700 }),
      ],
      MAX_BUCKETS,
      now,
    );
    expect(rows.map((r) => r.day)).toEqual(["2026-12-05", "2027-01-03"]);
    expect(rows[0].balance).toBe(10000);
  });

  it("folds the far tail beyond the cap into an __overflow__ bucket", () => {
    const now = new Date("2026-11-29T12:00:00+08:00").getTime();
    const many = Array.from({ length: MAX_BUCKETS + 2 }, (_, i) =>
      inst({ wallet_id: `wlt_${i}`, expires_at: 1796490260 + i * 86400, balance: 10 }),
    );
    const rows = bucketByExpiry(many, MAX_BUCKETS, now);
    expect(rows).toHaveLength(MAX_BUCKETS + 1);
    const tail = rows[rows.length - 1];
    expect(tail.day).toBe("__overflow__");
    expect(tail.packs).toBe(2);
    expect(tail.balance).toBe(20);
  });
});

describe("autoclaw bucketRow", () => {
  it("emits a detailOnly one-shot row, never isCreditBalance", () => {
    const iso = new Date(1796490260 * 1000).toISOString();
    const row = bucketRow({ day: "2026-12-05", expireAt: iso, balance: 10500, packs: 3 });
    expect(row.name).toBe("12-05 到期 · 3 包");
    expect(row.detailOnly).toBe(true);
    expect(row.recurring).toBe(false);
    expect(row.isCreditBalance).toBeUndefined();
    expect(row.resetAt).toBe(iso);
    expect(row.total).toBe(10500);
    const single = bucketRow({ day: "2026-12-05", expireAt: iso, balance: 200, packs: 1 });
    expect(single.name).toBe("12-05 到期");
  });
});

describe("autoclaw ledgerSignedInToday", () => {
  const today = new Date("2026-11-29T10:00:00+08:00").getTime();
  it("matches the exact 每日签到 credit booked today (+08:00 date)", () => {
    const entries = [
      { mutation_type: "debit", amount: -10, description: "AutoClaw Auto模型消耗积分", metadata: { reason: "model_usage" }, occurred_at: "2026-11-29T02:43:06.044+08:00" },
      { mutation_type: "credit", amount: 200, description: "每日签到", occurred_at: "2026-11-29T01:07:09+08:00" },
      { mutation_type: "credit", amount: 300, description: "每日签到奖励", occurred_at: "2026-11-29T01:06:03+08:00" },
    ];
    expect(ledgerSignedInToday(entries, today)).toBe(true);
  });

  it("ignores the streak bonus, debits, other days and non-credit reasons", () => {
    expect(ledgerSignedInToday([
      { mutation_type: "credit", amount: 300, description: "每日签到奖励", occurred_at: "2026-11-29T01:06:03+08:00" },
    ], today)).toBe(false);
    expect(ledgerSignedInToday([
      { mutation_type: "credit", amount: 200, description: "每日签到", occurred_at: "2026-11-28T01:06:03+08:00" },
    ], today)).toBe(false);
    expect(ledgerSignedInToday([
      { mutation_type: "debit", amount: 200, description: "每日签到", occurred_at: "2026-11-29T01:06:03+08:00" },
    ], today)).toBe(false);
    expect(ledgerSignedInToday([], today)).toBe(false);
    expect(ledgerSignedInToday(null, today)).toBe(false);
  });
});

describe("autoclaw getAutoclawUsage", () => {
  const CN_ACCESS = "eyJhbGciOiJIUzI1NiJ9.eyJzb3VyY2VfaWQiOiJhZ2VudC1hdXRvY2xhdyJ9.sig";
  const walletsWith = (over = {}) => ({
    total_balance: 20486,
    wallets: [
      { public_wallet_type: "reward", display_name: "奖励积分", balance: 20486, display: true, priority: 10 },
      { public_wallet_type: "daily", display_name: "每日积分", balance: 0, display: false, priority: 20 },
    ],
    ...over,
  });

  const run = async ({ wallets = walletsWith(), expiring = { instances: [] }, tasks = [], ledgers = {} } = {}) =>
    getAutoclawUsage(
      "autoclaw-cn",
      { accessToken: CN_ACCESS, refreshToken: CN_ACCESS },
      null,
      {
        fetchImpl: async (url) => {
          const u = String(url);
          const json = (body) => ({ status: 200, text: async () => JSON.stringify(body), json: async () => body });
          if (u.includes("/wallets")) return json({ code: 0, data: wallets });
          if (u.includes("expiring-instances")) return json({ code: 0, data: expiring });
          // 新版签到卡读不到（旧端点下线/本机没登录）→ 回旧任务面
          if (u.includes("/asset-operation/api/v2/checkin/card")) return { status: 404, text: async () => "page not found", json: async () => { throw new Error("not json"); } };
          if (u.includes("autoclaw-task-list")) return json({ data: tasks });
          if (u.includes("ledgers_std")) return json({ code: 0, data: ledgers });
          throw new Error(`unexpected url ${u}`);
        },
      },
    );

  it("keeps the Balance headline + wallet detail rows", async () => {
    const out = await run();
    expect(out.plan).toBe("AutoClaw CN");
    const head = out.quotas["Balance （积分）"];
    expect(head.total).toBe(20486);
    expect(head.isCreditBalance).toBe(true);
    expect(head.summarizesDetail).toBe(true);
    expect(out.quotas["奖励积分"].detailOnly).toBe(true);
  });

  it("adds per-day expiry buckets and points the headline's expiringBatch at the earliest", async () => {
    const out = await run({
      expiring: {
        instances: [
          inst({ expires_at: TODAY_END, balance: 9396 }),
          inst({ wallet_id: "wlt_b", expires_at: FAR_NOON, balance: 10000 }),
          inst({ wallet_id: "wlt_c", expires_at: FAR_NOON + 103, balance: 300 }),
        ],
      },
    });
    const today = out.quotas[`${expiryDayOf(TODAY_END).slice(5)} 到期`];
    expect(today.total).toBe(9396);
    expect(today.detailOnly).toBe(true);
    const packed = out.quotas[`${expiryDayOf(FAR_NOON).slice(5)} 到期 · 2 包`];
    expect(packed.total).toBe(10300);
    expect(new Date(packed.resetAt).toISOString()).toBe(new Date(FAR_NOON * 1000).toISOString());
    // Buckets REPLACE the category breakdown — same money, one cut only.
    expect(out.quotas["奖励积分"]).toBeUndefined();
    // 9396 + 10300 = 19696 of 20486 → the 790 outside the window rides an
    // undated residual row so the details still sum to the headline.
    expect(out.quotas["远期积分"].total).toBe(790);
    expect(out.quotas["远期积分"].resetAt).toBeNull();
    const head = out.quotas["Balance （积分）"];
    // The headline keeps NO resetAt of its own: a settled balance has no
    // deadline, and stamping the earliest bucket date on it made the pool-bar
    // tooltip claim the whole balance dies tonight. The card's header + meta
    // countdowns read expiringBatch / the bucket rows instead.
    expect(head.resetAt).toBeNull();
    expect(head.expiringBatch).toEqual({
      remaining: 9396,
      resetAt: new Date(TODAY_END * 1000).toISOString(),
    });
  });

  it("buckets covering the full balance emit no residual row", async () => {
    const out = await run({
      wallets: walletsWith({ total_balance: 20000 }),
      expiring: {
        instances: [
          inst({ expires_at: TODAY_END, balance: 10000 }),
          inst({ wallet_id: "wlt_b", expires_at: FAR_NOON, balance: 10000 }),
        ],
      },
    });
    expect(out.quotas["远期积分"]).toBeUndefined();
  });

  it("routes the buckets through the display expiry + balance extractors", async () => {
    const out = await run({
      expiring: {
        instances: [
          inst({ expires_at: TODAY_END, balance: 9396 }),
          inst({ wallet_id: "wlt_b", expires_at: FAR_NOON, balance: 10000 }),
        ],
      },
    });
    const display = extractDisplayPackageExpiry(out);
    expect(display.expiry).toBe(new Date(TODAY_END * 1000).toISOString());
    expect(new Date(display.timestamp).toISOString()).toBe(new Date(TODAY_END * 1000).toISOString());
    // balance: headline keeps isCreditBalance so the wallet total stays the balance
    expect(extractConnectionBalance(out)).toBe(20486);
  });

  it("renders the sign-in row as a status row (checkinToday), not a 0/1 allowance", async () => {
    const out = await run({
      tasks: [{ task_id: "daily_signin", status: "completed", reward_points: 200, status_description: "已签到 1 天" }],
    });
    const row = out.quotas["每日签到"];
    expect(row.checkinToday).toBe(true);
    expect(row.streakDays).toBe(1);
    expect(row.total).toBe(0);
    expect(row.used).toBe(0);
    expect(row.detailOnly).toBe(true);
    expect(row.summarizesDetail).toBe(true);
    expect(out.autoclaw.dailySignin.done).toBe(true);
  });

  it("an unsigned day reads checkinToday:false with no 0/1 red bar", async () => {
    const out = await run({
      tasks: [{ task_id: "daily_signin", status: "incomplete", reward_points: 200 }],
      ledgers: { entries: [{ mutation_type: "debit", amount: -10, description: "消耗", occurred_at: "2026-11-29T02:00:00+08:00" }] },
    });
    const row = out.quotas["每日签到"];
    expect(row.checkinToday).toBe(false);
    expect(row.total).toBe(0);
  });

  it("a lagging task row is corrected by a fresh ledger credit (one-way)", async () => {
    // occurred_at 动态锚定「今天（北京钟）」：写死 11-29 的版本在 11-30 起不再是
    // 当日、台账兜底永远不命中（日期炸弹同族）。
    const bj = new Date(Date.now() + 8 * 3600 * 1000);
    const todayDate = `${bj.getUTCFullYear()}-${String(bj.getUTCMonth() + 1).padStart(2, "0")}-${String(bj.getUTCDate()).padStart(2, "0")}`;
    const out = await run({
      tasks: [{ task_id: "daily_signin", status: "incomplete", reward_points: 200 }],
      ledgers: { entries: [{ mutation_type: "credit", amount: 200, description: "每日签到", occurred_at: `${todayDate}T01:06:03+08:00` }] },
    });
    expect(out.quotas["每日签到"].checkinToday).toBe(true);
    expect(out.autoclaw.dailySignin.done).toBe(true);
  });

  it("a failing expiring-instances endpoint never blanks the wallet card", async () => {
    const out = await getAutoclawUsage(
      "autoclaw-cn",
      { accessToken: CN_ACCESS, refreshToken: CN_ACCESS },
      null,
      {
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.includes("expiring-instances")) return { status: 500, text: async () => "boom", json: async () => { throw new Error("boom"); } };
          if (u.includes("/wallets")) return { status: 200, text: async () => JSON.stringify({ code: 0, data: walletsWith() }), json: async () => ({ code: 0, data: walletsWith() }) };
          if (u.includes("/asset-operation/api/v2/checkin/card")) return { status: 404, text: async () => "page not found", json: async () => { throw new Error("not json"); } };
          if (u.includes("autoclaw-task-list")) return { status: 200, text: async () => JSON.stringify({ data: [] }), json: async () => ({ data: [] }) };
          throw new Error(`unexpected url ${u}`);
        },
      },
    );
    expect(out.quotas["Balance （积分）"].total).toBe(20486);
    expect(out.quotas["Balance （积分）"].expiringBatch).toBeUndefined();
    expect(Object.keys(out.quotas).some((k) => k.includes("到期"))).toBe(false);
  });

  it("missing credentials still return the re-login message", async () => {
    const out = await getAutoclawUsage("autoclaw-cn", {}, null, {});
    expect(out.message).toContain("重新登录");
    expect(out.quotas).toEqual({});
  });
});
