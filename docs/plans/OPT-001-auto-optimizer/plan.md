# OPT-001 自动优化模块开发计划

> 优先级：P1（能显著减少限流等待和无效重试；自动写操作仅限优化审计/策略表，组合配置只能由用户在快速/高级工作台显式保存）
>
> **2026-12-17 规则化改造（v1.3 自动化实时版，现行权威）**：Optimizer 改为"请求报错实时规则化"：固定模板/结构化解析优先，未匹配错误**立即触发 AI 只做结构化规则解析**（禁止裸正则、不输出策略），系统按固定映射执行 cooldown/avoid；同一 `(provider, category)` 规则槽位覆盖更新不追加；所有规则带 TTL/衰减/归档/定期清理退出；删除定时分析与手动加规则/候选审核入口，页面改为只读"分析匹配规则"并保留手动补跑历史日志。
>
> **完整开发方案与文件级 Phase 计划见 [rule-engine-v1.3.md](./rule-engine-v1.3.md)**。本文件保留 v1.3 之前的历史背景与改动清单作为上下文参考。
>
> **2026-12-18 实时链路最小闭环（现行执行依据）**：本轮按 [realtime-pipeline-v1.4.md](./realtime-pipeline-v1.4.md) 实施“报错即匹配 → 未命中即异步 AI → 历史日志手动四段流水线 → 分析记录可查”。该文档只覆盖用户口述的 4 条流程，未覆盖的 v1.3 事项（槽位键改造、页面大改、归档清理）继续留在本文件与 v1.3 中待排期。

## 1. 需求背景

10Router 已具备多供应商、多账号、组合 fallback/round-robin/router 决策、视觉与音频 capacity adapter、模型手动禁用、短期账号锁定和 transport breaker。真实控制台日志表明，Qoder 队列/全模型锁定和 OpenCode 免费额度耗尽会造成连续失败与无效账号轮换；现有健康信息主要来自用量成功率，缺少对日志中 Retry-After、全局队列、配额类别和恢复时间的统一利用。

v1.2 实现了规则引擎框架（errorSignature/ruleMatcher/errorRouter 已落地 open-sse 白名单 11 文件），但未满足"完全自动实时规则化"的核心需求——AI 归纳是批量离线的、有入队阈值、有候选审核人工环节。v1.3 修正为请求路径实时规则化，详见 `rule-engine-v1.3.md`。

## 2. 现状研究结论

- `src/sse/handlers/chat.js` 是组合与 capacity adapter 的共同接线点；`augmentModelsWithCapacityAdapter` 生成候选后，router 在 `src/sse/handlers/comboRouter.js` 中决策，普通链进入 `open-sse/services/combo.js#handleComboChat`。
- `open-sse/services/combo.js` 已有 `filterDisabledComboModels`、`reorderByCapabilities`、会话/轮询和 transport breaker。优化器必须扩展这些语义，不能替换原有 fallback。
- `open-sse/services/capacityAdapter.js` 的视觉/音频池会被前置或追加；优化必须保留硬能力匹配。
- `src/lib/consoleLogBuffer.js` 支持读取和清空当前缓冲；`consoleArchiveStandalone.mjs` 独立按日追加。清空缓冲不等于删除归档。
- v1.2 完成的引擎层：`errorSignature.js`（归一化）、`ruleMatcher.js`（结构化匹配）、`errorRouter.js`（错误路由）、`combo.js` 失败分支接入、`modelRateLimitCooldown.js` 新增 `recordRuleCooldown`。这些文件保留不动，v1.3 扩展 `ruleMatcher` 支持 `conditions` 条件组、`errorRouter` 接受宿主 strategyMap。

## 3. v1.3 改动清单（文件级）

完整的文件级改动清单见 `rule-engine-v1.3.md` Phase 0-5。核心改动范围：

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

v1.3 验收项与实机验证步骤见：
- `rule-engine-v1.3.md` §14（可观察行为 9 条）
- `docs/验收清单.md` §7（OPT-RE01～RE09）

## 5. 提交前门禁（按 AGENTS.md §2）

```bash
npm run check:open-sse        # open-sse 白名单边界检查
npx eslint .                  # 全量 lint
cd tests && npx vitest run unit/optimizer-*.test.js unit/combo-*.test.js
```

## 6. 历史说明

v1.2 已完成的引擎层与宿主层改动见当前仓库；v1.3 在其基础上收敛为实时规则化。旧的 v1.2 方案文档（rule-engine-v1.2.md、checklists.md、configs.md、testcases.md、ai-caution.md、user-revalidation-2026-12-15.md、optimize-rules-tab-design.md）已于本次清理删除——v1.3 以本文件及 rule-engine-v1.3.md 为唯一开发依据。
