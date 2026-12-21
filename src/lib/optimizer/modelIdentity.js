// 优化器共用的模型身份与禁用状态判断，不读取数据库，也不包含任何供应商密钥。

// 从完整模型 ID 中拆分供应商和供应商内模型名。
export function splitModelId(model) {
  // 非字符串或空值统一返回空身份，避免调用方出现 undefined。
  if (typeof model !== "string") return { provider: "", name: "" };
  // 清理模型 ID 首尾空白。
  const value = model.trim();
  // 查找第一个斜杠，兼容模型名自身包含斜杠的情况。
  const separator = value.indexOf("/");
  // 没有供应商前缀时，整个字符串都是模型名。
  if (separator <= 0 || separator === value.length - 1) return { provider: "", name: value };
  // 返回斜杠前的供应商和斜杠后的完整模型名。
  return { provider: value.slice(0, separator), name: value.slice(separator + 1) };
}

// 读取供应商内模型名；同名跨供应商复用时只比较这一部分。
export function modelLeafName(model) {
  // 返回去除供应商前缀后的名称，并统一小写以避免仅大小写不同造成重复探针。
  return splitModelId(model).name.toLowerCase();
}

// 读取模型供应商；调用方已有目录 provider 时可传入作为补充。
export function modelProviderName(model, provider = "") {
  // 优先使用目录中明确提供的供应商。
  if (typeof provider === "string" && provider.trim()) return provider.trim();
  // 否则从完整模型 ID 的前缀读取。
  return splitModelId(model).provider;
}

// 判断某个模型是否在手动禁用映射或禁用数组中。
export function isModelDisabled(disabled, model, provider = "") {
  // 空模型不可能匹配有效禁用项。
  if (typeof model !== "string" || !model.trim()) return false;
  // 清理待判断的完整模型 ID。
  const id = model.trim();
  // 拆分 ID 中的供应商和模型名。
  const identity = splitModelId(id);
  // 模型名比较统一小写：禁用表按 modelLeafName（小写）落库，而目录 ID 可能保留原始大小写，
  // 例如 ModelScope 的 Moonshot/Kimi-K3，忽略大小写才能命中禁用手写项。
  const name = identity.name.toLowerCase();
  // 目录供应商可能与 ID 前缀不同，例如使用供应商别名时。
  const providerHints = new Set([identity.provider, provider].filter(Boolean).map((key) => String(key).toLowerCase()));
  // 完整 ID 统一小写参与兜底比较。
  const idLower = id.toLowerCase();
  // 禁用表既可能是 provider -> 模型名数组，也可能直接是完整 ID 数组。
  if (Array.isArray(disabled)) {
    // 逐项比较完整 ID、供应商内模型名和带前缀形式。
    return disabled.some((entry) => {
      // 禁用项只接受非空字符串。
      if (typeof entry !== "string") return false;
      // 清理禁用项并统一小写。
      const value = entry.trim().toLowerCase();
      // 完整 ID 或供应商内模型名相同直接命中。
      if (value === idLower || value === name) return true;
      // 支持禁用项使用 provider|model 的内部别名形式。
      return [...providerHints].some((key) => value === `${key}/${name}` || value === `${key}|${name}`);
    });
  }
  // 非对象禁用数据无法继续判断。
  if (!disabled || typeof disabled !== "object") return false;
  // 遍历供应商分组，兼容数据库返回的多个供应商别名。
  for (const [key, entries] of Object.entries(disabled)) {
    // 分组键统一小写后再判断供应商归属。
    const keyLower = String(key).toLowerCase();
    // 当前分组的键必须对应模型供应商，或直接对应完整模型 ID。
    const providerMatches = providerHints.has(keyLower) || keyLower === idLower;
    // 键不匹配时，数组中仍可能保存完整模型 ID，因此继续检查完整 ID。
    for (const entry of Array.isArray(entries) ? entries : []) {
      // 跳过非字符串禁用项。
      if (typeof entry !== "string") continue;
      // 清理禁用模型名并统一小写。
      const value = entry.trim().toLowerCase();
      // 完整模型 ID 在任意分组中都直接命中。
      if (value === idLower) return true;
      // 供应商匹配时，比较供应商内模型名和两种常见完整写法。
      if (providerMatches && (value === name || value === `${keyLower}/${name}` || value === `${keyLower}|${name}`)) return true;
    }
  }
  // 所有形式均未命中时表示未禁用。
  return false;
}
