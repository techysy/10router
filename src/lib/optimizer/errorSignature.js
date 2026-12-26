// 错误签名归一化：实现已下沉到 open-sse 引擎层，宿主层统一 re-export 避免双份漂移。
export * from "open-sse/services/errorSignature.js";
