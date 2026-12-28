# Trae 工作区/项目文件读不到：复盘

- 影响版本：`local/optimizer-v1.8.7`（继承主线 `ee83de08` 的 Trae 改造后）
- 正常基线：`v1.8.7` = `3c4b1fc8`
- 修复 commit：`54af6652309504d4093bbcf45e72d468b62bb593`
- 边界规则 commit：`302bb8488e0505a897e0c6f04a4f7f8cf857d7eb`
- 相关文件：`traeQuery.js`、`traeToolProtocol.js`、`traeConfig.js`

## 1. 现象与影响

中招的是 **Trae 供应商 + 带文件工具的会话**，尤其是同时满足以下条件的请求：

- 对话较长，已经有多轮 `assistant.tool_calls` + `role:"tool"` 结果；
- 工具数量较多（`read_file`、列目录、搜索、执行命令等）；
- system 里带工作区/cwd/项目目录说明；
- 单次 query 接近或超过 `19800` 字符。

典型表现：

- agent 说“工作区为空”“看不到项目”“无法读取 `D:\...`”；
- 上一轮明明已经 `read_file` 成功，下一轮又重复读同一个文件，或直接说文件不存在；
- 请求本身可能仍是 HTTP 200，界面没有明显报错，所以容易被当成“模型能力问题”；
- 换一个短会话/新会话可能正常，导致问题看起来时有时无。

不中招的情况：短对话、没有工具调用、工具结果很少、system 很短。也就是说，这不是所有 Trae 请求都坏，而是**长上下文 + 工具历史 + 预算裁剪**叠加触发。

## 2. 时间线

| 时间/提交 | 事件 |
|---|---|
| `v1.8.7` = `3c4b1fc8` | 正常版本。`open-sse/executors/trae.js:59-83` 的 `flattenQuery` 先放工具协议和全部工具历史（`:65`），再放消息，不做 19800 截断 |
| 主线 `ee83de08`（2026-12-13） | Trae 改造：新增/改写 `traeQuery.js`、`traeToolProtocol.js`、`traeConfig.js`，引入 query 预算、工具 schema 压缩、system 裁剪 |
| 优化器分支 | 从含 `ee83de08` 的基线拉出，Trae 改造随之继承；中间 `28577d46` 曾把 8 个主线文件批量还原成旧版，`20a109aa` 又恢复成主线版本，最终仍以 `ee83de08` 的 Trae 改造为准 |
| 问题出现 | 长会话 + 多条工具结果时，agent 读不到项目文件；用户实测“回滚 open-sse 就正常” |
| 定位 | 逐文件对比 `v1.8.7` 与出问题版本，锁定 `traeQuery.js` 的工具历史顺序/静默丢弃，`traeToolProtocol.js` 的 schema 截断，`traeConfig.js` 的 system 裁剪 |
| 修复 `54af6652`（2026-12-17） | 工具历史优先保留最近 4 条完整结果；`trimReasons` 明确标记；必需工具 schema 保底；system 工作区段保护 |
| 边界 `302bb848` | 白名单 5 → 8，把 3 个 Trae 文件正式纳入 |
| 实测通过 | `08:28:59`、`08:29:34` 两次请求均 HTTP 200，日志均出现 `[Trae] query trim reasons: ... tool_history_truncated ...` |

## 3. 根因链

### 3.1 `traeQuery.js`：工具历史被放到预算最后

出问题版本（`83b96f5b:open-sse/executors/traeQuery.js`）：

- `:102` 生成 `historyBlocks`，包含 `assistant.tool_calls` 与 `role:"tool"` 结果；
- `:112` 先扣掉工具协议和 system；
- `:156-160` 工具历史在对话之后才拿剩余预算，`cost > budget` 直接 `break`；
- `:206` `trimmed` 只由 `droppedMiddle` / `systemKept` 决定，**工具历史被丢不会置 true**。

后果：长对话把预算吃满后，工具历史整段消失，而且日志看起来“没有裁剪”。模型看不到上一轮 `read_file` 的内容，只能重新读或宣称读不到。

### 3.2 `traeToolProtocol.js`：schema 按工具数摊薄，必填参数可能被截

出问题版本：

- `:40` `traeToolSpecs(tools, descChars, schemaChars)`；
- `:50` `paramsStr = paramsStr.slice(0, schemaChars)`；
- `:81-90` 按工具数把 `8000` 字符预算摊薄到每个工具，工具越多，单个 schema 越短。

后果：`read_file` 的 `required:["path"]`、`path` 参数定义可能被截掉。工具虽然“下发了”，但模型不知道该传什么，表现为“工具调用失败/不会调用/读不到文件”。

### 3.3 `traeConfig.js`：system 6000 字符裁剪可能切掉工作区段

- `TRAE_QUERY_SYSTEM_MAX_CHARS = 6000`（出问题版本 `:117`）；
- `trimSystemText` 头尾保留、中间裁，工作区/cwd/项目目录说明如果正好在中间，会被切掉。

后果：模型失去“当前工作区是 `D:\...`”的说明，即使工具结果还在，也会按错误路径找文件。

## 4. 为什么“回滚 open-sse 就正常”

`v1.8.7` 的 `flattenQuery`（`trae.js:59-83`）虽然简单，但顺序是：

1. 工具协议；
2. **全部工具历史**（`:65`）；
3. 消息内容；
4. 整体 JSON 序列化，不做 19800 字符预算裁剪。

所以回滚后：

- 工具历史不会被“对话挤掉”，上一轮 `read_file` 结果还在；
- schema 不做 8000 字符摊薄，`read_file` 的 path 参数完整；
- system 不做 6000 字符中间裁剪，工作区说明还在。

但回滚是**诊断手段，不是修复方案**：旧版也有 #214 的流式工具调用问题（`trae.js` 旧版 `feed+flush` 会把跨 delta 的 marker 前缀冲掉），不能长期停在旧版。

## 5. 为什么优化器冷却/`fetch/index.js` 都不是原因

### 优化器冷却

`modelRateLimitCooldown` / `combo.js` 的接入只影响：

- 选哪个模型/组合成员；
- 429 后跳过、记录冷却、生成冷却响应。

它不参与 `traeQuery` 的工具历史拼装、不压缩 schema、不裁 system。冷却命中时表现是 **429 / 没有候选模型**，不是“请求 200 但 agent 说工作区为空”。

### `open-sse/handlers/fetch/index.js`

该文件是 **Web Fetch（抓取网页 URL）执行器**：

- 文件头 `:1-2` 写明是 firecrawl/jina/tavily/exa 等；
- 唯一入口 `handleFetchCore`（`:94`）只接收 `url`、`provider`、`providerConfig`；
- 搜索 `fs`、`readFile`、`workspace`、`cwd`、`path.` 均为空；
- 调用方是 `/v1/web/fetch`（`src/sse/handlers/fetch.js:12`）。

它既不是本地文件读取器，也不是 Trae 工具宿主，**不可能导致项目文件读不到**。

## 6. 前后对比

| 版本 | 工具历史 | 截断标记 | 工具 schema | system |
|---|---|---|---|---|
| `v1.8.7`（`trae.js:59-83`） | 全部工具历史先放，无预算裁剪 | 无 | 不做 8000 摊薄 | 不裁 |
| 出问题版本（`83b96f5b`） | 对话之后用剩余预算，装不下就 `break` | `trimmed` 不包含工具历史，静默 | 8000 按工具数摊薄，`slice` 可切 required/path | 6000 头尾保留、中间裁 |
| 修复后（`54af6652`） | 优先保最近 N 条完整结果（默认 4，可配），再保对话，最后补更早历史 | `trimReasons` 含 `tool_history_truncated`，运行时打印 | 必需工具 schema 保底，先压描述后压 optional，required/path 不截 | 工作区/cwd/工具说明段落整段保护 |

修复后当前行号：

- `traeQuery.js:163` 起分配工具历史；`:226` 写 `tool_history_truncated`；`:276` 打印原因；
- `traeToolProtocol.js:43` 必需工具识别；`:78` schema 压缩；`:184` 总预算；
- `traeConfig.js:40/47/93/117` 对应保底、上限、历史条数、system 上限。

## 7. 为什么之前没被测出来

1. **缺少“长对话 + 多条工具结果”的组合用例**  
   旧测试只验证“最新对话保留”“query 不超 19800”，没有断言工具历史在长对话后仍然存在。
2. **`trimmed` 不标记工具历史**  
   工具历史被丢掉时 `trimmed=false`，日志没有异常，测试也无法用 `trimmed` 捕获。
3. **没有断言 schema 必填字段**  
   旧测试只检查工具协议块存在/长度，没有断言 `read_file` 的 `required:["path"]` 与 `path` 参数仍在。
4. **没有 system 工作区段落用例**  
   旧测试没有覆盖“system 超 6000 且中间含 workspace/cwd”的场景。
5. **缺少真实链路验证**  
   单测直接调 `buildTraeQuery`，没有覆盖“工具结果 → 下一轮请求 → 模型实际拿到什么”的完整链路。

## 8. 防复发

1. **白名单固定为 8 个文件**  
   `optimizer*` 4 个模块 + `combo.js` + 3 个 Trae 文件；任何新差异必须先出书面方案、说明为什么不能在 `src/sse` 做、经用户确认。
2. **`trimReasons` 必须打印**  
   `[Trae] query trim reasons: ...` 已内置；禁止再把工具历史裁剪做成静默。
3. **Trae 回归测试必须保留**  
   `tests/unit/trae-workspace-context.test.js` 覆盖：长对话工具结果保留、31 工具下 `read_file` schema 完整、超长 system 工作区段保留、trim 原因可断言。
4. **合并 mainline 后必须跑两道门**  
   ```bash
   npm run check:open-sse
   cd tests && npx vitest run unit/trae-*.test.js
   ```
   边界脚本会检查已提交 + 工作区 + 未跟踪文件；Trae 用例会抓住 query/协议回归。
5. **代码评审检查清单**  
   - 是否改了 `traeQuery` 的工具历史顺序/预算？
   - 是否改了工具 schema 压缩，required/path 是否仍完整？
   - 是否改了 system 裁剪，workspace/cwd 段是否受保护？
   - `trimmed/trimReasons` 是否仍然可见？
   - `trae.js` 的 #214 `feed` 修复是否被误回退？

## 9. 一页速查：读不到项目文件怎么分流

| 类别 | 日志/现场特征 | 处理 |
|---|---|---|
| 工具没下发 | 请求体 `tools` 为空；工具协议块没有 `[Host Tools]` / `read_file`；回复没有 `tool_calls` | 查客户端 `tools`、`allowedNames`、供应商工具配置；不是 query 裁剪 |
| 工具结果被丢 | `[Trae] query trim reasons: ... tool_history_truncated ...`；query 里上一轮 `[Tool Result]` 消失；模型重复读同一文件 | 看 `trimReasons`、query 长度；确认工具历史保底是否生效 |
| 会话真空工作区 | 工具调用正常但 host 返回空目录/ENOENT；没有 `[Tool Result]` 内容；会话未绑定项目 | 查 Trae 会话绑定/工作区，不是 `traeQuery`；`/workspace` 为空属于此类 |

其他线索：

- `system_truncated`：system 超限；检查 workspace/cwd 段是否被空行拆散；
- `conversation_truncated`：中间对话被丢；最新/最老轮次仍保留；
- `content_truncated`：最终 19800 兜底裁剪；通常说明工具协议 + system + 历史总量仍过大。
