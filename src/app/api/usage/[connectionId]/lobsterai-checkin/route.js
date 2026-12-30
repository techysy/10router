export const dynamic = "force-dynamic";

// POST /api/usage/[connectionId]/lobsterai-checkin — 2026-12-30 已随封号风控软下架。
// 保留路由返回 410，避免旧页面或脚本静默打向上游；每日签到仍可在 CreditDaddy 中完成。
export async function POST() {
  return Response.json(
    {
      claimed: false,
      outcome: "delisted",
      message: "LobsterAI 内置签到已因封号风控下架，请改用 CreditDaddy 完成每日签到。",
    },
    { status: 410 }
  );
}
