# 历史与过时文档归档 (Archive)

本目录存放已完成历史使命的发版审查、阶段性调研报告、过时任务状态以及已自愈/已关闭问题的排查记录。保持当前项目主文档目录 `docs/zh-CN/` 聚焦于现行架构、开发手册、排障指南及最新验证标准。

---

## 目录结构

```
docs/zh-CN/archive/
├── README.md                           # 本说明与归档总索引
├── reviews/                            # 历史版本发版前审查与全量审计报告
│   ├── release-review-v1.0.7.md        # v1.0.7 发版审查（23 提交逐笔审计）
│   ├── release-review-v1.1.0.md        # v1.1.0 发版范围评审（65 提交全量审查，原 1.0.9 决策记录）
│   └── release-review-v1.1.1.md        # v1.1.1 发版前审计报告（81 提交全量审读与回归门禁）
├── upstream-triage-v0.5.75.md          # 上游 v0.5.69 → v0.5.75 阶段性分诊决策（已于 v1.1.0 完成合入）
├── open-issues-status.md               # 2026-09-11 阶段性 Issue 快照（#12、#13、#14 现均已修复关闭）
├── zcode-plan-proxy-feasibility.md      # ZCode 订阅渠道接入可行性分析（结论：方案不可行已关闭）
├── catpaw-10router-feasibility.md       # 美团妙手（CatPaw）接入 10Router 可行性报告（调研结项，未实施反代）
├── teleagent-removed/                   # TeleAgent 供应商移除归档（2026-12-19，账号封禁，功能整套删除）
├── contributors-cache-residue.md       # GitHub 贡献者页面幽灵数据诊断（已自愈）
├── contributors-cache-residue.en.md    # （英文版）Contributors cache residue diagnosis
├── optimizer-review-p0-response.md     # 智能路由与模型工具评审 P0 修复 / P1 对账 / P2 待办
├── optimizer-review-1fe277b6-triage.md  # 针对 1fe277b6 的一次性评审分诊
├── optimizer-routing-remediation.md    # 评审 R-01~R-19 分期整改方案
├── rate-limit-and-history-advisor-design.md  # 旧限流+historyAdvisor 设计（historyAdvisor 已移除）
├── smart-routing-health-assessment.md  # 智能路由健康度历史评估快照（trae/optimizer-remediation）
├── trae-workspace-postmortem.md        # 「读不到项目文件」根因复盘（修复已落地）
├── incident-report-2026-10-21-codebuddy-relay-overdraft.md  # 到期优先调度透支事故报告
└── test-reports/                       # 测试报告总索引 + 单项事故复盘
    ├── test-report-INDEX.md
    └── test-report-*.md                # 5 篇：TDZ 500 / ASAR 锁 / NAS 旧代码 / 版本漂移 / 静默丢数据
```

---

## 归档文档说明

### 1. 历史发版审查（`reviews/`）

- [**v1.0.7 发版审查**](reviews/release-review-v1.0.7.md)：
  v1.0.7 发版前 23 笔提交逐笔审查记录，涵盖安全修复验证、上游 v0.5.69 重实现审计、测试回归门禁及打 tag 与 SignPath 检查单。
- [**v1.1.0 发版范围评审**](reviews/release-review-v1.1.0.md)：
  记录 v1.1.0 的范围与逐项决策（写于 1.0.9 尚在计划时；1.0.9 后作废并入 1.1.0）。
- [**v1.1.1 发版前审计报告**](reviews/release-review-v1.1.1.md)：
  v1.1.1 发版前全部 81 笔提交逐笔审读、全量回归门禁、P1/P2/P3 修复复核及最终发版检查单。
- [**v1.2.0 全量审查报告**](reviews/release-review-v1.2.0.md)：
  v1.1.3 → v1.2.0 共 91 笔提交（347 文件，+17873/−1865）五路并行审读，逐条给出 6 高危 / 8 中危 / 一批低危的修复提交与验证方式；含修复阶段新增的 CDP 无头浏览器探针及其方法论，以及「逐条核实后更正初稿错误结论」的记录。**代码侧已清，尚未发版。**

### 2. 阶段性调研与分诊报告

- [**上游 v0.5.69 → v0.5.75 分诊**](upstream-triage-v0.5.75.md)：
  2026-09-10 对上游 7 个版本的 26 个提交进行逐项内容对照与分类（无需动作 / 已自行解决 / 择优重写），决策结果已在 v1.1.0 中全部落地。
- [**未关闭 Issue 现状汇总**](open-issues-status.md)：
  2026-09-11 针对 open issues 的基线核查。其中 #12（jsonCatalog 500）、#13（小米桌面版专属模型友好提醒）、#14（连接禁用态即时刷新与 ModelRow 可用性）现已全部修复并关闭。
- [**ZCode 订阅渠道接入可行性**](zcode-plan-proxy-feasibility.md)：
  分析将 ZCode 订阅套餐作为 10Router 供应商的可行性。结论为官方风控与加密链路阻断，明确拒绝绕过风控的代理方案，调研已结项关闭。
- [**美团妙手（CatPaw）接入 10Router 可行性**](catpaw-10router-feasibility.md)：
  区分普通 AgentService、NoCode 与账户额度接口；确认客户端 SDK 层回答增量字段，同时记录原始 HTTP 协议与创建请求尚未验证。由于未发现增量签到额度、仅能消费有限的现有余额且反代闭环证据不足，决定不实施 provider / executor。
- [**Contributors 页面残留上游贡献者**](contributors-cache-residue.md)（[English](contributors-cache-residue.en.md)）：
  fork detach 之后 GitHub 侧边栏残留 248 名贡献者的排查记录，结论为等待缓存自愈，无需改动 git 历史。
- [**TeleAgent 供应商移除归档**](teleagent-removed/README.md)：
  账号封禁后整套移除此供应商（open-sse 执行器/注册表/常量、OAuth 捕获与提交路由、连接弹窗、签到与用量分支），
  并新增幂等迁移清理残留连接与模型记录；原需求、设计、实现、验收与截图仅作历史留存。

### 3. 智能路由评审与事故复盘（2026-12 归档）

- [**优化器评审 P0 回应**](optimizer-review-p0-response.md)：
  智能路由与模型工具多轮评审的 P0 修复 / P1 对账 / P2 待办一次性记录，现行结论以 `../smart-routing-and-model-tools-technical-review.md` 为准。
- [**优化器评审 1fe277b6 分诊**](optimizer-review-1fe277b6-triage.md)：针对提交 `1fe277b6` 的一次性分诊记录。
- [**优化器路由整改方案**](optimizer-routing-remediation.md)：评审 R-01~R-19 的分期修复方案与验证方式（整改已完成）。
- [**限流与 historyAdvisor 设计**](rate-limit-and-history-advisor-design.md)：
  已被取代的旧设计——historyAdvisor / analyzer / analysisService 子系统后续已整体移除，现行历史分析与冷却状态见 `../ARCHITECTURE.md` §智能路由（Optimizer）。
- [**智能路由健康度评估**](smart-routing-health-assessment.md)：基于 `trae/optimizer-remediation` 分支的历史评估快照，含状态横幅。
- [**Trae 工作区文件读不到复盘**](trae-workspace-postmortem.md)：
  「读不到项目文件」根因复盘（长对话工具历史预算截断 + 工具 schema 压缩），修复已随 `open-sse/executors/traeQuery.js` 等白名单文件落地。
- [**CodeBuddy relay 透支事故报告**](incident-report-2026-10-21-codebuddy-relay-overdraft.md)：到期优先调度透支事故与修复记录。
- [**测试报告**](test-reports/test-report-INDEX.md)：
  总索引 + 5 篇单项复盘（test17 TDZ 页面 500、ASAR 句柄锁、NAS 旧代码、v1.0.8 版本漂移、1.1.2 静默丢数据）。

---

> 如需查阅现行架构与开发运维指南，请返回 [文档导航首页](../../README.md)。
