# OPT-001 自动优化模块开发计划

> 优先级：P1（能显著减少限流等待和无效重试；自动写操作仅限优化审计/策略表，组合配置只能由用户在快速/高级工作台显式保存）
>
> **2026-12-18 需求口径 v2（现行唯一权威）**：v1.2/v1.3 的旧口径全部作废，旧版从未投入使用，不保留兼容与迁移。本轮以 [requirements-v2.md](./requirements-v2.md) 为唯一需求与验收依据，四条硬要求是：旧版清零、定时日志分析彻底移除（历史日志只手动触发）、规则解析后立即生效（含限流类）、`avoid`／降权 TTL 上限并到期恢复原权重与状态。
>
> **2026-12-18 实施计划（v1.5）**：四条硬要求的阶段拆分、文件改动、表结构/接口变更与 token 控制见 [realtime-pipeline-v1.5.md](./realtime-pipeline-v1.5.md)；需求与验收编号仍以 [requirements-v2.md](./requirements-v2.md) 和 `docs/验收清单.md` §8 为准。
>
> **2026-12-17 规则化改造（v1.3，已作废）**：以下 v1.3 描述仅作历史背景；其中“定时分析、候选审核、限流不生成持久规则、兼容迁移”等结论不再有效，冲突处以 v2 为准。
>
> **完整开发方案与文件级 Phase 计划见 [rule-engine-v1.3.md](./rule-engine-v1.3.md)（历史参考，已作废）**。本文件保留 v1.3 之前的历史背景与改动清单作为上下文参考。
>
> **2026-12-18 实时链路最小闭环（v1.4 实现记录，已不再是验收依据）**：本轮按 [realtime-pipeline-v1.4.md](./realtime-pipeline-v1.4.md) 实施过“报错即匹配 → 未命中即异步 AI → 历史日志手动四段流水线 → 分析记录可查”。该文档的 Phase 拆分可参考，但其“不做 AI 协议重写/不改槽位键/保留定时分析/不做 30 天清理”等取舍与 v2 冲突，冲突处以 [requirements-v2.md](./requirements-v2.md) 为准。

## 1. 需求背景

10Router 已具备多供应商、多账号、组合 fallback/round-robin/router 决策、视觉与音频 capacity adapter、模型手动禁用、短期账号锁定和 transport breaker。真实控制台日志表明，Qoder 队列/全模型锁定和 OpenCode 免费额度耗尽会造成连续失败与无效账号轮换；现有健康信息主要来自用量成功率，缺少对日志中 Retry-After、全局队列、配额类别和恢复时间的统一利用。

v1.2 实现了规则引擎框架（errorSignature/ruleMatcher/errorRouter 已落地 open-sse 白名单 11 文件），但未满足"完全自动实时规则化"的核心需求——AI 归纳是批量离线的、有入队阈值、有候选审核人工环节。v1.3 修正为请求路径实时规则化，详见 `rule-engine-v1.3.md`。

## 2. 现状研究结论

- `src/sse/handlers/chat.js` 是组合与 capacity adapter 的共同接线点；`augmentModelsWithCapacityAdapter` 生成候选后，router 在 `src/sse/handlers/comboRouter.js` 中决策，普通链进入 `open-sse/services/combo.js#handleComboChat`。
- `open-sse/services/combo.js` 已有 `filterDisabledComboModels`、`reorderByCapabilities`、会话/轮询和 transport breaker。优化器必须扩展这些语义，不能替换原有 fallback。
- `open-sse/services/capacityAdapter.js` 的视觉/音频池会被前置或追加；优化必须保留硬能力匹配。
- `src/lib/consoleLogBuffer.js` 支持读取和清空当前缓冲；`consoleArchiveStandalone.mjs` 独立按日追加。清空缓冲不等于删除归档。
- v1.2 完成的引擎层：`errorSignature.js`（归一化）、`ruleMatcher.js`（结构化匹配）、`errorRouter.js`（错误路由）、`combo.js` 失败分支接入、`modelRateLimitCooldown.js` 新增 `recordRuleCooldown`。这些文件保留不动，v1.3 扩展 `ruleMatcher` 支持 `conditions` 条件组、`errorRouter` 接受宿主 strategyMap。

## 3. 历史：v1.3 改动清单（已作废）

> 本节仅作历史对照；实际开发与验收以 [requirements-v2.md](./requirements-v2.md) 为准。以下“槽位 ruleKey、AI 只输出 match、删除定时分析、候选审核移除”等未完成项不再是兼容包袱，按 v2 重新定义，不做旧数据迁移。

完整的文件级改动清单见 `rule-engine-v1.3.md` Phase 0-5（该文档已作废）。核心改动范围：

| 模块 / 文件 | 处理方式 |
|---|---|
| open-sse/services/errorSignature.js、ruleMatcher.js、errorRouter.js | 保留；ruleMatcher 扩展 conditions 条件组；errorRouter 接受宿主 strategyMap |
| open-sse/services/combo.js、modelRateLimitCooldown.js | 保留，不做改动 |
| src/lib/db/schema.js + 迁移 012 | 新增 optimizerAiParseRecords、扩展 optimizerUnknownSignatures 5 列、槽位 ruleKey 语义 |
| src/lib/optimizer/realtimeRuleParser.js（新建） | 实时解析服务：单飞/缓存/退避/配额/并发，替换旧 unknownSignatureWorker |
| src/lib/optimizer/aiRuleParser.js（重写） | prompt/输出只允许 {match} 结构化条件，替换旧 ruleInduction |
| src/lib/optimizer/ruleRepository.js | 新增 upsertSlotRule/listSlotRules/archiveDuplicateSlots/migrateLegacyAutoRules |
| src/lib/optimizer/ruleEngine.js | handleRuleEngineOutcome 未命中立即 triggerParse（删除入队阈值） |
| src/lib/optimizer/ruleDraft.js（重写） | 纯校验：validateParseMatch/validateParseOutput（不再创建规则） |
| src/lib/optimizer/analysisModelClient.js | 支持 targetType=model/combo，内部鉴权 chat 接口 |
| src/lib/db/repos/settingsRepo.js | 新 analysisTarget/aiDailyLimit 结构，忽略定时分析旧字段 |
| src/sse/services/optimizerScheduler.js | 删除定时 AI 分析轮询；保留刷新/衰减/归档/清理/retryDueParses/flush |
| src/app/(dashboard)/dashboard/optimizer/* | 页面改为"分析匹配规则"只读；删除手动加规则/候选/回放入口 |
| src/lib/i18n/locales/{zh-CN,zh-TW,ja}.js | 三语言同步新文案；删除定时分析旧 key |
| src/app/(dashboard)/dashboard/optimizer/OptimizerLogView.js | 新前缀筛选 + traceId 链路 + AI_PARSE_RESULT 展开 |

## 4. 验收标准

现行验收项见：
- [requirements-v2.md](./requirements-v2.md) §2（REQ-01～REQ-04 需求条目）与 §3（OPT-RE10～OPT-RE14 可验收项）
- `docs/验收清单.md` §8（OPT-RE10～RE14，现行）；§7 的 OPT-RE01～RE09 已全部废弃

旧 v1.3 的 `rule-engine-v1.3.md` §14 与 `docs/验收清单.md` §7 不再作为验收依据。

## 5. 提交前门禁（按 AGENTS.md §2）

```bash
npm run check:open-sse        # open-sse 白名单边界检查
npx eslint .                  # 全量 lint
cd tests && npx vitest run unit/optimizer-*.test.js unit/combo-*.test.js
```

## 6. 历史说明

v1.2 已完成的引擎层与宿主层改动见当前仓库；v1.3 在其基础上收敛为实时规则化。旧的 v1.2 方案文档（rule-engine-v1.2.md、checklists.md、configs.md、testcases.md、ai-caution.md、user-revalidation-2026-12-15.md、optimize-rules-tab-design.md）已于本次清理删除——v1.3 以本文件及 rule-engine-v1.3.md 为唯一开发依据。
