// 实时限流冷却状态与手动解除接口；只操作进程内记录，不写数据库或供应商配置。
import { NextResponse } from "next/server";
import { listProviderRateLimits, clearProviderRateLimit } from "open-sse/services/modelRateLimitCooldown.js";

// 强制动态响应，避免缓存冷却剩余秒数。
export const dynamic = "force-dynamic";

// 返回供应商维度的最近限流间隔、连续次数、冷却截止时间和剩余秒数。
export async function GET() {
  // 读取内存状态；最多返回最近 100 个供应商。
  return NextResponse.json({ rateLimits: listProviderRateLimits(), serverTime: Date.now() });
}

// 手动解除一个供应商或全部供应商的冷却，便于确认上游恢复后立即重试。
export async function DELETE(request) {
  // provider 是新参数；保留 model 兼容旧前端，两者都可传完整模型 ID。
  const { searchParams } = new URL(request.url);
  const provider = searchParams.get("provider") || searchParams.get("model") || "all";
  // 执行清除。
  const result = clearProviderRateLimit(provider);
  // 返回最新列表，前端无需额外请求即可刷新。
  return NextResponse.json({ ...result, rateLimits: listProviderRateLimits() });
}
