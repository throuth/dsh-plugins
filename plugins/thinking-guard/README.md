# thinking-guard

**[English](README.en.md) | 中文**

一个 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 插件：把已经退化成复读的 `reasoning` 块从**模型可见历史**里折叠掉，原文仍然完整保留在本地会话日志。

> **第一次使用请保持 `dryRun: true`，观察一天日志后再改成 `false`。** 公开配置默认就是 `true`；直接改成 `false` 会立即开始折叠。

## 它解决什么

DSH 会把历史里的 `reasoning` 块回传给上游。模型一旦在长上下文里开始逐字复读，坏掉的不只是那一步：复读块会留在上下文里，之后每一步、每一轮都被重新发送。

压缩救不了它：压缩的“逐字保留尾”正好可能包含这段复读，而且压缩只在步与步之间触发，管不到一次生成内部。

## 它做什么

每一步请求之前，扫描尚未检查的 surface 节点。凡是 assistant 消息里含退化复读的 `reasoning` 块，就把该节点（连同它调起的工具结果）用一条 `user/message` 等价替换掉，正文换成一段折叠说明。

- 日志仍然只追加，原文一个字都没有删；
- 模型可见的历史里，那一步只剩说明；
- 人看的会话记录不受影响，替换副本只对模型可见。

## 安装

它是一个标准 cordis 插件，导出 `name` 和 `apply`，只监听 `agent/pre-step`，从 payload 里读 `agent.session`。

### 方式一：宿主级（推荐）

在 profile 的 `cordis.patch.yml` 里加：

```yaml
- insert:
    - id: thinking-guard
      name: dsh-thinking-guard
      inject: [agents]
```

如果通过本地目录安装，把依赖指向插件目录：

```json
{
  "dependencies": {
    "dsh-thinking-guard": "link:./plugins/dsh-thinking-guard"
  },
  "dsh": {
    "profile": {
      "bundles": ["dsh-thinking-guard"]
    }
  }
}
```

### 方式二：preset 级

在某个 agent preset 的 `agent.cordis.yml` 里加一条，`name` 指向插件入口。preset 级只保护选中该 preset 的会话；复读退化是模型自身在长上下文下的行为，通常更适合宿主级。

## 配置

所有配置都有代码默认值。公开配置建议先保持 `dryRun: true`。

| 配置 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `minChars` | `400` | 思考块短于这个长度就不看 |
| `minRepeats` | `25` | 同一个单元至少重复这么多次 |
| `maxUnit` | `30` | 算作“重复单元”的最大字符数 |
| `minShare` | `0.20` | 重复部分至少占整块的比例 |
| `tailChars` | `4000` | 只看思考块尾部这么长 |
| `foldToolSteps` | `true` | 带工具调用的步骤也折叠 |
| `rotationGuard` | `true` | 短句轮换 / 英文碎片的第二把尺子 |
| `shortShareMin` | `0.35` | 极短段（≤3 词）占尾窗段数的比例下限 |
| `topUnitShareMin` | `0.50` | 最高频 5 段合计占尾窗段数的比例下限 |
| `maxRun` | `20` | 最长连续相同句达到此值即折叠；`0` 关闭 |
| `maxRunWarn` | `10` | 达到此值只记日志、不折叠 |
| `maxFoldsPerTurn` | `3` | 每轮最多折几次；`0` 不限制 |
| `maxFoldsPerSweep` | `0` | 单次扫描最多折几次；建议配 `2`，把积压摊到多步 |
| `dryRun` | `false` | 只诊断、不落地；公开配置默认 `true` |
| `debugFile` | 未设置 | 诊断日志路径；不设置则用宿主日志 |
| `includeSubagents` | `true` | 是否处理子代理会话 |

## 调判据

1. 先 `dryRun: true` 跑一段时间，看日志里命中多少次、命中长什么样。
2. 关注 `maxFoldsPerTurn` / `maxFoldsPerSweep`：折叠说明本身也可能被模型当成同构样本，限制每轮数量。
3. 确认后再把 `dryRun` 改成 `false`。

折叠失败不会影响本步：异常会被吞掉并记 `warn`，这一轮照常请求。

## 已知边界 / 它不解决什么

- 判据看的是**字符层面的重复**，不做语义判断。模型如果换着花样绕圈（每次措辞都不同），抓不到。
- 中英文都能匹配；切句用 `/[。！？!?\n]+|\.\s+/`，实义字符含 `A-Za-z0-9` 和汉字。
- **英文的 `maxUnit: 30` 偏小**：中文 30 字约一句话，英文 30 字符只有几个词。英文环境建议从 `80` 起试。
- **同句式换词抓不到**：判据要求完全相同的单元重复；`Let me check / Let me look / Let me verify` 各出现 10 次不会命中。
- 阈值是在真实中文长会话上校准的；英文样本少，使用前请先 `dryRun` 自行校准。
- 它不是上下文压缩器，也不是模型质量修复；只处理已经出现的复读块，且只影响模型可见历史。

## 兼容性

- 开发与测试环境：DSH `0.2.1-rc.3`。
- 依赖宿主内部事件结构（`agent/pre-step`、surface 节点、`session.header`）。这些属于实验性 API，DSH 升级后可能变化；升级前请先跑测试并开 `dryRun` 观察。

## 测试

```bash
node tests/detect.mjs
```

纯函数测试，不需要启动 DSH、不联网。

## License

MIT
