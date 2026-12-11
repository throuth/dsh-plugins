# Superagent 工单骨架（DSH 插件）

**[English](README.en.md) | 中文**

把 superagent 的四块核心放进 DSH 内部，不装外部 worker、不跑定时扫描：

1. **Ticket 状态机**：`queued → working → review → done`，异常走 `blocked / cancelled`。
2. **Router / 任务看板**：`ticket_next` 只给派发包和注意力清单；`/superagent/` 是只读看板。
3. **注意力漏斗**：只把 `review`、`blocked`、超时 `working` 抛给人，不播报普通进度。
4. **双审与预算**：执行人自审 + 另一个 worker 独立复核，都通过才 `done`；超预算直接 `blocked`，不自动追加。

> 这是 DSH 插件，不是通用多 agent 编排器。它复用 DSH 的工具、提示词和 Agent Team；不开 Agent Team 也能使用工具、看板和状态机。

## 协议

### 状态机

| 当前 | 允许流转到 | 触发 |
| --- | --- | --- |
| `queued` | `working` / `cancelled` | `ticket_claim` / `ticket_status(action=cancel)` |
| `working` | `review` / `blocked` / `cancelled` | `ticket_report` / 超预算或 blockedReason / cancel |
| `review` | `done` / `working` / `blocked` / `cancelled` | 双审通过 / 任一驳回 / 人工 / cancel |
| `blocked` | `queued` / `working` / `cancelled` | unblock / 重新认领 / cancel |
| `done` / `cancelled` | — | 终态 |

非法流转直接抛错，不会静默改状态。

### 预算

- 默认 `60k tokens / 30 分钟`，建单时可覆盖。
- `ticket_claim` 开始计时，并记录 cost-meter 的会话 token 基线（`claimedBy.sessionId` / `baselineTokens`）。
- `ticket_report` 省略 `usedTokens` 时，自动取 cost-meter 同一会话的当前累计值减基线，`tokensSource` 记为 `cost-meter`；cost-meter 不可用时必须显式上报（记为 `self-reported`）。
- blocked 报告可省略用量，记为 `none`，不会被当成“真实消耗 0”。
- 用量口径：`input + output + cacheRead + cacheWrite`；`reasoning` 已包含在 `output` 里，不重复计。
- 超预算不进入 `review`，直接 `blocked`，原因 `budget_exceeded`。是否追加由人决定。

### 双审

- 执行人先自审：`role=self`（reviewer 必须等于认领人）。这一票是作者确认，真正的门是独立复核。
- 另一个 worker 独立复核：`role=independent`（reviewer 必须不同于认领人）。
- 任意一次 `reject` 退回 `working`；两个 `approve` 才 `done`。
- 复核记录全部留在工单里，便于事后追。

### scope 校验

- 建单时 `scope` 写允许的目录/文件前缀，可省略。
- `scope` 非空时，`ticket_report` 必须给出 `files`；省略会直接报错退回 `working`，补上再交。
- `ticket_report` 的 `files` 只要有一条不在 `scope` 下，直接 `blocked`（原因 `scope_violation`），由人确认后 `unblock`。
- 这是事后拦截，不是文件系统沙箱；防的是“跑完才发现越界”，不是恶意绕过。
- `files` 同样是自述：少报、错报都可能通过校验。它只保证“自述和 scope 一致”，不是审计证据。

### 注意力漏斗与“不心跳”

- 提示词里只出现：`review`、`blocked`、超出分钟预算的 `working`。
- 普通 `working` 不出现，也不主动播报。
- 没有活跃工单时，提示词段落返回空串，零 token 开销。
- 全部由工具调用 / HTTP 请求驱动；插件里没有轮询、没有 cron。

## 工具

| 工具 | 作用 | worker 可用 |
| --- | --- | --- |
| `ticket_new` | 建单，写标题/目标/验收/范围/预算 | 否 |
| `ticket_next` | Router 取注意力清单 + 可派发包（受 `maxParallelWorkers` 限制） | 否 |
| `ticket_claim` | 认领 queued，进入 working 并开始计时 | 是 |
| `ticket_report` | 交 summary + evidence，进 review；也可报 blocked | 是 |
| `ticket_review` | 记录 self / independent 复核 | 是 |
| `ticket_list` | 按状态列工单摘要 | 是 |
| `ticket_status` | 总览 / 详情 / block / unblock / cancel | 是 |

worker 通过 `agent.ctx.tools.restrict({ deny: ['ticket_new', 'ticket_next'] })` 收窄工具面，`execute` 里还有一层兜底。Router 提示同样只注入 lead。

## HTTP

- `GET /superagent/`：看板（手动刷新，无轮询）
- `GET /superagent/api/tickets?status=all`：工单 + 注意力清单
- `GET /superagent/api/tickets?id=T-001`：单张工单
- `POST /superagent/api/tickets`：`{action: new|claim|report|review|block|unblock|cancel, ...}`
- `GET /superagent/api/events?limit=50&id=T-001`：追加事件日志

## 数据

默认目录 `~/.dsh/superagent/`，可用 `DSH_SUPERAGENT_DIR` 覆盖：

- `tickets.json`：工单库（临时文件 + rename 原子替换）
- `events.jsonl`：只追加事件流
- `tickets.lock`：读改写串行锁（15 秒视为过期）
- `config.json`（可选）：

```json
{
  "enabled": true,
  "defaultBudget": { "tokens": 60000, "minutes": 30 },
  "maxParallelWorkers": 2,
  "maxNext": 3,
  "maxAttention": 5,
  "boardTitle": "Superagent 任务看板"
}
```

## 安装

这是一个本地 DSH 插件。克隆仓库后，把插件目录链接进 profile：

```powershell
Set-Location "$env:USERPROFILE\.dsh\profiles\desktop"
npm install "link:<repo>/plugins/superagent"
```

然后把 `dsh-superagent` 加进 profile `package.json` 的 `dsh.profile.bundles`，重启 DSH。

插件不会自动开启 Agent Team；Agent Team 仍是实验特性，按需在 DSH 里单独打开。不开也能用：工具、看板、状态机都独立工作。

## 运行测试

```powershell
Set-Location <repo>\plugins\superagent
node tests/offline.mjs   # 状态机 / 预算 / 双审 / 注意力 / 事件
node tests/apply.mjs     # 工具注册 / 路由 / 提示词 / worker 门控
```

测试使用临时数据目录，不会碰 `~/.dsh/superagent/`。

## 它不解决什么

- 不是通用多 agent 框架；它依赖 DSH 的工具、提示词和 Agent Team。
- 预算走 cost-meter 实测差值，但口径是“体积”不是“成本”：`input + output + cacheRead + cacheWrite` 一起算；缓存读单价低但量大，额度会先于费用耗尽。要按钱卡，得先换算成等效成本。
- 同一会话连认两张工单会重复计量：`baselineTokens` 在 claim 时按会话拍下，两张单各自 report 都会把重叠区间算进去；worker 各开各的会话不会遇到。
- cost-meter 不可用时退化为自报，仍可能虚报；高风险管理（删除、发布、权限、记忆）应由人 `block` 或不做自动派发。
- 不是调度器：没有心跳、轮询或 cron，工单靠工具调用和人工操作推进。
- 不是文件系统沙箱：`scope` 是事后拦截，`files` 是自述，不能当审计证据。
- 没有 worktree 锁：Agent Team 的 teammate 共享同一个 checkout，会改代码的工单需要串行（由 `maxParallelWorkers` 控制）。

## 兼容性

- 开发与测试环境：DSH `0.2.1-rc.3`。
- 依赖 DSH 的 `tools` / `systemPrompt` / `webServer` / `agents` 服务；这些属于实验性 API，升级后可能变化。

## 回滚

从 profile 的 `bundles` 移除 `dsh-superagent` 并重启 DSH。数据保留在 `~/.dsh/superagent/`；确认不需要后删除该目录即可。

## License

MIT
