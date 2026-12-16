# OPT-001 配置项速查

> 本文件是本计划新增配置的唯一速查来源。默认值是保守的工程初始值，不是经真实流量证明的“最优阈值”；实施和调整需同步本表、设置合并逻辑与测试。

## 1. 持久化设置

计划写入 `settings.autoOptimizer`，顶层缺省时使用下列结构；读取时逐字段合并，避免旧配置或部分更新覆盖其他字段。

| 配置键 / 配置项 | 计划默认值 | 来源 | 使用位置 | 备注 |
|---|---:|---|---|---|
| `autoOptimizer.enabled` | `false` | 自定：避免未经同意消耗额度和修改路由 | 优化器调度、面板状态 | 总开关；关闭后停止定时分析/评估，手动分析仍由独立按钮触发 |
| `autoOptimizer.routerModel` | `""` | 自定：必须由用户选择 | 日志 AI 分析、策略解释、组合建议 | 空值时只使用确定性规则，不发起 AI 调用 |
| `autoOptimizer.comboNames` | `[]` | 自定：显式授权范围 | AI 组合动作、手动规则、分析候选范围 | 空数组表示**不授权任何组合**，不是“全部组合”；适配器由 `applyToAdapters` 独立控制；永不写组合配置 |
| `autoOptimizer.applyToCombos` | `true` | 自定：组合策略子开关 | 组合原成员的 AI 动作和手动规则 | 总开关关闭时 AI 动作失效，但手动规则仍需此开关和 `comboNames` 授权；不修改原 `models` |
| `autoOptimizer.applyToAdapters` | `true` | 自定：覆盖视觉/容量适配器场景 | 纯适配器及混合组合追加候选 | 同时限制 AI 动作、评估加分和适配器手动规则；不绕过能力要求 |
| `autoOptimizer.autoDisable` | `true` | 有期限的请求前 AI 暂停 | 自动暂停动作 | 只控制 AI `pause_model`，不控制手动 `exclude`；不写 `disabledModels`，不是全局禁用 |
| `autoOptimizer.autoReorder` | `true` | 用户要求动态排序 | AI 健康/评估重排 | 关闭后仅停用 AI 重排分，用户 `prefer/avoid` 规则仍生效；保留硬能力和最终 fallback |
| `autoOptimizer.rules` | `[]` | 用户手动配置，AI 建议只能生成默认停用草稿 | 请求前确定性策略 | 最多 100 条；随设置整体替换，提交 `[]` 清空；字段见下表 |
| `autoOptimizer.analysisIntervalMinutes` | `360` | 后端夹取 15–10080；默认 6 小时，降低定时分析频率与 token 消耗 | 后台调度器 | 仅约束后台定时分析；手动运行不受此间隔限制 |
| `autoOptimizer.analysisScheduleEnabled` | `true` | 布尔；`false` 表示仅手动分析 | 后台调度器 | 关闭后动作到期恢复和运行时刷新仍每分钟执行 |
| `autoOptimizer.minAnalysisIntervalSeconds` | `60` | 自定：防止连续点击/并发触发 | 分析任务入口 | 手动强制运行可绕过时间间隔，但不能绕过运行锁 |
| `autoOptimizer.logWindowLines` | `5000` | 自定：受控制台缓冲区上限约束 | 日志快照与解析 | 不读取对话正文；只提取事件字段和错误类别 |
| `autoOptimizer.autoPauseSeconds` | `300` | 自定：覆盖常见短期限流，同时允许恢复 | 自动临时禁用/降权 | 实际有 `retryAfterSeconds` 时优先采用服务端值，并受上下限约束 |
| `autoOptimizer.minPauseSeconds` | `60` | 自定：与真实日志中常见 60 秒锁定对齐 | 自动暂停时长夹取 | 不代表所有供应商通用规律 |
| `autoOptimizer.maxPauseSeconds` | `21600` | 自定：最长 6 小时，避免一次误判永久饿死模型 | 自动暂停时长夹取 | 日/月额度耗尽类可单独记录长周期建议，但不永久禁用 |
| `autoOptimizer.failureStreakBeforePause` | `2` | 自定：避免单次抖动即改路由 | 确定性限流/失败策略 | 明确的全账号/全局队列或 Retry-After 可一次触发短暂停 |
| `autoOptimizer.probeBatchSize` | `3` | 自定：按需小样本 | 能力评估任务 | 用户可勾选多个模型，但单批最多 3 个，批次间串行 |
| `autoOptimizer.probeMaxModelsPerRun` | `12` | 自定：限制一次手动评估的额度消耗 | 能力评估任务 | 超出部分保持未评估，不自动继续 |
| `autoOptimizer.probeTimeoutMs` | `90000` | 沿用 `pingModelByKind` 现有超时 | 单次探针 | 不将超时误判为模型无能力；记为不可用/未知 |
| `autoOptimizer.probeStopAfterRateLimits` | `2` | 自定：避免持续撞限流 | 评估任务熔断 | 同一运行达到阈值即停止后续模型，已完成结果保留 |
| `autoOptimizer.probeConcurrency` | `2` | 自定：全部探测并发 1-4 | 评估任务 | 单模型内部仍按能力串行；单个探测默认 1，UI 全部探测显式传 3 |
| `autoOptimizer.probeRetries` | `1` | 自定：仅重试超时/传输错误 | 评估任务 | 协议失败（4xx/5xx/断言失败）不重试，避免重复计费 |

> 探针能力现状：`PROBE_CAPABILITIES = ["text"]`，即一次评估只发送一条 `OPTIMIZER_OK` 文本标记探针。
> `code/tool/vision` 的请求体与断言代码仍在，但不在白名单内、当前不可达，`optimizerAssessments` 不会产出这三类证据；
> 面板若展示“分维度能力评估”，应理解为“text 单维可用性探针”，未启用的维度需显式标注。
| `autoOptimizer.comboMaxModelsPerProvider` | `2` | 自定：含供应商代表 | 组合生成每供应商上限 | 供应商很多时避免单供应商占满名额 |
| `autoOptimizer.comboMaxTotalModels` | `16` | 自定：路由器决策提示成本上限 | 组合生成总数硬上限 | 显式“全部候选”也受上限约束；手动勾选创建不裁剪 |
| `autoOptimizer.historyLimit` | `2000` | 自定：限制统计读取量 | 用量/请求元数据分析 | 不读取请求正文；数据库异常时降级为仅日志 |
| `autoOptimizer.summaryRetention` | `50` | 自定：限制摘要数量 | 优化运行摘要 | 超出后只清理最旧摘要，不自动删除审计归档 |

## 2. 环境变量（可选覆盖）

| 配置键 / 配置项 | 默认值 | 来源 | 使用位置 | 备注 |
|---|---:|---|---|---|
| `AUTO_OPTIMIZER_DECISION_TIMEOUT_MS` | `20000` | 自定：日志摘要比单次选模复杂，但不能无限等待 | AI 日志分析/建议调用 | 超时后使用确定性分析；不影响聊天 |
| `AUTO_OPTIMIZER_INTERNAL_HEADER` | 固定请求头 `x-10r-internal-optimizer: 1` | 自定：内部防递归标识 | 内部 AI/探针请求及聊天入口 | 常量即可，不需要用户配置；该行登记的是协议键而非数值 |
| `AUTO_OPTIMIZER_DISABLE_SCHEDULER` | 未设置 | 部署或测试时禁止后台定时器 | 调度器 | 设为 `1` 或 `true` 时不启动定时器，手动 API 仍可用；另外可在面板关闭 `enabled` 停止周期分析 |

## 3. 新增数据表

| 表名 | 用途 | 关键约束 |
|---|---|---|
| `optimizerRuns` | 一次分析/评估/生成运行及摘要 | `id TEXT PRIMARY KEY`、类型、状态、时间、统计 JSON、AI 摘要、建议 JSON、错误/降级信息 |
| `optimizerActions` | 可追踪、可恢复/撤销的运行时动作及用户覆盖 | 运行 ID、模型/组合、动作类型、事件键、空的前后组合快照、到期时间、状态、幂等键、`configChanged:false` 撤销结果；不保存组合版本或待恢复字段 |
| `optimizerAssessments` | 模型能力和实测证据 | 规范化 `provider|model`、能力维度、来源、分数/状态、延迟、证据时间、错误类别；不存响应正文 |

## 3.1 `rules[]` 声明式规则字段

| 字段 | 默认值 / 取值 | 说明 |
|---|---|---|
| `id` | 自动生成 | 稳定标识；规范化只保留安全字符，非法 ID 重新生成 |
| `name` | `未命名规则` | 最长 80 字符，仅供面板识别 |
| `enabled` | `true` | AI 转为手动草稿时显式设为 `false`；总开关关闭不影响已启用手动规则的授权范围 |
| `action` | `prefer` | 六种：`prefer` 优先、`avoid` 降权、`exclude` 移出首选并后置到 fallback 尾部、`excludeAll` 同时移出首选与兜底、`rateLimit` 按时长的临时排除（到期自动恢复）、`observe` 只记录命中 |
| `provider` | 空字符串 | 单个供应商 id（注册表正式 id，别名会归一化）；规则作用于该供应商全部模型。空值表示手动草稿尚未选择供应商，此时规则不命中任何候选 |
| `capabilities` | `[]` | `text/code/tool/structured/vision/audioInput/pdf/videoInput`；空列表表示全部；匹配时忽略大小写、下划线和驼峰分隔差异 |
| `weight` | `20`，整数 `0～100` | 调整强度；`prefer` 减分、`avoid` 加分，不是正负权重；`exclude/observe` 不使用该分值 |
| `priority` | `100`，整数 `0～1000` | 降序匹配；同一供应商的方向性 `prefer/avoid` 只采用优先级最高的一条，`exclude` 独立生效 |
| `source` | `manual` | `manual/ai/rule/history`，仅作来源展示，不赋予 AI 绕过校验的权限 |
| `reason` | 空 | 最长 500 字符的可读说明；不执行其中任何内容 |
| `createdAt/updatedAt` | 自动生成 | ISO 时间；整体替换时保留可验证的旧创建时间 |

> 2026-12-15 起：`models`、`scope`、`comboNames` 已从规则 schema 删除（R09 取消精确模型兼容）；组合授权统一由 `autoOptimizer.comboNames` 控制。规范化时同一 `provider + action + capabilities` 的重复规则合并为一条（`mergeProviderRules`），刷新/重启后保持供应商级。

规则只接受上述白名单字段，不支持代码、URL、SQL、请求头、正文匹配或任意 JSON Patch。所有规则在请求热路径的小集合内同步计算，不访问数据库或 AI。

## 4. 不新增的配置

- 不修改供应商上游限流规则，不伪造账号请求头，不绕过供应商配额。
- 不新增对话正文采集、云上传或第三方分析服务。
- 不自动删除 `logs/app-YYYY-MM-DD.log`、`requestDetails` 或 `usageHistory`。

## 2026-12-15 探针与评分新增配置

| 配置 | 默认值 | 范围 | 说明 |
|---|---|---|---|
| `probeBatchDelayMs` | 300 | 0–5000 | 全部探测每批之间的间隔，降低连续 429 概率 |
| `modelScores` | `{}` | 最多 500 个模型 | 手动评分，键为 `provider/model`，值为 `{ composite, vision, audio }`（0–100） |

评分优先级：`modelScores` > `optimizer_assessments.score` > `defaultCapabilityScores`；重置会删除 `modelScores` 中对应键。
