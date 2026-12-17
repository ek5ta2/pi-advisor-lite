# pi-advisor-lite

给 Pi 和 Pi Web 使用的轻量双模型顾问插件。主模型正常干活，在关键节点通过 `ask_advisor` 咨询另一个只读模型。

## 功能

- 顾问只读取当前会话，不带工具，不能修改文件或执行命令。
- 顾问建议作为工具结果返回主模型，由主模型决定是否采纳。
- 任务开始时运行时会要求主模型：只要用过工具，写最终回答前必须调用一次 `ask_advisor` 作为最终审查。10 步内不做过程审查，也不提示中途咨询。
- 超过 10 步后运行时会提示主模型自行决定是否做中途审查（可选），之后每 10 步再提示一次，不强制调用。
- 若主模型把 `ask_advisor` 作为最后一步（之后没有再执行其他工具），该次即最终审查，结算时不再重复调用；若主模型跳过，或审查后又执行工具却没有复查，结束前兜底审查仍会执行一次。
- 顾问等待期间持续过程播报：工具调用更新“顾问审查中/已等待秒数”，状态栏和 working message 同步显示，自动兜底时另发通知。
- 下一次请求的强约束（`enforceToolChoice`）：只要任务用过工具且还没有成功的顾问审查，下一次模型请求会被改写为“必须调用工具”（`before_provider_request` 改写 `tool_choice`），模型无法以纯文本结束这一轮；顾问审查成功后恢复自由输出。它约束的是“下一次请求必须带工具调用”，不是“必定先调用顾问”。
- 硬约束的边界：模型仍可能在同一次响应里先输出文字再调用工具；请求里没有工具、api 不在支持列表、或达到 `maxForcedTurns` 上限时不会强制。codemode-only 模式下 `ask_advisor` 不是 provider 工具，因此强制的是“任意工具”而不是指定工具。
- 顾问调用走 `streamSimple`，可配置推理档位（默认 `low`）并精简上下文（只保留首条用户消息 + 最近若干条，单条再按 token 截断），用于压缩审查耗时。
- 支持 codemode；启用后通过 `tools.ask_advisor` 调用。
- Pi Web 输入区下方显示可点击的“顾问 · 模型名”按钮。
- 点击按钮或执行 `/advisor-model` 可打开模型选择器。
- 选择结果写入当前会话和全局默认值，Pi Web 会话休眠后不会丢失。
- 模型调用失败、超时或没有鉴权时不会卡住主任务。

## 安装

```bash
pi install git:https://github.com/ek5ta2/pi-advisor-lite.git
```

本地开发时可安装目录：`pi install /path/to/pi-advisor-lite`。安装后新建或重新加载 Pi Web 会话。

## 使用

点击状态栏中的“顾问 · …”，或者输入：

```text
/advisor-model
```

也可以直接指定已配置的模型引用，或关闭顾问：

```text
/advisor-model provider/family/model-name
/advisor-model off
```

主模型会通过 `ask_advisor` 获取审查：

```js
return await tools.ask_advisor({
  question: "检查这个修复是否覆盖所有调用方",
  draft: "当前修改和验证结果摘要",
});
```

## 配置

全局配置文件为 `~/.pi/agent/pi-advisor.json`，可选项：

```json
{
  "defaultAdvisor": "provider/family/model-name",
  "contextWindow": null,
  "timeoutMs": 300000,
  "autoReview": true,
  "reviewEverySteps": 10,
  "reasoning": "low",
  "contextMessages": 24,
  "maxMessageTokens": 2000,
  "enforceToolChoice": true,
  "maxForcedTurns": 20
}
```

- `reasoning`：顾问推理档位，可选 `off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`，默认 `low`。`off` 只是“不指定档位”，由 provider 决定；如果模型的 `thinkingLevelMap.off` 为 `null`（例如当前顾问模型），推理不会被真正关闭。实测同一任务下 `low` 与 `off` 的整体耗时没有明显差别（约 9–11.5 秒），要明显提速应换更快的顾问模型。
- `contextMessages`：送给顾问的消息条数上限，保留首条用户消息 + 最近 N 条，默认 24，范围 4–1000。
- `maxMessageTokens`：单条消息的 token 上限，超出按中间省略截断，默认 2000，范围 200–200000。
- 发生窗口裁剪或单条截断时，转录开头会插入“部分消息被缩短或丢弃”的说明，并把 `contextTruncated` 标记为 true，避免顾问在信息缺失时给出过度确定的结论。
- `enforceToolChoice`：默认开启；用过工具且未完成顾问审查时，强制下一次请求必须调用工具。
- `maxForcedTurns`：单个任务最多强制多少轮工具调用，防止死循环，默认 20，范围 1–200。
- `contextWindow`：可选的顾问上下文 token 窗口；留空或 `null` 时使用顾问模型的窗口。输入上限与 MiniMax Code 一致：取 95% 窗口、窗口减 16384、窗口减 min(模型输出上限, 16384) 再减 2048 三者最小值，再扣除系统提示词与提问。超限时保留首条用户消息和最近对话，中间标明省略。
- `timeoutMs`：单次顾问请求超时，最长 300000 毫秒。
- `autoReview`：默认开启；控制最终审查指引、超步数提示和结束前兜底审查。设为 `false` 后只保留主模型主动调用 `ask_advisor`。
- `reviewEverySteps`：超过该步数后提示主模型决定是否审查，此后按此间隔重复提示；默认 10，范围 1–1000 个 assistant 步骤。
- 顾问请求复用会话级缓存前缀（固定 `<sessionId>:advisor` 路由和 short 缓存保留），多次审查可命中提示缓存。
- 顾问输出不设固定上限：按剩余窗口动态计算 `min(模型输出上限, max(min(模型输出上限, 16384), 窗口 − 输入估算 − 2048))`；达到上限时返回已写出的建议并注明可能截断。

## 结构

- `src/core.ts`：模型解析、会话快照、顾问调用、工具和提示词注入。
- `src/ui.ts`：模型选择命令、Pi Web 状态按钮和选择对话框。
- `extensions/index.ts`：组合两个模块的插件入口。

## 隐私

被审阅的会话内容会发送给所选的顾问模型。顾问看不到会话之外的文件，也不会获得 Pi 的工具权限。

## 致谢

- [Pi](https://github.com/earendil-works/pi) 及作者 Mario Zechner：提供扩展 API、codemode 和工具执行机制。
- [MiniMax Code 顾问](https://code.minimax.cn/docs/code/agents/advisor)：启发“主模型干活、第二模型只读审查”的工作方式；本项目是独立实现。
- [pi-advisor-flow](https://github.com/philipbrembeck/pi-advisor)：提供了 Pi 上顾问流程的先行实践与设计参考。
