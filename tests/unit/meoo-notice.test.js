import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import meooRegistry from "open-sse/providers/registry/meoo.js";

const rootDir = resolve(__dirname, "../..");

const ANNOUNCEMENT = "【阿里云】Meoo个人版权益12月1日起调整：Free套餐云服务将转为7天限时体验，12月8日00:00结束后进入14天冻结期，第15天仍未订阅将删除云服务及数据库，欢迎尽早订阅享受新用户首单折扣。详情登录Meoo查看。";

describe("Meoo provider notice", () => {
  it("shows the Aliyun notice verbatim as an extra notice", () => {
    expect(meooRegistry.display?.notice?.notices).toEqual([ANNOUNCEMENT]);
    // The original project-AK hint stays on the page.
    expect(meooRegistry.display?.notice?.text).toContain("project service AK");
  });

  it("renders every notice entry in the provider detail page", () => {
    const source = readFileSync(
      resolve(rootDir, "src/app/(dashboard)/dashboard/providers/[id]/page.js"),
      "utf8",
    );
    expect(source).toContain("providerInfo.notice?.notices?.map((notice, idx) => {");
    expect(source).toContain("min-w-0 flex-1 text-xs leading-5");
    expect(source).toContain('isWarning ? "ui-alert-warning" : "ui-tone-info"');
    expect(source).toContain('isLong && !isExpanded ? "line-clamp-1" : ""');
    expect(source).toContain("{displayNotice}");
    // The original notice.text row still translates through translate().
    expect(source).toContain("translate(providerInfo.notice.text)");
  });
});
