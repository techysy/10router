import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import xiaohuanxiongRegistry from "open-sse/providers/registry/xiaohuanxiong.js";

const rootDir = resolve(__dirname, "../..");

describe("Xiaohuanxiong risk announcement notice", () => {
  it("declares the 2026-12-27 official enforcement announcement in display.notice.notices", () => {
    const notices = xiaohuanxiongRegistry.display?.notice?.notices;
    expect(Array.isArray(notices)).toBe(true);
    expect(notices.length).toBeGreaterThanOrEqual(1);

    const text = notices[0];
    expect(text).toContain("关于开展违规账号专项治理的公告");
    expect(text).toContain("2026-12-27 23:16:10");
    expect(text).toContain("账号共享及异常登录");
    expect(text).toContain("异常高频使用");
    expect(text).toContain("恶意获取平台资源");
    expect(text).toContain("严禁通过未经官方授权的第三方平台、接口或工具访问、调用商汤小浣熊服务");
    expect(text).toContain("桌面端");
    expect(text).toContain("手机 App");
    expect(text).toContain("微信小程序");
    expect(text).toContain("网页版");
    expect(text).toContain("限制使用或封禁");
    expect(text).toContain("自动化脚本批量发送的重复申诉邮件不予受理");
  });

  it("preserves the existing login/quota notice.text and its Chinese translations", () => {
    const noticeKey = xiaohuanxiongRegistry.display?.notice?.text;
    expect(noticeKey).toContain("微信扫码登录（小浣熊小程序内确认）");
    expect(noticeKey).toContain("配额跟踪器显示积分余额与任务进度");

    for (const locale of ["zh-CN", "zh-TW"]) {
      const dict = JSON.parse(
        readFileSync(resolve(rootDir, `public/i18n/literals/${locale}.json`), "utf8"),
      );
      expect(dict[noticeKey], `${locale} dictionary entry`).toBeTruthy();
    }
  });

  it("collapses long notice.notices entries by default with a more/collapse toggle on the provider page", () => {
    const pageSrc = readFileSync(
      resolve(rootDir, "src/app/(dashboard)/dashboard/providers/[id]/page.js"),
      "utf8",
    );
    expect(pageSrc).toContain("expandedNotices");
    expect(pageSrc).toContain('isLong && !isExpanded ? "line-clamp-1" : ""');
    expect(pageSrc).toContain('aria-expanded={isExpanded}');
    expect(pageSrc).toContain('translate("Collapse")');
    expect(pageSrc).toContain('translate("more")');
  });
});
