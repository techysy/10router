# 模型工具 / 可达性测试修复记录（fix/model-tools-reachability）

> 基线：`origin/fix/remove-teleagent-tests` @ `021da7c4`
> 分支：`fix/model-tools-reachability`
> 范围：仅模型工具与可达性探针，不涉及正在处理的 TeleAgent 移除文件。

## 1. 探针调度：供应商轮转 + 组内固定种子随机

**根因**
- 旧调度先把全部模型按繁忙分排序，再按供应商分组做简单轮转；组内顺序固定为输入顺序，
  同一供应商的模型在连续两轮里保持相同相对位置，重测时容易连续命中同一家上游。
- 组间轮转按“首次出现顺序”推进，数量不均衡时尾部会集中撞同一供应商。

**修法**
- `buildProbeSchedule` 改为 LRU 式挑选：每轮优先选择最久未使用的供应商，并尽量排除上一个供应商；
  只有剩余供应商不足时才允许相邻同供应商。
- 组内先按繁忙档（复用 `BUSYNESS_TUNING.highThreshold/mediumThreshold`）分层，同层用
  mulberry32 + 固定种子 `PROBE_SCHEDULE_SEED` 洗牌；显式传 `seed` 可复现，不传也稳定。
- `runModelProbes` 透传 `seed`；结果仍按输入索引排序，界面展示顺序不变。

**测试**
- 新增 `tests/unit/optimizer-probe-schedule.test.js`：均衡时相邻不同供应商、不均衡时相邻次数受限、
  固定种子可复现、高繁忙仍后置、交叉调度后结果顺序稳定。
