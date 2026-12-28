# 自动化回归报告

- 生成时间：2026-12-25T22:55:17.734Z
- 提交：`4c2a6e88d5015a7cb142053da59ec5b9c00b72ed`（范围 4c2a6e88d5015a7cb142053da59ec5b9c00b72ed..HEAD，含工作区改动）
- 耗时：10.5s
- 结果：**139 通过 / 0 失败 / 139 总计**

## 分组结果

| 分组 | 通过 | 失败 | 跳过 | 耗时 |
|---|---:|---:|---:|---:|
| 布局一致性 | 3 | 0 | 0 | 1.7s |
| 代理池（proxy-pools） | 8 | 0 | 0 | 0.0s |
| 端点与密钥（endpoint-keys） | 9 | 0 | 0 | 0.1s |
| 翻译器（translator） | 4 | 0 | 0 | 0.0s |
| 覆盖与清理 | 3 | 0 | 0 | 0.0s |
| 个人资料（profile） | 1 | 0 | 0 | 0.0s |
| 公告/标签/价格目录（catalog） | 9 | 0 | 0 | 0.0s |
| 供应商与连接（providers） | 12 | 0 | 0 | 0.1s |
| 会话池（session-pool） | 3 | 0 | 0 | 0.0s |
| 基础对话（basic-chat） | 1 | 0 | 0 | 0.0s |
| 技能市场（skills） | 1 | 0 | 0 | 0.0s |
| 控制台日志（console-log） | 4 | 0 | 0 | 0.0s |
| 媒体供应商（media-providers） | 2 | 0 | 0 | 0.0s |
| 模块交互 | 3 | 0 | 0 | 0.1s |
| 模型工具（model-tools） | 7 | 0 | 0 | 0.1s |
| 配额追踪（quota） | 8 | 0 | 0 | 0.0s |
| 设置与安全（settings） | 8 | 0 | 0 | 0.0s |
| 实验功能（experimental） | 1 | 0 | 0 | 0.0s |
| 系统与健康检查（system） | 8 | 0 | 0 | 1.3s |
| 用量统计（usage） | 9 | 0 | 0 | 0.0s |
| 智能路由（optimizer） | 7 | 0 | 0 | 0.1s |
| 自动发现 API：auth（auto-api-auth，自动发现） | 1 | 0 | 0 | 0.0s |
| 自动发现 API：gateway-probe（auto-api-gateway-probe，自动发现） | 1 | 0 | 0 | 0.0s |
| 自动发现 API：headroom（auto-api-headroom，自动发现） | 1 | 0 | 0 | 0.0s |
| 自动发现 API：locale（auto-api-locale，自动发现） | 1 | 0 | 0 | 0.0s |
| 自动发现 API：mcp（auto-api-mcp，自动发现） | 1 | 0 | 0 | 0.0s |
| 自动发现 API：network（auto-api-network，自动发现） | 1 | 0 | 0 | 0.0s |
| 自动发现 API：oauth（auto-api-oauth，自动发现） | 1 | 0 | 0 | 0.0s |
| 自动发现 API：shutdown（auto-api-shutdown，自动发现） | 1 | 0 | 0 | 0.0s |
| 自动发现 API：tunnel（auto-api-tunnel，自动发现） | 1 | 0 | 0 | 0.0s |
| 组合与适配器（combos） | 9 | 0 | 0 | 0.0s |
| CLI 工具（cli-tools） | 5 | 0 | 0 | 0.8s |
| MITM（mitm） | 1 | 0 | 0 | 0.0s |
| OpenAI 兼容转发（relay-api） | 1 | 0 | 0 | 0.0s |
| PXPIPE（pxpipe） | 2 | 0 | 0 | 0.0s |
| Token 节省（token-saver） | 1 | 0 | 0 | 0.0s |

## 用例自动更新

- 扫描模块：33 个（自动发现 9 个）
- 自动生成用例：68 条
- 本次提交涉及的模块：无
- 未映射源码文件：无
- 排除模块：云端同步（cloud-sync）

## 提示

- 自动发现 9 个未登记目录：src/app/api/auth、src/app/api/gateway-probe、src/app/api/headroom、src/app/api/locale、src/app/api/mcp、src/app/api/network、src/app/api/oauth、src/app/api/shutdown、src/app/api/tunnel；已挂通用契约用例，登记到 registry.mjs 后可补业务用例
