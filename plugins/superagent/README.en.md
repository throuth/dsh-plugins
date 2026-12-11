# superagent

**[中文](README.md) | English**

A DeepSeek Harness plugin that puts four superagent primitives inside DSH: ticket state machine, router board, attention funnel, and dual review with a budget guard.

> This is a DSH plugin, not a generic multi-agent orchestrator. It uses DSH tools, prompts, and optionally Agent Team. It also works with Agent Team disabled.

## Protocol

### Ticket states

| From | Allowed to | Trigger |
|---|---|---|
| `queued` | `working` / `cancelled` | `ticket_claim` / `ticket_status(action=cancel)` |
| `working` | `review` / `blocked` / `cancelled` | `ticket_report` / budget or explicit block / cancel |
| `review` | `done` / `working` / `blocked` / `cancelled` | both approvals / any rejection / manual / cancel |
| `blocked` | `queued` / `working` / `cancelled` | unblock / re-claim / cancel |
| `done` / `cancelled` | — | terminal |

Illegal transitions throw; they never silently change state.

### Budget

- Default `60k tokens / 30 minutes`; overridable per ticket.
- The timer starts at `ticket_claim`, which also records the cost-meter baseline for the session (`claimedBy.sessionId` / `baselineTokens`).
- If `ticket_report` omits `usedTokens`, it is derived from the session's current cost-meter total minus the baseline, with `tokensSource = "cost-meter"`. If cost-meter is unavailable, `usedTokens` is required and recorded as `"self-reported"`.
- Blocked reports may omit usage; it is recorded as `"none"` instead of masquerading as 0.
- Usage is `input + output + cacheRead + cacheWrite`; `reasoning` is already included in `output` and is not counted twice.
- Going over budget skips `review` and goes straight to `blocked` with `budget_exceeded`. Extending is a human decision.

### Dual review

- The owner self-reviews first: `role=self` (reviewer must be the claimer). This is an author check.
- A different worker performs the independent review: `role=independent` (reviewer must differ from the claimer).
- Any `reject` returns to `working`; both `approve` votes are required for `done`.
- Review records stay on the ticket for later inspection.

### Scope check

- `scope` is a list of allowed path prefixes; it is optional.
- When `scope` is set, `ticket_report` must include `files`; omitting it throws and keeps the ticket in `working`.
- If any reported file is outside `scope`, the ticket becomes `blocked` with `scope_violation`; a human must `unblock`.
- This is a post-hoc guard, not a filesystem sandbox.
- `files` is self-reported. It only checks “the report agrees with scope”; it is not audit evidence.

### Attention funnel, no heartbeat

- The prompt only shows `review`, `blocked`, and `working` tickets that exceeded their minute budget.
- Ordinary `working` tickets are not injected or announced.
- With no active tickets, the prompt section is empty and costs zero tokens.
- Everything is driven by tool calls and HTTP requests; there is no polling, cron, or heartbeat.

## Tools

| Tool | Purpose | Worker access |
|---|---|---|
| `ticket_new` | Create a ticket with title, goal, acceptance, scope, budget | No |
| `ticket_next` | Router view: attention list + dispatchable tickets (limited by `maxParallelWorkers`) | No |
| `ticket_claim` | Claim a queued ticket, enter `working`, start the timer | Yes |
| `ticket_report` | Submit summary + evidence, enter `review`; or report blocked | Yes |
| `ticket_review` | Record a `self` or `independent` review | Yes |
| `ticket_list` | List ticket summaries by status | Yes |
| `ticket_status` | Overview / detail / block / unblock / cancel | Yes |

Workers get `agent.ctx.tools.restrict({ deny: ['ticket_new', 'ticket_next'] })`; `execute` also enforces the same rule. The Router prompt is only injected for the lead.

## HTTP

- `GET /superagent/` — read-only board, manual refresh, no polling
- `GET /superagent/api/tickets?status=all` — tickets + attention list
- `GET /superagent/api/tickets?id=T-001` — one ticket
- `POST /superagent/api/tickets` — `{action: new|claim|report|review|block|unblock|cancel, ...}`
- `GET /superagent/api/events?limit=50&id=T-001` — append-only event log

## Data

Default directory: `~/.dsh/superagent/`, overridable with `DSH_SUPERAGENT_DIR`:

- `tickets.json` — ticket store (temp file + atomic rename)
- `events.jsonl` — append-only events
- `tickets.lock` — read-modify-write lock (15 seconds considered stale)
- `config.json` (optional):

```json
{
  "enabled": true,
  "defaultBudget": { "tokens": 60000, "minutes": 30 },
  "maxParallelWorkers": 2,
  "maxNext": 3,
  "maxAttention": 5,
  "boardTitle": "Superagent board"
}
```

## Install

Clone the repository, then link the plugin into a DSH profile:

```powershell
Set-Location "$env:USERPROFILE\.dsh\profiles\desktop"
npm install "link:<repo>/plugins/superagent"
```

Add `dsh-superagent` to `dsh.profile.bundles` in the profile `package.json`, then restart DSH.

The plugin does not enable Agent Team automatically. Agent Team remains experimental; enable it separately if needed. Tools, board, and state machine work without it.

## Tests

```powershell
Set-Location <repo>\plugins\superagent
node tests/offline.mjs
node tests/apply.mjs
```

Tests use temporary data directories and do not touch `~/.dsh/superagent/`.

## What it does not solve

- It is not a generic multi-agent framework; it depends on DSH tools, prompts, and optionally Agent Team.
- Budgets use the cost-meter delta, but measure volume rather than money: `input + output + cacheRead + cacheWrite` are summed, so cheap cache reads can exhaust the quota before the spend does.
- Claiming two tickets in the same session double-counts the overlapping interval, because the baseline is taken per session at claim time. Workers with their own sessions do not hit this.
- When cost-meter is unavailable the budget falls back to self-reported usage. High-risk operations should still be blocked or kept manual.
- It is not a scheduler: no heartbeat, polling, or cron. Tickets advance through tool calls and human actions.
- It is not a filesystem sandbox: `scope` is post-hoc, and `files` is self-reported.
- It has no worktree lock: Agent Team teammates share one checkout; code-changing tickets must be serialized (controlled by `maxParallelWorkers`).

## Compatibility

- Developed and tested against DSH `0.2.1-rc.3`.
- Relies on DSH `tools` / `systemPrompt` / `webServer` / `agents` services, which are experimental APIs and may change.

## Rollback

Remove `dsh-superagent` from the profile `bundles` and restart DSH. Data remains in `~/.dsh/superagent/`; delete it when no longer needed.

## License

MIT
