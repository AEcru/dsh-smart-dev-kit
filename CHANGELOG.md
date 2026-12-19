# 变更记录

## 0.2.0 — 2026-12-19

`dsh-smart-dev-panel@0.2.0`：新增按 DeepSeek 官方价估算的使用金额。

- 头部新增「预估金额」KPI 磁贴；Token 区新增「预估金额」行，展开可看输入（缓存未命中）、缓存命中输入、缓存写入、输出与峰谷时段分项；
- 模型区新增「官方单价（每百万 token）」，展示当前模型的高峰 / 空闲单价；
- 子代理行与子代理消耗排行在能读取会话事件时显示各自预估金额；
- 新增 `pricing.js`：DeepSeek 官方价格表（2026-12-19 核对）、北京时间峰谷判断、2026 年法定节假日表、模型别名归一与单次 usage 计价；
- 计费样本与 DSH `tokenUsage` 投影口径一致（`assistant/message` / `assistant/attempt` 按 turn/step 去重或替换）；
- 未知模型不猜测价格，界面标注「未收录模型」；第三方提供方与优惠/额外费用以实际账单为准。

## 1.1.0 — 2026-12-18

对齐 DeepSeek Harness 0.3.0 的完整内置工具集。

- `dsh-preset-smart-dev@1.1.0`：
  - 将已改名的 Office 工具从 `tool-office` 更新为 `tool-document`，恢复 `document_render` / `document_convert` / `document_recalculate`；
  - 新增 `tool-cordis`，启用只读运行时检查 `cordis_inspect`；
  - `tool-fs` 启用 `applyPatch: true`，恢复 `apply_patch`；
  - `skill-filesystem` 注册随 DSH 分发的 `dsh-doc` 技能目录；
  - 最低 DSH 版本更新为 `>=0.3.0-0`。

## 1.0.0 — 2026-11-17

首次开源发布。

- `dsh-preset-smart-dev@1.0.0`：`smart-dev` agent 预设，按 L1/L2/L3 复杂度自适应执行强度，包含调度员/执行器分工、验收纪律与红线条款。
- `dsh-smart-dev-panel@0.1.0`：右侧栏面板，展示工单、子代理、工具调用、token 与上下文消耗、失败重试、工作区变更；含 `superagent-router` 桥接入口。
- `dsh-preset-superagent-local@1.1.0`：可选工单运行时，在独立会话与 git worktree 中执行重型任务。
- `market/index.json`：插件市场索引，把三个包固定到发布提交。
