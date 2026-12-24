"use client";

// 引入模块命名空间翻译工厂。
import { createTranslator } from "@/i18n/createTranslator";

// 模型工具独立词典：未命中时回退公共词典，不回退 optimizer。
const translator = createTranslator("model-tools");

// 导出翻译函数供同目录子组件复用。
export const { translate, translateTemplate } = translator;
