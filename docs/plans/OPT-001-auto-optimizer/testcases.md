# OPT-001 自动化测试用例

> 编号格式：`TC-OPT-001-NN`。每个用例追溯 `docs/验收清单.md` 的 OPT 编号。
> “待创建”只表示计划文件路径，不代表测试已存在；落地后必须把真实文件同步到根验收清单 §12。
> 所有命令在 `d:\Code\me\10router` 执行，使用 `npm --prefix tests test -- run ...` 或项目实际支持的 Vitest 调用方式；实施时以 `tests/package.json` 为准。
>
> **最终落地映射（2026-12-13，按运行时策略架构修订）**：下文“待创建”是计划阶段历史标记。TC-01～15 由 `tests/unit/optimizer-*.test.js` 和既有组合/存储测试覆盖；不存在单独命名的 `optimizer-guard`、`optimizer-routing-fallback`、`optimizer-undo-api`、`optimizer-combos-api`、`optimizer-restart` 或 `OptimizerClient.test.js`，相关断言合并在真实文件中。TC-16～18 是本次架构调整新增的可配置规则、请求能力和工作台保护。当前面板有 10 项真实组件交互测试；旧浏览器走查属于重构前版本，不能作为新规则编辑器的实测证据。最终数字和未执行项以 `checklists.md` §3 为准。
>
> **2026-12-15 修复轮**：新增 TC-19（供应商级策略聚合/迁移）、TC-20（面板与分析可观测性、移除全量评估与同名跳过）、TC-21（多语言覆盖）。TC-11 已改为“综合文本单维度探针”；TC-16/17 中涉及 `rule.models`、`scope`、`comboNames` 的旧口径已按当前实现改写。

## TC-OPT-001-01 默认设置与授权合并

- **追溯验收**：OPT-01、OPT-13
- **文件**：`tests/unit/optimizer-settings.test.js`（待创建）
- **类型**：Vitest 单元 + 临时 DB
- **日志分类**：`OPTIMIZER`
- **前置条件**：临时 `DATA_DIR`，初始化 DB；准备无 `autoOptimizer` 的旧设置和部分新设置。
- **步骤**：
  1. 读取空数据库设置。
  2. 写入只含 `enabled:true` 的部分配置并重新读取。
  3. 写入非法 `comboNames`、负时长和未知字段。
- **断言**：默认 `enabled=false`、`comboNames=[]`，且不存在未接线的 `autoGenerateCombos` 设置；部分配置不会把其他开关重置成意外值；非法值被规范化；没有任何组合或禁用表写入。
- **日志输出**：设置规范化原因（如有），不输出凭证。

## TC-OPT-001-02 数据库迁移与记录往返

- **追溯验收**：OPT-07、OPT-12、OPT-13
- **文件**：`tests/unit/optimizer-db.test.js`（待创建）
- **类型**：Vitest DB 集成
- **日志分类**：`OPTIMIZER` / `DB`
- **前置条件**：临时数据目录；分别使用测试环境可用的 SQLite 驱动。
- **步骤**：
  1. 从版本 009 的结构或旧数据库执行迁移链。
  2. 重复初始化并写入运行、动作、评估。
  3. 按状态、幂等键、到期时间查询，再删除运行摘要。
  4. 执行导出/导入往返。
- **断言**：010 只做加法且可重复同步；三表和索引存在；JSON 字段往返一致；活动动作和到期查询正确；删除运行摘要不删动作；导出导入策略符合计划且不丢记录。
- **日志输出**：migration 版本、表名和失败原因。

## TC-OPT-001-03 限流日志解析

- **追溯验收**：OPT-02
- **文件**：`tests/unit/optimizer-log-parser.test.js`（待创建）
- **类型**：Vitest 纯函数
- **日志分类**：`OPTIMIZER`
- **前置条件**：脱敏合成样本，覆盖真实日志中的 qoder 60 秒队列、全局 per-model queue、账号锁定、全部账号锁定，以及 opencode free limit。
- **步骤**：
  1. 逐行解析普通请求、429、403、`Retry-After`、JSON 嵌套 `retryAfterSeconds` 和锁定行。
  2. 聚合到 provider/model/类别/时间窗口。
  3. 输入无法识别的错误和缺少模型字段的行。
- **断言**：提取值与样本一致；`global`、`accountsLocked`、`retryAfterSeconds` 不被混淆；免费额度耗尽不归为普通短限流；未知行只增加 unknown/unparsed 计数。
- **日志输出**：仅事件类别、模型和统计计数。

## TC-OPT-001-04 AI 输入脱敏

- **追溯验收**：OPT-02、OPT-13
- **文件**：`tests/unit/optimizer-redaction.test.js`（待创建）
- **类型**：Vitest 纯函数 + 递归扫描
- **日志分类**：`OPTIMIZER`
- **前置条件**：日志样本注入邮箱、账号名、`sk-test-secret`、Bearer token、Cookie、URL `api_key`、用户对话标记和上游响应正文。
- **步骤**：
  1. 解析并构建 AI payload。
  2. 序列化整个 payload。
  3. 对允许保留的错误签名和模型名做断言。
- **断言**：所有秘密、邮箱、账号名、对话标记和响应正文均不存在；provider/model/类别/次数/时长保留；错误正文被截断或替换为安全类别。
- **日志输出**：脱敏字段数量，不打印被脱敏原文。

## TC-OPT-001-05 先持久化后清理与并发追加

- **追溯验收**：OPT-03
- **文件**：`tests/unit/optimizer-log-cleanup.test.js`（待创建）
- **类型**：Vitest + 内存日志缓冲/临时 DB
- **日志分类**：`OPTIMIZER`
- **前置条件**：缓冲中依次有 A、B、C 三行；本次快照为 A、B；模拟分析期间追加 D。
- **步骤**：
  1. 摘要写入成功后清理 A、B。
  2. 重复运行但让摘要写入抛错。
  3. 模拟无法精确匹配/定位快照。
  4. 删除单条和全部摘要。
- **断言**：成功后只剩 C、D（若 C 属于快照则按真实边界调整），新行 D 保留；写失败和定位失败时一行不清；摘要删除接口行为正确；归档、requestDetails、usageHistory 未被删除。
- **日志输出**：`analyzedLines`、`removedLines`、`retainedLines`、`cleanupStatus`。

## TC-OPT-001-06 AI 失败、非法建议与防递归

- **追溯验收**：OPT-04、OPT-12
- **文件**：`tests/unit/optimizer-ai.test.js`、`tests/unit/optimizer-guard.test.js`（待创建）
- **类型**：Vitest，注入 fake caller
- **日志分类**：`OPTIMIZER` / `COMBO_ROUTER`
- **前置条件**：配置测试模型和候选集合；caller 可返回超时、抛错、非 JSON、越界模型、非法动作和合法建议。
- **步骤**：
  1. 分别执行分析。
  2. 校验建议并尝试转为动作。
  3. 携带内部防递归头再次进入优化入口。
- **断言**：失败时确定性统计仍保存且运行标 degraded；非法项逐项拒绝；合法项保留；内部请求不启动新分析、不改设置；任何异常都不向聊天主链路抛出。
- **日志输出**：降级原因、拒绝原因、运行 ID。

## TC-OPT-001-07 请求前过滤与稳定重排

- **追溯验收**：OPT-05、OPT-07
- **文件**：`tests/unit/optimizer-routing.test.js`（待创建）
- **类型**：Vitest 纯函数 + chat 接线
- **日志分类**：`OPTIMIZER` / `COMBO`
- **前置条件**：候选 `a/vision`、`b/vision`、`c/text`；活动限流 `a`；`b` 有成功证据，`c` 无数据。
- **步骤**：
  1. 输入图片请求和纯文本请求。
  2. 分别启用/关闭重排和自动暂停。
  3. 将策略接入 router payload 与 `handleComboChat` 前的 chat 分支。
- **断言**：硬能力候选始终满足请求；限流候选不进入 router 首选集合；无数据模型不被标为低质量；顺序稳定、无重复；决策模型与实际首个候选一致。
- **日志输出**：候选数、排除模型及原因、首选顺序、降级标记。

## TC-OPT-001-08 全冷却、异常与 fallback 兜底

- **追溯验收**：OPT-06
- **文件**：`tests/unit/optimizer-routing-fallback.test.js`（待创建）
- **类型**：Vitest + fake handleSingleModel
- **日志分类**：`COMBO` / `OPTIMIZER`
- **前置条件**：全部候选活动冷却；另一组让 runtime 抛错；首个模型失败、第二模型成功。
- **步骤**：
  1. 执行策略解析。
  2. 通过组合 fallback 依次尝试。
  3. 对比优化器关闭时的原候选集合。
- **断言**：全冷却恢复原候选并记录降级；异常时原数组/顺序不变；首个失败后仍尝试后续原成员；不发生额外重复或白名单绕过；fusion 未被改成串行 fallback。
- **日志输出**：`allCandidatesCooling`、`failOpen`、每次 Trying model。

## TC-OPT-001-09 运行时动作到期与用户覆盖

- **追溯验收**：OPT-07
- **文件**：`tests/unit/optimizer-actions.test.js`（待创建）
- **类型**：Vitest + 临时 DB + 可控时钟
- **前置条件**：手动禁用 `a`；自动动作停用 `b` 至固定时间；`c` 有明确 Retry-After。
- **步骤**：
  1. 合并候选并检查手动/自动来源。
  2. 推进到到期前/后。
  3. 用户提前恢复 `b`，再重放同一幂等事件。
  4. 在新 run 中重放同一日志事件，再用新事件键执行。
- **断言**：`a` 的手动禁用始终优先；到期前 `b` 被后置/排除、到期后恢复；提前恢复或撤销后同事件跨 run 不重复暂停，新事件仍可执行；服务端再次夹取时长，AI 重排也有期限；自动动作从未写进 `models` 或手动禁用集合。
- **日志输出**：动作状态转换、到期时间、覆盖来源。

## TC-OPT-001-10 运行时动作幂等与无组合改动撤销

- **追溯验收**：OPT-08、OPT-15
- **文件**：`tests/unit/optimizer-actions.test.js`、`tests/unit/optimizer-api-contract.test.js`
- **类型**：Vitest 服务/API 契约
- **前置条件**：授权组合含 A、B；注入内存动作仓储和会主动抛错的 `updateCombo` 间谍；组合另有用户手动禁用 C。
- **步骤**：
  1. 执行暂停/重排建议并重放相同幂等键。
  2. 撤销单个动作和整运行，期间修改当前组合 `models`。
  3. 对已结束动作再次 release/undo。
  4. 模拟分析等待期间撤权。
- **断言**：`updateCombo` 从未调用；执行前后组合对象完全相同；`beforeSnapshot/afterSnapshot=null`；重复建议复用动作；撤销/恢复返回 `configChanged:false` 和空 `conflicts`，不读取或覆盖用户后来的组合编辑；重复结束幂等；撤权后不创建动作。
- **边界**：`optimizer-combo-mutations.test.js` 仅保留底层组合变更工具的独立测试，不证明自动执行链仍写组合；旧三方合并/快照恢复用例已随用户新架构取消。

## TC-OPT-001-11 小样本能力探针

- **追溯验收**：OPT-09
- **文件**：`tests/unit/optimizer-probes.test.js`（待创建）
- **类型**：Vitest，全局 fetch 注入 mock
- **前置条件**：候选模型覆盖综合文本成功/失败、429、超时；测试禁止真实网络。
- **步骤**：
  1. 启动勾选模型评估。
  2. 检查调用并发和批次上限。
  3. 连续返回限流后继续放入后续模型。
  4. 读取评估结果。
- **断言**：目标能力固定为综合 `text`，不再探测 code/tool/vision 子维度；各状态和证据来源正确；严格串行、超限不执行、连续限流停止；未评估保持 unknown；不保存回答正文。用户勾选的每个可达模型都必须实测，不做同名跳过（R14）。
- **日志输出**：模型、维度、状态、延迟、停止原因，不输出响应正文。

## TC-OPT-001-12 证据化组合生成

- **追溯验收**：OPT-10
- **文件**：`tests/unit/optimizer-combo-generator.test.js`、`tests/unit/optimizer-combos-api.test.js`（待创建）
- **类型**：Vitest 纯函数 + API
- **前置条件**：A 有实测工具证据，B 只有 catalog vision，C 无数据，D 手动禁用，E 超出范围；已有同名组合。
- **步骤**：
  1. 生成工具调用组合和视觉组合预览。
  2. 以合法新名称创建。
  3. 使用已存在名称、非法名称、空候选创建。
  4. 显式选择已有组合并确认更新，使用旧版本再次保存。
- **断言**：顺序和证据来源一致；B/C 不被描述为实测强项；D/E 不包含；默认不覆盖重名；错误明确；update 只使用目标原成员并保留未入选成员，不接受外部 `models`，版本冲突返回 409；该用户工作台更新不产生优化器撤销动作。
- **日志输出**：候选排除原因、证据等级、创建/更新的 comboId。

## TC-OPT-001-13 调度锁、最小间隔与重启恢复

- **追溯验收**：OPT-12
- **文件**：`tests/unit/optimizer-scheduler.test.js`、`tests/unit/optimizer-restart.test.js`（待创建）
- **类型**：Vitest + fake timers + 临时 DB
- **前置条件**：可注入 runner 和 now；设置已启用；数据库有未到期动作。
- **步骤**：
  1. 同时触发手动和定时运行。
  2. 运行中再次触发；完成后在最小间隔内触发。
  3. 重新导入调度/runtime 模块模拟重启。
  4. 推进时间超过动作到期。
- **断言**：只运行一个任务；间隔和开关生效；活动动作恢复、过期动作失效；timer 调用 `unref`，无句柄阻止进程退出。
- **日志输出**：`alreadyRunning`、`minInterval`、`recoveredActions`、`expiredActions`。

## TC-OPT-001-14 面板完整操作

- **追溯验收**：OPT-01、OPT-03、OPT-08、OPT-09、OPT-10、OPT-11、OPT-U01
- **文件**：`tests/unit/optimizer-panel.test.js`
- **类型**：Vitest + React 组件测试；必要时浏览器走查
- **前置条件**：mock `/api/optimizer*`，准备空、运行中、成功、部分成功、动作状态竞争和失败响应。
- **步骤**：
  1. 首次打开页面并保存设置。
  2. 运行分析、展开摘要、删除单条/清空全部。
  3. 恢复活动动作、撤销运行；模拟通用错误。
  4. 新增/改名/启停/删除规则，AI 建议转为草稿并保存。
  5. 勾选模型评估、预览组合、创建组合。
- **断言**：请求方法和 payload 正确；状态在成功后更新；危险操作需确认；错误和“未应用”数量可见；删除后无残留；恢复/撤销提示只影响后续请求且组合未修改，不出现旧字段合并流程；规则整体提交且空数组可删除；AI 草稿默认停用。
- **日志输出**：浏览器测试动作和失败截图路径（如有）。

## TC-OPT-001-15 既有路由与存储回归

- **追溯验收**：OPT-05、OPT-06、OPT-13、OPT-14
- **文件**：
  - 既有 `tests/unit/combo-routing.test.js`
  - 既有 `tests/unit/combo-autoswitch.test.js`
  - 既有 `tests/unit/combo-router.test.js`
  - 既有 `tests/unit/combo-disabled-models.test.js`
  - 既有 `tests/unit/combo-session-round-robin.test.js`
  - 既有 `tests/unit/combo-transport-budget.test.js`
  - 既有 `tests/unit/combo-fusion.test.js`
  - 既有 `tests/unit/console-archive.test.js`
  - 既有 `tests/unit/db-migration-chain.test.js`
- **类型**：Vitest 回归
- **前置条件**：优化器默认设置和测试环境。
- **步骤**：按真实测试脚本运行上述文件；记录通过、失败和跳过。
- **断言**：无本变更引入的新增失败；若既有测试本身依赖当前环境，必须记录原因，不能直接删除或降低断言。
- **日志输出**：每个文件的 tests/pass/fail/skip 数和失败摘要。

## TC-OPT-001-16 可编辑规则的规范化与持久化

- **追溯验收**：OPT-01、OPT-15
- **文件**：`tests/unit/optimizer-settings.test.js`、`tests/unit/optimizer-db.test.js`
- **步骤**：提交包含 provider、能力、强度、优先级、来源和未知字段的规则；写入越界数值与重复项；保存后重新读取；再提交 `rules:[]`。
- **断言**：规则最多 100 条，provider 为单个字符串、能力数量受限，未知可执行字段被丢弃；weight 夹取到 0～100、priority 到 0～1000；默认值和 ID 安全；真实 DB 中其他优化器设置保留，空数组明确删除全部规则；同一 `provider + action + capabilities` 的重复项合并为一条，刷新/重启后仍是一条（2026-12-15 R01/R09）；旧 `rule.models` 不再被读取或兼容推导。

## TC-OPT-001-17 请求能力与规则策略语义

- **追溯验收**：OPT-05、OPT-07、OPT-15
- **文件**：`tests/unit/optimizer-routing.test.js`、`tests/unit/optimizer-runtime-restart.test.js`
- **步骤**：分别构造 text、code 选择维度、tool、JSON schema、vision、audioInput、videoInput、pdf 请求；配置 prefer/avoid/exclude/observe、能力别名、组合授权白名单和适配器开关；切换 AI 总开关、autoReorder、autoDisable 和全部排除。
- **断言**：不根据提示词猜测 code；工具和结构化不混为 vision；音频驼峰/下划线一致；方向性规则取最高优先级，observe 只记录命中且不改顺序（命中次数/最近命中可在规则卡片看到）；exclude 只移出首选并把完整 fallback 后置，全部排除恢复完整候选；未授权原组合成员和关闭的适配器不受规则影响；AI 总开关关闭后手动规则仍有效，AI 动作被忽略；autoReorder=false 只关闭 AI 分，autoDisable=false 不关闭手动 exclude。规则不再有 `scope/comboNames`，组合授权只来自 `autoOptimizer.comboNames`（2026-12-15）。

## TC-OPT-001-18 快速/高级工作台和媒体边界

- **追溯验收**：OPT-10、OPT-15
- **文件**：`tests/unit/optimizer-api-contract.test.js`、`tests/unit/combo-disabled-models.test.js`；组合弹窗源码与后续浏览器走查
- **步骤**：新建快速预览并携带 `useCatalog`；伪造 create 的 `useCatalog`；对已有组合传入额外外部 `models` 并预览/更新；首次和旧版本分别保存；高级模式检查原有模型拖拽/增删/禁用；核对媒体 handler。
- **断言**：目录只用于只读新建预览，create 无显式范围时拒绝；update 仅限目标原成员并保留未入选成员；首次更新带 expectedUpdatedAt，旧版本返回 409 且当前值不被覆盖；高级模式不被快速生成替代；图片生成、图片编辑、TTS、STT、embedding/rerank 不出现虚假的组合 fallback 承诺。
- **未覆盖**：快速/高级切换和保存的真实浏览器交互尚未在重构后执行，不能仅凭 API/仓储测试声称 UI 端到端通过。

## TC-OPT-001-19 供应商级策略生成与历史数据聚合（2026-12-15）

- **追溯验收**：OPT-R01、OPT-R09、OPT-R13
- **文件**：`tests/unit/optimizer-history-advisor.test.js`、`tests/unit/optimizer-analysis.test.js`、`tests/unit/optimizer-settings.test.js`、`tests/unit/optimizer-routing.test.js`
- **步骤**：
  1. 同一供应商 3 个模型均有近期日志，生成历史建议。
  2. 同一供应商在实时分析中产生多个模型桶，生成请求策略。
  3. 日志写 `qoder-cn/...`、组合写 `qdc/...`。
  4. 保存 2 条同 provider 同 action 规则后刷新/重启并再次读取。
- **断言**：每个供应商只出现 1 条建议/规则；建议 `model` 与 `rule.provider` 都是供应商 id，`evidence.models` 只作证据；别名归一化为注册表正式 id；运行时对该供应商全部模型生效；保存后再读取仍是 1 条，且不再保留 `models` 字段。

## TC-OPT-001-20 面板与分析可观测性（2026-12-15）

- **追溯验收**：OPT-R02、OPT-R03、OPT-R04、OPT-R05、OPT-R07、OPT-R14
- **文件**：`tests/unit/optimizer-panel.test.js`、`tests/unit/optimizer-api-contract.test.js`
- **步骤**：
  1. 打开模型工具页检查分数维度与可达性区域。
  2. 勾选含同名模型与禁用模型的候选并评估。
  3. 在空日志、无可解析事件、被范围过滤、低于阈值四种情况下点击“立即分析”。
  4. 查看 observe 规则卡片。
- **断言**：分数维度是综合/图片/音频三个分段按钮且请求 `targetCapability:"text"`；可达性卡片多列展示，不可达候选置灰且不勾选，“全选候选/清空”可用；不再出现“全量评估”控件；评估执行所有勾选且可达的模型，无 `duplicate_name_skipped`，`fullEvaluation` 参数被忽略；运行记录显示 run id、日志行数、模型桶/供应商桶、建议数和“无建议原因”；observe 规则显示“仅记录命中”和命中次数/最近命中。

## TC-OPT-001-21 多语言覆盖（2026-12-15）

- **追溯验收**：OPT-R08、OPT-R10、OPT-R11、OPT-R12
- **文件**：`public/i18n/optimizer/*.json`、`tests/unit/optimizer-panel.test.js`
- **步骤**：扫描 `OptimizerClient.js` 的全部 `translate()` key 与常量标签；切换 zh-CN、zh-TW、ja 渲染 Header 副标题、规则卡片、通知、确认框、空态和运行记录。
- **断言**：zh-CN/zh-TW/ja 三个独立词典覆盖全部可见 key（当前 455 条），无英文/中文残留（除 Retry-After 等专有名词）；其余语言缺 key 时回退英文源值，且不覆盖其全局公共词条；Header 副标题、空态、通知、后端固定消息随语言切换；规则名称模板（如 `Demote · {provider}`）随语言切换；优化器词条只来自独立词典。



- **编号**：TC-OPT-001-LIVE-01
- **前置条件**：用户明确指定一个限流模型和一个备用模型，确认会产生真实调用。
- **步骤**：观察一次真实 429 后的候选顺序、到期恢复和撤销；只记录模型、状态、耗时和脱敏错误类别。
- **断言**：实际行为与面板摘要一致，正常请求可由备用模型完成。
- **限制**：未执行时必须在 `checklists.md` 标为“未进行真实供应商验证”，不得用 mock 结果替代。
