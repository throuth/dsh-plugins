/**
 * Host half of dsh-superagent.
 *
 * 四件事，都在 DSH 内部完成，不依赖外部 worker / 轮询：
 *  1. Ticket 状态机：queued → working → review → done，异常走 blocked / cancelled。
 *  2. Router / 任务看板：ticket_next 只给派发包和注意力清单；/superagent/ 提供只读看板。
 *  3. 注意力漏斗：只把 review / blocked / 超时 working 注入提示，不播报普通进度。
 *  4. 双审与预算：self + independent 都通过才 done；超预算直接 blocked，不自动追加。
 *
 * 子代理（worker）可以用 claim / report / review，但不能建单和派单；
 * 提示词与 persona / 印象卡 / 账本一样，对 worker 一律不注入。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createStore, STATES } from './lib/tickets.js'

export const name = 'superagent'
export const inject = ['webServer', 'tools', 'systemPrompt', 'agents']

const DEFAULT_BUDGET = Object.freeze({ tokens: 60000, minutes: 30 })
const LEAD_ONLY = new Set(['ticket_new', 'ticket_next'])
const STATUS_LABEL = Object.freeze({
  queued: '待派发',
  working: '执行中',
  review: '复核中',
  done: '已完成',
  blocked: '已阻塞',
  cancelled: '已取消',
})

function dataDir() {
  const override = process.env.DSH_SUPERAGENT_DIR && process.env.DSH_SUPERAGENT_DIR.trim()
  return override
    ? path.resolve(override)
    : path.join(os.homedir(), '.dsh', 'superagent')
}

const CONFIG_FILE = () => path.join(dataDir(), 'config.json')

const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  defaultBudget: DEFAULT_BUDGET,
  maxParallelWorkers: 2,
  maxNext: 3,
  maxAttention: 5,
  boardTitle: 'Superagent 任务看板',
})

function clampInt(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.floor(number)))
}

function normalizeConfig(raw) {
  const value = raw && typeof raw === 'object' ? raw : {}
  const budget = value.budget && typeof value.budget === 'object' ? value.budget : {}
  return {
    enabled: value.enabled !== false,
    defaultBudget: {
      tokens: clampInt(budget.tokens, DEFAULT_BUDGET.tokens, 1000, 10_000_000),
      minutes: clampInt(budget.minutes, DEFAULT_BUDGET.minutes, 1, 1440),
    },
    maxParallelWorkers: clampInt(value.maxParallelWorkers, DEFAULT_CONFIG.maxParallelWorkers, 0, 16),
    maxNext: clampInt(value.maxNext, DEFAULT_CONFIG.maxNext, 1, 10),
    maxAttention: clampInt(value.maxAttention, DEFAULT_CONFIG.maxAttention, 1, 20),
    boardTitle: typeof value.boardTitle === 'string' && value.boardTitle.trim()
      ? value.boardTitle.trim()
      : DEFAULT_CONFIG.boardTitle,
  }
}

function readConfig() {
  try {
    return normalizeConfig(JSON.parse(fs.readFileSync(CONFIG_FILE(), 'utf8')))
  } catch {
    return normalizeConfig({})
  }
}

/**
 * 子代理门控：teammate 或普通 subagent 都算 worker。
 * 没装 Agent Teams 时 tryMembership 不存在，按 session origin 判断。
 */
function isWorkerAgent(ctx, agent) {
  if (!agent) return false
  try {
    const teams = ctx?.get?.('agentTeams') ?? ctx?.agentTeams
    const membership = teams?.tryMembership?.(agent)
    if (membership) return membership.role !== 'lead'
    return agent?.session?.header?.origin === 'subagent'
  } catch {
    return false
  }
}

function agentLabel(agent) {
  const header = agent?.session?.header
  return String(header?.id || agent?.name || 'unknown')
}

/** 当前会话 id；cost-meter 的 getSessionCost 直接拿它查账。 */
function sessionIdOf(exec) {
  return String(exec?.agent?.session?.header?.id || '')
}

/** 可选获取 cost-meter；没装或未就绪时返回 null，不影响插件加载。 */
function costMeterOf(ctx) {
  try {
    return ctx?.get?.('costMeter') ?? null
  } catch {
    return null
  }
}

/**
 * cost-meter 的 own 桶换算成预算口径：input + output + cacheRead + cacheWrite。
 * reasoning 已包含在 output 里，不重复计。
 */
function tokensOf(cost) {
  const own = cost?.own
  if (!own || typeof own !== 'object') return null
  const total = Number(own.input ?? 0) + Number(own.output ?? 0)
    + Number(own.cacheRead ?? 0) + Number(own.cacheWrite ?? 0)
  return Number.isFinite(total) ? Math.floor(total) : null
}

/** 读取会话当前累计 token；不可用或查询失败返回 null。 */
async function sessionTokensOf(ctx, sessionId) {
  if (!sessionId) return null
  const meter = costMeterOf(ctx)
  if (typeof meter?.getSessionCost !== 'function') return null
  try {
    return tokensOf(await meter.getSessionCost(sessionId))
  } catch {
    return null
  }
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]))
}

function sendJson(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  response.end(body)
}

async function readBody(request) {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return {}
  }
}

function budgetText(budget) {
  return `${Math.round(budget.tokens / 1000)}k tokens / ${budget.minutes} 分钟`
}

/** 用量来源标注：让看板不再把“没报”伪装成“用了 0”。 */
function tokensSourceText(ticket) {
  const source = ticket?.result?.tokensSource ?? ticket?.budget?.tokensSource
  if (source === 'cost-meter') return '，cost-meter 实测'
  if (source === 'self-reported') return '，自报'
  if (source === 'none') return '，未上报'
  return ''
}

function ticketLine(ticket) {
  return `${ticket.id} [${ticket.status}/${ticket.priority}] ${ticket.title}`
}

function detailText(ticket) {
  const lines = [
    `${ticket.id} · ${STATUS_LABEL[ticket.status] || ticket.status} · ${ticket.priority}`,
    `标题：${ticket.title}`,
    `目标：${ticket.goal}`,
    `预算：${budgetText(ticket.budget)}（已用 ${ticket.budget.usedTokens} tokens${tokensSourceText(ticket)}）`,
  ]
  if (ticket.acceptance?.length) lines.push(`验收：${ticket.acceptance.join('；')}`)
  if (ticket.scope?.length) lines.push(`范围：${ticket.scope.join('、')}`)
  if (ticket.claimedBy) lines.push(`执行人：${ticket.claimedBy.name}`)
  if (ticket.result) {
    lines.push(`报告：${ticket.result.summary || '（无 summary）'}`)
    if (ticket.result.evidence?.length) lines.push(`证据：${ticket.result.evidence.join('；')}`)
    if (ticket.result.files?.length) lines.push(`文件：${ticket.result.files.join('、')}`)
  }
  if (ticket.blocked) lines.push(`阻塞：${ticket.blocked.reason}｜${ticket.blocked.need}`)
  if (ticket.reviews?.length) {
    lines.push(`复核：${ticket.reviews.map((item) => `${item.reviewer}(${item.role})=${item.verdict}`).join('；')}`)
  }
  return lines.join('\n')
}

function dispatchText(ticket) {
  const lines = [
    `${ticket.id} [${ticket.priority}] ${ticket.title}`,
    `  goal: ${ticket.goal}`,
    `  预算: ${budgetText(ticket.budget)}`,
  ]
  if (ticket.acceptance?.length) lines.push(`  验收: ${ticket.acceptance.join('；')}`)
  if (ticket.scope?.length) lines.push(`  范围: ${ticket.scope.join('、')}`)
  lines.push(`  → 先 ticket_claim(id="${ticket.id}", worker=<执行人>)`)
  return lines.join('\n')
}

/**
 * 注意力漏斗的提示词版本：没有活跃工单就返回空串，避免每轮固定 token 开销。
 * 只注入 review / blocked / 超时 working，不列普通 working。
 */
function routerDigest(config, store) {
  const tickets = store.readSync().tickets
  const active = tickets.filter((ticket) => ticket.status !== 'done' && ticket.status !== 'cancelled')
  if (active.length === 0) return ''
  const counts = {}
  for (const state of STATES) counts[state] = 0
  for (const ticket of active) counts[ticket.status] += 1
  const attention = store.summarySync().attention.slice(0, config.maxAttention)
  // 没有待处理、也没有可派发的工单时不注入，避免每轮固定 token 开销。
  if (attention.length === 0 && counts.queued === 0) return ''

  const lines = [
    '## Superagent 工单',
    `队列 ${counts.queued} · 执行中 ${counts.working} · 复核 ${counts.review} · 阻塞 ${counts.blocked}`,
  ]
  if (attention.length > 0) {
    lines.push('需要处理：')
    for (const item of attention) {
      lines.push(`- ${item.id} [${item.kind}] ${item.reason} · ${item.title}`)
    }
  } else {
    lines.push('当前没有需要人处理的工单。')
  }
  if (counts.queued > 0) {
    lines.push(`可派发 ${counts.queued} 张：先用 ticket_next 取派发包，再 ticket_claim。`)
  }
  lines.push('规则：Router 只派单不代做；验收只读 report 的 summary/evidence；无证据不到 done；超预算停成 blocked，不自动加；没有新工单不轮询。')
  return lines.join('\n')
}

function boardHtml(title) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: dark; --bg:#0f1115; --panel:#171a21; --line:#2a2f3a; --text:#e6e9ef; --muted:#8b93a7; --accent:#5b8cff; }
  * { box-sizing: border-box; }
  body { margin:0; padding:20px; background:var(--bg); color:var(--text); font:14px/1.6 "Segoe UI", "Microsoft YaHei", sans-serif; }
  header { display:flex; align-items:center; gap:12px; margin-bottom:14px; }
  h1 { font-size:18px; margin:0; }
  button { background:var(--panel); color:var(--text); border:1px solid var(--line); border-radius:6px; padding:5px 10px; cursor:pointer; }
  button:hover { border-color:var(--accent); }
  #attention { margin-bottom:14px; padding:10px 12px; border:1px solid #5a4a1f; background:#241f12; border-radius:8px; }
  #attention:empty { display:none; }
  #attention div { color:#f0c869; }
  .board { display:grid; grid-template-columns:repeat(6, minmax(180px, 1fr)); gap:10px; align-items:start; }
  .col { background:var(--panel); border:1px solid var(--line); border-radius:8px; padding:10px; min-height:120px; }
  .col h2 { font-size:13px; margin:0 0 8px; color:var(--muted); display:flex; justify-content:space-between; }
  .card { border:1px solid var(--line); border-radius:6px; padding:8px; margin-bottom:8px; background:#11141a; }
  .card .id { color:var(--accent); font-size:12px; }
  .card .title { margin:2px 0 4px; font-weight:600; }
  .card .meta { color:var(--muted); font-size:12px; }
  .card .block { margin-top:4px; color:#e08e6d; font-size:12px; }
  .card .actions { margin-top:6px; display:flex; gap:6px; }
  .empty { color:var(--muted); font-size:12px; }
</style>
</head>
<body>
<header>
  <h1>${escapeHtml(title)}</h1>
  <button id="refresh">刷新</button>
  <span id="updated" class="meta"></span>
</header>
<div id="attention"></div>
<div class="board" id="board"></div>
<script>
(function () {
  var LABEL = { queued: '待派发', working: '执行中', review: '复核中', done: '已完成', blocked: '已阻塞', cancelled: '已取消' };
  var ORDER = ['queued', 'working', 'review', 'blocked', 'done', 'cancelled'];
  var esc = function (value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  };
  var post = function (payload) {
    return fetch('/superagent/api/tickets', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }).then(function (response) { return response.json(); });
  };
  var act = function (action, id) {
    var payload = { action: action, id: id };
    if (action === 'cancel') payload.reason = '看板取消';
    post(payload).then(load);
  };
  var card = function (ticket) {
    var html = '<div class="card">';
    var source = ticket.result && ticket.result.tokensSource;
    var sourceText = source === 'cost-meter' ? ' · 实测'
      : source === 'self-reported' ? ' · 自报'
      : source === 'none' ? ' · 未上报' : '';
    html += '<div class="id">' + esc(ticket.id) + ' · ' + esc(ticket.priority) + '</div>';
    html += '<div class="title">' + esc(ticket.title) + '</div>';
    html += '<div class="meta">' + esc((ticket.budget.usedTokens || 0) + ' / ' + ticket.budget.tokens + ' tokens' + sourceText) + '</div>';
    if (ticket.claimedBy) html += '<div class="meta">执行人：' + esc(ticket.claimedBy.name) + '</div>';
    if (ticket.blocked) html += '<div class="block">' + esc(ticket.blocked.reason) + '</div>';
    if (ticket.result && ticket.result.summary) html += '<div class="meta">' + esc(ticket.result.summary) + '</div>';
    html += '<div class="actions">';
    if (ticket.status === 'queued') html += '<button data-act="claim" data-id="' + esc(ticket.id) + '">认领</button>';
    if (ticket.status === 'blocked') html += '<button data-act="unblock" data-id="' + esc(ticket.id) + '">解除阻塞</button>';
    if (ticket.status !== 'done' && ticket.status !== 'cancelled') {
      html += '<button data-act="cancel" data-id="' + esc(ticket.id) + '">取消</button>';
    }
    html += '</div></div>';
    return html;
  };
  var render = function (data) {
    var attention = document.getElementById('attention');
    if (data.attention && data.attention.length) {
      attention.innerHTML = '<div>需要处理：' + data.attention.map(function (item) {
        return esc(item.id + ' ' + item.reason);
      }).join(' · ') + '</div>';
    } else {
      attention.innerHTML = '';
    }
    var board = document.getElementById('board');
    board.innerHTML = ORDER.map(function (status) {
      var list = (data.tickets || []).filter(function (ticket) { return ticket.status === status; });
      return '<div class="col"><h2><span>' + esc(LABEL[status]) + '</span><span>' + list.length + '</span></h2>'
        + (list.length ? list.map(card).join('') : '<div class="empty">—</div>')
        + '</div>';
    }).join('');
    document.getElementById('updated').textContent = '更新于 ' + new Date().toLocaleTimeString();
  };
  var load = function () {
    fetch('/superagent/api/tickets?status=all').then(function (response) { return response.json(); }).then(render);
  };
  document.getElementById('board').addEventListener('click', function (event) {
    var target = event.target;
    if (!target || target.tagName !== 'BUTTON') return;
    act(target.getAttribute('data-act'), target.getAttribute('data-id'));
  });
  document.getElementById('refresh').addEventListener('click', load);
  load();
})();
</script>
</body>
</html>`
}

export function apply(ctx) {
  let config = readConfig()
  const store = createStore({ dir: dataDir(), defaultBudget: config.defaultBudget })

  const registerTool = (definition) => ctx.effect(
    () => ctx.tools.register(definition),
    `superagent: tool ${definition.name}`,
  )

  const registerRoute = (pathname, handler) => ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path: pathname, handler }),
    `superagent: route ${pathname}`,
  )

  function guard(toolName, exec) {
    config = readConfig()
    if (!config.enabled) {
      return { ok: false, message: 'Superagent 已在设置里关闭（~/.dsh/superagent/config.json）。' }
    }
    if (LEAD_ONLY.has(toolName) && isWorkerAgent(ctx, exec?.agent)) {
      return { ok: false, message: '子代理不能建单或派单；只做被派到的工单。' }
    }
    return null
  }

  // —— 1. 建单 ——
  registerTool({
    name: 'ticket_new',
    description: '新建一张 Superagent 工单（queued）。只写标题/目标/验收/范围/预算，不写实现细节。'
      + '预算默认 60k tokens / 30 分钟；超出会在报告时直接 blocked，不会自动追加。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        title: { type: 'string', description: '一句话标题。' },
        goal: { type: 'string', description: '一句话目标（什么算做成）。' },
        acceptance: {
          type: 'array',
          items: { type: 'string' },
          description: '验收标准，尽量是确定性命令或可检查结果。',
        },
        scope: {
          type: 'array',
          items: { type: 'string' },
          description: '允许碰的目录/文件范围。',
        },
        priority: { type: 'string', enum: ['high', 'normal', 'low'], description: '优先级，默认 normal。' },
        budget: {
          type: 'object',
          additionalProperties: false,
          properties: {
            tokens: { type: 'number', description: 'token 预算。' },
            minutes: { type: 'number', description: '分钟预算。' },
          },
        },
      },
      required: ['title', 'goal'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          message: { type: 'string' },
          id: { type: 'string' },
        },
        required: ['ok', 'message'],
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    timeoutMs: 20000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const denied = guard('ticket_new', exec)
      if (denied) return denied
      try {
        const ticket = await store.create({
          ...args,
          budget: args.budget ?? config.defaultBudget,
          createdBy: 'lead',
        })
        return {
          ok: true,
          id: ticket.id,
          message: `已建单 ${ticket.id}｜${ticket.priority}｜${budgetText(ticket.budget)}｜${ticket.title}`,
        }
      } catch (error) {
        return { ok: false, message: String(error?.message || error) }
      }
    },
  })

  // —— 2. Router：取派发包 + 注意力清单 ——
  registerTool({
    name: 'ticket_next',
    description: 'Router 专用。先返回需要人处理的工单（review/blocked/超时），再按优先级返回可派发的 queued 工单。'
      + '受 maxParallelWorkers 限制；working 满额时不再派发。不读 worker 全文。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: { type: 'number', description: '最多返回几张可派发工单，默认取配置 maxNext。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          message: { type: 'string' },
        },
        required: ['ok', 'message'],
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    timeoutMs: 20000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const denied = guard('ticket_next', exec)
      if (denied) return denied
      try {
        const limit = Number.isFinite(Number(args.limit)) ? Number(args.limit) : config.maxNext
        const result = store.next(limit, config.maxParallelWorkers)
        const lines = []
        if (result.attention.length) {
          lines.push('需要处理：')
          for (const item of result.attention.slice(0, config.maxAttention)) {
            lines.push(`- ${item.id} [${item.kind}] ${item.reason} · ${item.title}`)
          }
        } else {
          lines.push('没有需要处理的复核/阻塞工单。')
        }
        if (result.dispatch.length) {
          lines.push('', '可派发：', ...result.dispatch.map(dispatchText))
        } else if (result.slots <= 0) {
          lines.push('', `没有空闲并行槽（working ${result.working}/${config.maxParallelWorkers}）。`)
        } else {
          lines.push('', '没有可派发的 queued 工单。')
        }
        lines.push('', '派发后只读 report 的 summary/evidence，不回读 worker 全文。')
        return { ok: true, message: lines.join('\n') }
      } catch (error) {
        return { ok: false, message: String(error?.message || error) }
      }
    },
  })

  // —— 3. 认领 ——
  registerTool({
    name: 'ticket_claim',
    description: '认领一张 queued 工单，状态变为 working 并开始计时预算。worker 或 lead 都可以调用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: '工单 id，例如 T-001。' },
        worker: { type: 'string', description: '执行人名称；省略时取当前会话 id。' },
      },
      required: ['id'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          message: { type: 'string' },
          id: { type: 'string' },
        },
        required: ['ok', 'message'],
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    timeoutMs: 20000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const denied = guard('ticket_claim', exec)
      if (denied) return denied
      try {
        const worker = String(args.worker || '').trim() || agentLabel(exec?.agent)
        // 认领时拍下 cost-meter 基线，报告时用差值算这一单的真实用量。
        const sessionId = sessionIdOf(exec)
        const baselineTokens = await sessionTokensOf(ctx, sessionId)
        const ticket = await store.claim(args.id, worker, { sessionId, baselineTokens })
        return {
          ok: true,
          id: ticket.id,
          message: `已认领 ${ticket.id}｜${worker}｜${budgetText(ticket.budget)}｜${ticket.title}`,
        }
      } catch (error) {
        return { ok: false, message: String(error?.message || error) }
      }
    },
  })

  // —— 4. 交报告 ——
  registerTool({
    name: 'ticket_report',
    description: '交工单报告：working → review。必须给 summary 和至少一条 evidence（真实跑过的命令/测试/文件路径）。'
      + 'usedTokens 省略时自动取 cost-meter 实测差值；实测和自报都没有会被拒绝。'
      + '超出预算会直接 blocked；做不下去时传 blockedReason，由 Router/人决定。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: '工单 id。' },
        summary: { type: 'string', description: '一句话结果。' },
        evidence: {
          type: 'array',
          items: { type: 'string' },
          description: '至少一条可验证证据，例如 "node --test tests/offline.mjs 全绿"。',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: '改了哪些文件。',
        },
        usedTokens: { type: 'number', description: '实际 token 用量；省略时自动取 cost-meter 实测差值，取不到则必填（blocked 报告可省略）。' },
        spentMinutes: { type: 'number', description: '实际耗时分钟；省略则按 claim 时间算。' },
        blockedReason: { type: 'string', description: '做不下去的原因；传了就转 blocked。' },
        blockedNeed: { type: 'string', description: '需要人提供什么。' },
      },
      required: ['id'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          message: { type: 'string' },
          id: { type: 'string' },
        },
        required: ['ok', 'message'],
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    timeoutMs: 20000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const denied = guard('ticket_report', exec)
      if (denied) return denied
      try {
        const payload = { ...args }
        if (payload.usedTokens == null && payload.tokens == null) {
          // 没自报就查 cost-meter：认领时的基线到现在的差值。
          const claimed = store.getSync(args.id)?.claimedBy
          const current = claimed?.sessionId && claimed?.baselineTokens != null
            ? await sessionTokensOf(ctx, claimed.sessionId)
            : null
          if (current != null) {
            payload.usedTokens = Math.max(0, current - claimed.baselineTokens)
            payload.tokensSource = 'cost-meter'
          }
        }
        const ticket = await store.report(args.id, payload)
        if (ticket.status === 'blocked') {
          return {
            ok: true,
            id: ticket.id,
            message: `${ticket.id} 已转 blocked：${ticket.blocked.reason}｜${ticket.blocked.need}`,
          }
        }
        return {
          ok: true,
          id: ticket.id,
          message: `${ticket.id} 已交复核（review，${ticket.budget.usedTokens} tokens${tokensSourceText(ticket)}）。请另一个 worker 做独立复核，执行人可先自审。`,
        }
      } catch (error) {
        return { ok: false, message: String(error?.message || error) }
      }
    },
  })

  // —— 5. 复核（双审） ——
  registerTool({
    name: 'ticket_review',
    description: '复核 review 中的工单。需要 self（执行人）+ independent（另一个 worker）都 approve 才 done；'
      + '任一 reject 退回 working。独立复核人必须与执行人不同。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: '工单 id。' },
        reviewer: { type: 'string', description: '复核人名称；必须与执行人可区分。' },
        role: {
          type: 'string',
          enum: ['self', 'independent'],
          description: '省略时按 reviewer 是否等于执行人自动判断。',
        },
        verdict: { type: 'string', enum: ['approve', 'reject'], description: '通过或驳回。' },
        note: { type: 'string', description: '一句复核意见，驳回时写清缺口。' },
      },
      required: ['id', 'reviewer', 'verdict'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          message: { type: 'string' },
          id: { type: 'string' },
        },
        required: ['ok', 'message'],
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    timeoutMs: 20000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const denied = guard('ticket_review', exec)
      if (denied) return denied
      try {
        const ticket = await store.review(args.id, args)
        if (ticket.status === 'done') {
          return { ok: true, id: ticket.id, message: `${ticket.id} 双审通过，已 done。` }
        }
        if (ticket.status === 'working') {
          return { ok: true, id: ticket.id, message: `${ticket.id} 被驳回，已退回 working。` }
        }
        const hasSelf = ticket.reviews.some((item) => item.role === 'self' && item.verdict === 'approve')
        const hasIndependent = ticket.reviews.some((item) => item.role === 'independent' && item.verdict === 'approve')
        const missing = hasSelf ? '独立复核' : hasIndependent ? '执行人自审' : '自审 + 独立复核'
        return {
          ok: true,
          id: ticket.id,
          message: `${ticket.id} 已记录 ${args.reviewer} 的复核，仍缺：${missing}。`,
        }
      } catch (error) {
        return { ok: false, message: String(error?.message || error) }
      }
    },
  })

  // —— 6. 列表 ——
  registerTool({
    name: 'ticket_list',
    description: '列工单，可按状态过滤。只给摘要，不读 worker 全文。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: {
          type: 'string',
          enum: ['all', ...STATES],
          description: '默认 all。',
        },
        limit: { type: 'number', description: '最多几条，默认 20。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          message: { type: 'string' },
        },
        required: ['ok', 'message'],
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    timeoutMs: 20000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const denied = guard('ticket_list', exec)
      if (denied) return denied
      try {
        const tickets = store.listSync({
          status: args.status || 'all',
          limit: Number(args.limit) || 20,
        })
        if (tickets.length === 0) return { ok: true, message: '没有符合条件的工单。' }
        return { ok: true, message: tickets.map(ticketLine).join('\n') }
      } catch (error) {
        return { ok: false, message: String(error?.message || error) }
      }
    },
  })

  // —— 7. 状态 / 人工操作 ——
  registerTool({
    name: 'ticket_status',
    description: '不带 id 看总览与注意力清单；带 id 看详情。action=block|unblock|cancel 用于人工干预。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: '工单 id；省略则返回总览。' },
        action: {
          type: 'string',
          enum: ['inspect', 'block', 'unblock', 'cancel'],
          description: '默认 inspect。',
        },
        reason: { type: 'string', description: 'block/cancel 的原因。' },
        need: { type: 'string', description: 'block 时需要人提供什么。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          message: { type: 'string' },
          id: { type: 'string' },
        },
        required: ['ok', 'message'],
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    timeoutMs: 20000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const denied = guard('ticket_status', exec)
      if (denied) return denied
      try {
        if (!args.id) {
          const summary = store.summarySync()
          const counts = summary.counts
          const lines = [
            `总计 ${counts.total}｜queued ${counts.queued}｜working ${counts.working}｜review ${counts.review}`
              + `｜blocked ${counts.blocked}｜done ${counts.done}｜cancelled ${counts.cancelled}`,
          ]
          if (summary.attention.length === 0) {
            lines.push('没有需要人处理的工单。')
          } else {
            lines.push('需要处理：')
            for (const item of summary.attention.slice(0, config.maxAttention)) {
              lines.push(`- ${item.id} [${item.kind}] ${item.reason} · ${item.title}`)
            }
          }
          return { ok: true, message: lines.join('\n') }
        }
        const action = args.action || 'inspect'
        if (action === 'block') {
          const ticket = await store.block(args.id, args.reason, args.need, agentLabel(exec?.agent))
          return { ok: true, id: ticket.id, message: `${ticket.id} 已 blocked：${ticket.blocked.reason}` }
        }
        if (action === 'unblock') {
          const ticket = await store.unblock(args.id, agentLabel(exec?.agent))
          return { ok: true, id: ticket.id, message: `${ticket.id} 已解除阻塞，回到 queued。` }
        }
        if (action === 'cancel') {
          const ticket = await store.cancel(args.id, args.reason, agentLabel(exec?.agent))
          return { ok: true, id: ticket.id, message: `${ticket.id} 已取消。` }
        }
        const ticket = store.getSync(args.id)
        if (!ticket) return { ok: false, message: `找不到工单：${args.id}` }
        return { ok: true, id: ticket.id, message: detailText(ticket) }
      } catch (error) {
        return { ok: false, message: String(error?.message || error) }
      }
    },
  })

  // —— HTTP：看板与 API（全部按需读取，无定时器） ——
  registerRoute('/superagent/', async (request, response) => {
    const body = boardHtml(readConfig().boardTitle)
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
    })
    response.end(body)
  })

  registerRoute('/superagent/api/tickets', async (request, response) => {
    const url = new URL(request.url, 'http://localhost')
    if (request.method === 'GET') {
      try {
        const status = url.searchParams.get('status') || 'all'
        const id = url.searchParams.get('id')
        if (id) {
          const ticket = store.getSync(id)
          if (!ticket) return sendJson(response, 404, { ok: false, error: 'ticket not found' })
          return sendJson(response, 200, { ok: true, ticket })
        }
        const tickets = store.listSync({ status, limit: 200 })
        const summary = store.summarySync()
        return sendJson(response, 200, {
          ok: true,
          tickets,
          attention: summary.attention,
          counts: summary.counts,
        })
      } catch (error) {
        return sendJson(response, 500, { ok: false, error: String(error?.message || error) })
      }
    }
    if (request.method !== 'POST') {
      return sendJson(response, 405, { ok: false, error: 'method not allowed' })
    }
    if (!readConfig().enabled) {
      return sendJson(response, 403, { ok: false, error: 'superagent disabled' })
    }
    const body = await readBody(request)
    const by = 'board'
    try {
      let ticket
      switch (body.action) {
        case 'new':
          ticket = await store.create({ ...body, createdBy: by })
          break
        case 'claim':
          ticket = await store.claim(body.id, body.worker || by)
          break
        case 'report':
          ticket = await store.report(body.id, { ...body, worker: body.worker || by })
          break
        case 'review':
          ticket = await store.review(body.id, body)
          break
        case 'block':
          ticket = await store.block(body.id, body.reason, body.need, by)
          break
        case 'unblock':
          ticket = await store.unblock(body.id, by)
          break
        case 'cancel':
          ticket = await store.cancel(body.id, body.reason, by)
          break
        default:
          return sendJson(response, 400, { ok: false, error: `unknown action: ${body.action}` })
      }
      return sendJson(response, 200, { ok: true, ticket })
    } catch (error) {
      return sendJson(response, 400, { ok: false, error: String(error?.message || error) })
    }
  })

  registerRoute('/superagent/api/events', async (request, response) => {
    if (request.method !== 'GET') {
      return sendJson(response, 405, { ok: false, error: 'method not allowed' })
    }
    const url = new URL(request.url, 'http://localhost')
    try {
      const limit = Number(url.searchParams.get('limit')) || 50
      return sendJson(response, 200, {
        ok: true,
        events: store.events(limit, url.searchParams.get('id') || undefined),
      })
    } catch (error) {
      return sendJson(response, 500, { ok: false, error: String(error?.message || error) })
    }
  })

  // —— Router 提示：只给 lead，worker 不注入 ——
  ctx.effect(() => ctx.systemPrompt.context({
    name: 'superagent-router',
    order: 66,
    text: (context) => {
      const current = readConfig()
      if (!current.enabled) return ''
      return isWorkerAgent(ctx, context?.agent) ? '' : routerDigest(current, store)
    },
  }), 'superagent: router prompt')

  // —— worker 工具面收窄：能认领/交报告/复核，不能建单和派单 ——
  const restrictWorker = (agent) => {
    if (!isWorkerAgent(ctx, agent)) return
    try {
      agent?.ctx?.tools?.restrict?.({ deny: ['ticket_new', 'ticket_next'] })
    } catch {
      // 旧版 DSH 没有 restrict 时，execute 里的 guard 仍会兜底
    }
  }
  for (const agent of ctx.agents?.list?.() ?? []) restrictWorker(agent)
  if (typeof ctx.on === 'function') {
    ctx.effect(() => ctx.on('agent/created', ({ agent }) => restrictWorker(agent)))
  }
}
