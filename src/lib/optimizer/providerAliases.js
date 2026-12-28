// 宿主层的 canonicalProviderId / canonicalModelIdentity / modelMatchesReference
// 直接 re-export 引擎白名单版本（open-sse/services/optimizerProviderAliases.js），
// 不再自己从 registry 独立构建——评审 P2-8 指出两份实现会漂移，这里消除重复。
export { canonicalProviderId, canonicalModelIdentity, modelMatchesReference } from "open-sse/services/optimizerProviderAliases.js";
