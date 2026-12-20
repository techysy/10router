"use client";

import { DEFAULT_LOCALE, LOCALE_COOKIE, normalizeLocale } from "./config";

let translationMap = {};
// 优化器等新模块使用独立词典，避免把模块词条写入全局语言包。
let optimizerTranslationMap = {};
// 模型工具使用独立词典，不从 optimizer 回退。
let modelToolsTranslationMap = {};
let currentLocale = DEFAULT_LOCALE;
let reloadCallbacks = [];

// Read locale from cookie
function getLocaleFromCookie() {
  if (typeof document === "undefined") return DEFAULT_LOCALE;
  const cookie = document.cookie
    .split(";")
    .find((c) => c.trim().startsWith(`${LOCALE_COOKIE}=`));
  const value = cookie ? decodeURIComponent(cookie.split("=")[1]) : DEFAULT_LOCALE;
  return normalizeLocale(value);
}

// Load translation map
async function loadTranslations(locale) {
  if (locale === "en") {
    translationMap = {};
    return;
  }
  
  try {
    const response = await fetch(`/i18n/literals/${locale}.json`);
    translationMap = await response.json();
  } catch (err) {
    console.error("Failed to load translations:", err);
    translationMap = {};
  }
}

// 加载优化器独立语言包；文件不存在时安全回退公共词典。
function loadOptimizerTranslations(locale) {
  // 英文是源语言，不需要词典。
  if (locale === "en") {
    optimizerTranslationMap = {};
    return Promise.resolve();
  }
  return fetch(`/i18n/optimizer/${locale}.json`, { cache: "no-store" })
    .then((response) => {
      // 404 或其他失败都按空词典处理，不影响全局翻译。
      if (!response.ok) return {};
      return response.json();
    })
    .then((data) => {
      optimizerTranslationMap = data && typeof data === "object" ? data : {};
    })
    .catch((error) => {
      console.error("Failed to load optimizer translations:", error);
      optimizerTranslationMap = {};
    });
}

// 加载模型工具独立语言包；文件不存在时安全回退公共词典。
function loadModelToolsTranslations(locale) {
  // 英文是源语言，不需要词典。
  if (locale === "en") {
    modelToolsTranslationMap = {};
    return Promise.resolve();
  }
  return fetch(`/i18n/model-tools/${locale}.json`)
    .then((response) => {
      // 404 或其他失败都按空词典处理。
      if (!response.ok) return {};
      return response.json();
    })
    .then((data) => {
      modelToolsTranslationMap = data && typeof data === "object" ? data : {};
    })
    .catch((error) => {
      console.error("Failed to load model-tools translations:", error);
      modelToolsTranslationMap = {};
    });
}

// Translate text；namespace 为 "optimizer" / "model-tools" 时优先读取模块独立词典。
export function translate(text, namespace = "common") {
  if (!text || typeof text !== "string") return text;
  const trimmed = text.trim();
  if (!trimmed) return text;
  if (currentLocale === "en") return text;
  if (namespace === "optimizer") {
    // 模块词典缺少该词条，或历史生成时把英文原样写成译文时，继续回退公共词典；
    // 否则“词典存在但值等于英文”会永久挡住后续补充的翻译。
    const optimized = optimizerTranslationMap[trimmed];
    if (optimized && optimized !== trimmed) return optimized;
    return translationMap[trimmed] || text;
  }
  if (namespace === "model-tools") {
    // 模型工具只回退公共词典，不依赖 optimizer，保证模块真正独立。
    const localized = modelToolsTranslationMap[trimmed];
    if (localized && localized !== trimmed) return localized;
    return translationMap[trimmed] || text;
  }
  return translationMap[trimmed] || text;
}

// Get current locale - exported for use in components
export function getCurrentLocale() {
  return currentLocale;
}

// Register callback for locale changes
export function onLocaleChange(callback) {
  reloadCallbacks.push(callback);
  return () => {
    reloadCallbacks = reloadCallbacks.filter(cb => cb !== callback);
  };
}

// Process text node
function processTextNode(node) {
  if (!node.nodeValue || !node.nodeValue.trim()) return;

  // Skip if parent is script, style, code, or structural elements
  const parent = node.parentElement;
  if (!parent) return;

  // Skip if parent or any ancestor has data-i18n-skip attribute
  let element = parent;
  while (element) {
    if (element.hasAttribute && element.hasAttribute('data-i18n-skip')) {
      return;
    }
    element = element.parentElement;
  }

  const tagName = parent.tagName?.toLowerCase();

  // Skip elements that don't allow text nodes
  const skipTags = [
    "script", "style", "code", "pre",
    "colgroup", "table", "thead", "tbody", "tfoot", "tr",
    "select", "datalist", "optgroup"
  ];

  if (skipTags.includes(tagName)) return;

  // React owns these nodes and may rewrite nodeValue in place at any time
  // (it never fires a childList mutation for that). If the current text
  // differs from what we last applied, the framework changed it — adopt it
  // as the new original instead of reverting it to a stale one.
  if (node._i18nApplied !== undefined && node.nodeValue !== node._i18nApplied) {
    node._originalText = node.nodeValue;
  }

  // Store original text if not already stored
  if (!node._originalText) {
    node._originalText = node.nodeValue;
  }

  // Use original text for translation
  const original = node._originalText;
  const translated = translate(original);

  // Only update if different to avoid unnecessary DOM mutations
  if (translated !== node.nodeValue) {
    node.nodeValue = translated;
  }
  node._i18nApplied = translated;
}

// Process all text nodes in element.
// NOTE: the walker is SHOW_TEXT only — attributes (placeholder/title/aria-label/…)
// are NOT scanned. Any translatable attribute must call translate() explicitly in JSX
// (e.g. placeholder={translate("Message AI")}); RuntimeI18nProvider's locale-tick
// re-render will re-evaluate it on switch. See issue #154.
function processElement(element) {
  if (!element) return;
  
  const walker = document.createTreeWalker(
    element,
    NodeFilter.SHOW_TEXT,
    null,
    false
  );
  
  let node;
  const nodesToProcess = [];
  
  // Collect all nodes first to avoid live collection issues
  while ((node = walker.nextNode())) {
    nodesToProcess.push(node);
  }
  
  // Process collected nodes
  nodesToProcess.forEach(processTextNode);
}

// Initialize runtime i18n
export async function initRuntimeI18n() {
  if (typeof window === "undefined") return;
  
  currentLocale = getLocaleFromCookie();
  await loadTranslations(currentLocale);
  await loadOptimizerTranslations(currentLocale);
  await loadModelToolsTranslations(currentLocale);

  // Process existing DOM
  processElement(document.body);
  
  // Watch for new nodes AND in-place text changes. characterData matters:
  // React rewrites text nodes in place (e.g. toggling a table between cost
  // and token values) without any childList mutation, so without this those
  // updates were invisible and later child-list passes reverted them.
  const observer = new MutationObserver((mutations) => {
    mutations.forEach((mutation) => {
      if (mutation.type === "characterData") {
        processTextNode(mutation.target);
        return;
      }
      mutation.addedNodes.forEach((node) => {
        if (node.nodeType === Node.ELEMENT_NODE) {
          processElement(node);
        } else if (node.nodeType === Node.TEXT_NODE) {
          processTextNode(node);
        }
      });
    });
  });

  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
  });
}

// Reload translations when locale changes
export async function reloadTranslations() {
  currentLocale = getLocaleFromCookie();
  await loadTranslations(currentLocale);
  await loadOptimizerTranslations(currentLocale);
  await loadModelToolsTranslations(currentLocale);

  // Notify all registered callbacks
  reloadCallbacks.forEach(callback => callback());
  
  // Re-process entire DOM (will use stored original text)
  processElement(document.body);
}
