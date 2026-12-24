"use client";

// 引入运行时翻译函数，统一处理模块命名空间。
import { translate as translateRuntime } from "@/i18n/runtime";

// 按模块命名空间创建翻译函数与模板插值函数，避免各组件重复复制同一套包装。
export function createTranslator(namespace) {
  // 固定命名空间，调用方只需传入文案 key。
  const translate = (text) => translateRuntime(text, namespace);
  // 先查词典再替换 {name} 占位符，避免动态值破坏词条命中。
  const translateTemplate = (key, values = {}) => {
    // 读取翻译后的模板文本。
    let text = translate(key);
    // 逐个替换占位符。
    Object.entries(values).forEach(([name, value]) => {
      // 将占位符替换为实际值，空值按空串处理。
      text = text.split(`{${name}}`).join(String(value ?? ""));
    });
    // 返回填充后的文本。
    return text;
  };
  // 返回一组翻译函数。
  return { translate, translateTemplate };
}
