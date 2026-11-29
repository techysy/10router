// 手机号形态账号的显示打码（2026-11-30 用户口径）：zcode-cn 这类 OAuth 账号
// 名形如 `13194973656@phone.local`，整串手机号直接亮在连接行/额度卡上。
// 只改显示——原始值保留给逻辑与编辑表单（连接比较、去重、编辑回填都用原文）。
// 非"纯数字 local part"的账号（普通邮箱、用户名）原样返回：各 provider 自己的
// 邮箱隐私口径（qoder 隐藏、qwenwork 掩码）不在这里掺和。

// 11 位 CN 手机号 → 前 3 + 6 星 + 后 2（131******56）；其余 ≥7 位数字串
// 前 3 + 补足星 + 后 2。短串不打（打完比原文还长，且识别不出账号）。
function maskDigits(digits) {
  if (digits.length < 7) return digits;
  const stars = "*".repeat(Math.max(6, digits.length - 5));
  return `${digits.slice(0, 3)}${stars}${digits.slice(-2)}`;
}

export function maskPhoneAccount(value) {
  const raw = typeof value === "string" ? value : "";
  if (!raw) return raw;
  const at = raw.indexOf("@");
  if (at <= 0) {
    return /^\d{7,}$/.test(raw) ? maskDigits(raw) : raw;
  }
  const local = raw.slice(0, at);
  if (!/^\d{7,}$/.test(local)) return raw;
  return `${maskDigits(local)}${raw.slice(at)}`;
}
