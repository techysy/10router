import { describe, it, expect } from "vitest";

import { maskPhoneAccount } from "../../src/shared/utils/maskPhone.js";

describe("maskPhoneAccount 手机号账号显示打码", () => {
  it("11 位手机号 @phone.local → 前 3 + 6 星 + 后 2（用户口径 131******56）", () => {
    expect(maskPhoneAccount("13194973656@phone.local")).toBe("131******56@phone.local");
  });

  it("裸手机号同样打码", () => {
    expect(maskPhoneAccount("13194973656")).toBe("131******56");
  });

  it("其他长度数字串补足星号（前 3 后 2 不变）", () => {
    expect(maskPhoneAccount("138001380001@phone.local")).toBe("138*******01@phone.local");
    expect(maskPhoneAccount("1234567@example.com")).toBe("123******67@example.com");
  });

  it("短数字串不打（打完比原文还长）", () => {
    expect(maskPhoneAccount("123456@example.com")).toBe("123456@example.com");
    expect(maskPhoneAccount("12345")).toBe("12345");
  });

  it("非数字 local part（普通邮箱/用户名）原样返回", () => {
    expect(maskPhoneAccount("techysy@gmail.com")).toBe("techysy@gmail.com");
    expect(maskPhoneAccount("user_123@xiaomi.com")).toBe("user_123@xiaomi.com");
    expect(maskPhoneAccount("YangYu")).toBe("YangYu");
  });

  it("空值/非字符串安全返回", () => {
    expect(maskPhoneAccount("")).toBe("");
    expect(maskPhoneAccount(null)).toBe("");
    expect(maskPhoneAccount(undefined)).toBe("");
    expect(maskPhoneAccount(123)).toBe("");
  });

  it("纯显示函数：不动 @ 前含分隔符的账号形状", () => {
    expect(maskPhoneAccount("mi-12345678@oa")).toBe("mi-12345678@oa");
  });
});
