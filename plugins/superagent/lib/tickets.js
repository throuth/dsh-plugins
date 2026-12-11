/**
 * Superagent 工单库（纯本地，不调用模型）。
 *
 * 设计约束（沿用 superagent-lite 的教训）：
 *  - 状态机强制：queued → working → review → done，异常走 blocked / cancelled。
 *  - 预算硬门槛：报告时超出 tokens / 分钟即 blocked，不自动加预算。
 *  - 双审：self（执行人）+ independent（另一个 worker），两者都 approve 才 done。
 *  - 注意力漏斗：只把 review / blocked / 超时 working 抛给人，不播报普通进度。
 *  - 不做心跳、不做定时扫描：全部由工具调用和 HTTP 请求驱动。
 *  - 写入先写临时文件再 rename，并用 tickets.lock 串行化读改写。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const STATES = Object.freeze(['queued', 'working', 'review', 'done', 'blocked', 'cancelled'])
export const TERMINAL_STATES = Object.freeze(['done', 'cancelled'])
export const TRANSITIONS = Object.freeze({
  queued: ['working', 'blocked', 'cancelled'],
  working: ['review', 'blocked', 'cancelled'],
  review: ['done', 'working', 'blocked', 'cancelled'],
  blocked: ['queued', 'working', 'cancelled'],
  done: [],
  cancelled: [],
})

const PRIORITY_RANK = Object.freeze({ high: 0, normal: 1, low: 2 })
const DEFAULT_BUDGET = Object.freeze({ tokens: 60000, minutes: 30 })
const MAX_EVIDENCE = 20
const LOCK_TIMEOUT_MS = 4000
const LOCK_STALE_MS = 15000

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function nowIso() {
  return new Date().toISOString()
}

function idOf(seq) {
  return `T-${String(seq).padStart(3, '0')}`
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function asStringArray(value, limit = MAX_EVIDENCE) {
  if (!Array.isArray(value)) return []
  return value
    .filter(isNonEmptyString)
    .map((item) => item.trim())
    .slice(0, limit)
}

function normalizeScopePath(value) {
  return String(value || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .trim()
    .toLowerCase()
}

/** 返回超出 scope 的文件；scope 为空表示不检查（声明是可选的）。 */
function scopeViolationsOf(files, scope) {
  const roots = (Array.isArray(scope) ? scope : []).map(normalizeScopePath).filter(Boolean)
  if (roots.length === 0) return []
  return files.filter((file) => {
    const target = normalizeScopePath(file)
    return !roots.some((root) => target === root || target.startsWith(root.endsWith('/') ? root : `${root}/`))
  })
}

function normalizePriority(value) {
  return value === 'high' || value === 'low' ? value : 'normal'
}

function normalizeBudget(raw, fallback = DEFAULT_BUDGET) {
  const tokens = Number(raw?.tokens)
  const minutes = Number(raw?.minutes)
  return {
    tokens: Number.isFinite(tokens) && tokens > 0 ? Math.min(10_000_000, Math.floor(tokens)) : fallback.tokens,
    minutes: Number.isFinite(minutes) && minutes > 0 ? Math.min(1440, Math.ceil(minutes)) : fallback.minutes,
  }
}

function round1(value) {
  return Math.round(value * 10) / 10
}

function assertTransition(ticket, to) {
  const allowed = TRANSITIONS[ticket.status] ?? []
  if (!allowed.includes(to)) {
    throw new Error(`不允许的状态流转：${ticket.status} → ${to}（${ticket.id}）`)
  }
}

function move(ticket, to, by, note) {
  assertTransition(ticket, to)
  const from = ticket.status
  ticket.status = to
  ticket.updatedAt = nowIso()
  ticket.history.push({ from, to, by: by || 'system', note: note || '', at: ticket.updatedAt })
  return ticket
}

function countsOf(tickets) {
  const counts = { total: tickets.length, attention: 0 }
  for (const state of STATES) counts[state] = 0
  for (const ticket of tickets) counts[ticket.status] = (counts[ticket.status] ?? 0) + 1
  return counts
}

/**
 * 注意力漏斗：只返回需要人/Lead 决策的工单。
 * 普通 working 不返回；没有新工单时调用方拿到的就是空数组。
 */
export function attentionOf(tickets, nowMs = Date.now()) {
  const items = []
  for (const ticket of tickets) {
    const base = {
      id: ticket.id,
      title: ticket.title,
      status: ticket.status,
      priority: ticket.priority,
    }
    if (ticket.status === 'review') {
      items.push({ ...base, kind: 'review', reason: '等待独立复核' })
      continue
    }
    if (ticket.status === 'blocked') {
      items.push({ ...base, kind: 'blocked', reason: ticket.blocked?.reason || 'blocked' })
      continue
    }
    if (ticket.status === 'working') {
      const started = Date.parse(ticket.budget?.startedAt || '')
      if (!Number.isFinite(started)) continue
      const minutes = Math.max(0, (nowMs - started) / 60000)
      if (minutes > ticket.budget.minutes) {
        items.push({
          ...base,
          kind: 'overtime',
          reason: `超时 ${Math.round(minutes)}/${ticket.budget.minutes} 分钟`,
        })
      }
    }
  }
  const rank = { blocked: 0, review: 1, overtime: 2 }
  items.sort((left, right) => (
    (rank[left.kind] ?? 9) - (rank[right.kind] ?? 9)
    || (PRIORITY_RANK[left.priority] ?? 1) - (PRIORITY_RANK[right.priority] ?? 1)
    || (left.id < right.id ? -1 : 1)
  ))
  return items
}

/**
 * @param {{ dir?: string, defaultBudget?: { tokens?: number, minutes?: number } }} options
 */
export function createStore(options = {}) {
  const dir = path.resolve(
    options.dir
    || process.env.DSH_SUPERAGENT_DIR
    || path.join(os.homedir(), '.dsh', 'superagent'),
  )
  const ticketsFile = path.join(dir, 'tickets.json')
  const eventsFile = path.join(dir, 'events.jsonl')
  const lockFile = path.join(dir, 'tickets.lock')
  const fallbackBudget = normalizeBudget(options.defaultBudget, DEFAULT_BUDGET)

  function readState() {
    if (!fs.existsSync(ticketsFile)) return { version: 1, nextId: 1, tickets: [] }
    const raw = fs.readFileSync(ticketsFile, 'utf8')
    if (!raw.trim()) return { version: 1, nextId: 1, tickets: [] }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      throw new Error(`工单库损坏：${ticketsFile}（${error.message}）`)
    }
    if (!Array.isArray(parsed?.tickets)) parsed.tickets = []
    parsed.version = 1
    const maxSeq = parsed.tickets.reduce((max, ticket) => {
      const seq = Number(String(ticket?.id || '').replace(/^T-/, ''))
      return Number.isFinite(seq) ? Math.max(max, seq) : max
    }, 0)
    const nextId = Number(parsed.nextId)
    parsed.nextId = Number.isFinite(nextId) && nextId > maxSeq ? Math.floor(nextId) : maxSeq + 1
    return parsed
  }

  function writeState(state) {
    fs.mkdirSync(dir, { recursive: true })
    const temporary = `${ticketsFile}.tmp-${process.pid}-${Date.now()}`
    fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    fs.renameSync(temporary, ticketsFile)
  }

  async function withLock(fn) {
    fs.mkdirSync(dir, { recursive: true })
    const deadline = Date.now() + LOCK_TIMEOUT_MS
    let handle
    while (handle === undefined) {
      try {
        handle = fs.openSync(lockFile, 'wx')
        fs.writeSync(handle, String(process.pid))
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
        try {
          const stat = fs.statSync(lockFile)
          if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
            fs.unlinkSync(lockFile)
            continue
          }
        } catch {
          // 锁刚被别人删掉，直接重试
        }
        if (Date.now() > deadline) throw new Error('工单库忙：等待写锁超时')
        await sleep(20)
      }
    }
    try {
      return await fn()
    } finally {
      try {
        fs.closeSync(handle)
      } catch {
        // ignore
      }
      try {
        fs.unlinkSync(lockFile)
      } catch {
        // ignore
      }
    }
  }

  function mutate(fn) {
    return withLock(() => {
      const state = readState()
      const events = []
      const emit = (type, ticket, extra = {}) => {
        events.push({
          at: nowIso(),
          type,
          ticketId: ticket?.id ?? null,
          status: ticket?.status ?? null,
          ...extra,
        })
      }
      const result = fn(state, emit)
      writeState(state)
      for (const event of events) {
        fs.appendFileSync(eventsFile, `${JSON.stringify(event)}\n`, 'utf8')
      }
      return result
    })
  }

  function need(state, id) {
    const wanted = String(id || '').trim().toUpperCase()
    const ticket = state.tickets.find((item) => item.id === wanted)
    if (!ticket) throw new Error(`找不到工单：${id}`)
    return ticket
  }

  function createSync(state, input, emit) {
    const title = String(input?.title || '').trim()
    const goal = String(input?.goal || '').trim()
    if (!title) throw new Error('title 不能为空')
    if (!goal) throw new Error('goal 不能为空')
    while (state.tickets.some((ticket) => ticket.id === idOf(state.nextId))) state.nextId += 1
    const id = idOf(state.nextId)
    state.nextId += 1
    const budget = normalizeBudget(input?.budget, fallbackBudget)
    const ticket = {
      id,
      title,
      goal,
      acceptance: asStringArray(input?.acceptance),
      scope: asStringArray(input?.scope),
      priority: normalizePriority(input?.priority),
      status: 'queued',
      createdAt: nowIso(),
      updatedAt: nowIso(),
      claimedBy: null,
      budget: {
        tokens: budget.tokens,
        minutes: budget.minutes,
        usedTokens: 0,
        startedAt: null,
        endedAt: null,
      },
      result: null,
      blocked: null,
      reviews: [],
      history: [{ from: null, to: 'queued', by: String(input?.createdBy || 'lead'), note: '', at: nowIso() }],
    }
    state.tickets.push(ticket)
    emit('ticket.created', ticket)
    return ticket
  }

  return {
    dir,
    ticketsFile,
    eventsFile,
    defaultBudget: fallbackBudget,

    readSync: readState,

    getSync(id) {
      return readState().tickets.find((ticket) => ticket.id === String(id || '').trim().toUpperCase()) ?? null
    },

    listSync(filter = {}) {
      const state = readState()
      const status = filter.status
      const wanted = status === 'all' || !status
        ? null
        : new Set(Array.isArray(status) ? status : [status])
      const limit = Number.isFinite(Number(filter.limit)) && Number(filter.limit) > 0
        ? Math.floor(Number(filter.limit))
        : 100
      return state.tickets
        .filter((ticket) => (wanted ? wanted.has(ticket.status) : true))
        .sort((left, right) => {
          const rank = (PRIORITY_RANK[left.priority] ?? 1) - (PRIORITY_RANK[right.priority] ?? 1)
          if (rank !== 0) return rank
          return left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : 0
        })
        .slice(0, limit)
    },

    summarySync() {
      const tickets = readState().tickets
      const counts = countsOf(tickets)
      const attention = attentionOf(tickets)
      counts.attention = attention.length
      return { counts, attention }
    },

    next(limit = 3, maxParallel = 2) {
      const state = readState()
      const tickets = state.tickets
      const working = tickets.filter((ticket) => ticket.status === 'working')
      const parallel = Number.isFinite(Number(maxParallel)) ? Math.max(0, Math.floor(Number(maxParallel))) : 1
      const slots = Math.max(0, parallel - working.length)
      const wanted = Number.isFinite(Number(limit)) ? Math.max(1, Math.floor(Number(limit))) : 1
      const dispatch = tickets
        .filter((ticket) => ticket.status === 'queued')
        .sort((left, right) => {
          const rank = (PRIORITY_RANK[left.priority] ?? 1) - (PRIORITY_RANK[right.priority] ?? 1)
          if (rank !== 0) return rank
          return left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : 0
        })
        .slice(0, Math.min(wanted, slots))
      return {
        attention: attentionOf(tickets),
        dispatch,
        working: working.length,
        slots,
        counts: countsOf(tickets),
      }
    },

    async create(input = {}) {
      return mutate((state, emit) => createSync(state, input, emit))
    },

    async claim(id, worker, meta = {}) {
      return mutate((state, emit) => {
        const ticket = need(state, id)
        assertTransition(ticket, 'working')
        ticket.claimedBy = {
          name: String(worker || '').trim() || 'unknown',
          at: nowIso(),
        }
        // cost-meter 实测用量的起点：认领时记录会话 id 和当前累计 token。
        if (isNonEmptyString(meta?.sessionId)) ticket.claimedBy.sessionId = meta.sessionId.trim()
        const baseline = Number(meta?.baselineTokens)
        ticket.claimedBy.baselineTokens = Number.isFinite(baseline) && baseline >= 0 ? Math.floor(baseline) : null
        ticket.budget.startedAt = nowIso()
        ticket.budget.endedAt = null
        move(ticket, 'working', ticket.claimedBy.name, 'claimed')
        emit('ticket.claimed', ticket, { worker: ticket.claimedBy.name })
        return ticket
      })
    },

    async report(id, payload = {}) {
      return mutate((state, emit) => {
        const ticket = need(state, id)
        if (ticket.status !== 'working') {
          throw new Error(`只有 working 才能交报告（当前 ${ticket.status}）`)
        }
        const by = String(payload.worker || ticket.claimedBy?.name || 'unknown').trim()
        const summary = String(payload.summary || '').trim()
        const evidence = asStringArray(payload.evidence)
        const files = asStringArray(payload.files)
        const spentRaw = Number(payload.spentMinutes ?? payload.minutes)
        const tokenRaw = Number(payload.usedTokens ?? payload.tokens)
        const hasTokens = Number.isFinite(tokenRaw) && tokenRaw >= 0
        const minutes = Number.isFinite(spentRaw) && spentRaw >= 0
          ? spentRaw
          : (ticket.budget.startedAt
            ? Math.max(0, (Date.now() - Date.parse(ticket.budget.startedAt)) / 60000)
            : 0)
        const usedTokens = hasTokens ? Math.floor(tokenRaw) : 0
        const tokensSource = hasTokens
          ? (isNonEmptyString(payload.tokensSource) ? payload.tokensSource.trim() : 'self-reported')
          : 'none'

        ticket.result = {
          summary,
          evidence,
          files,
          usedTokens,
          tokensSource,
          minutes: round1(minutes),
          at: nowIso(),
        }
        ticket.budget.usedTokens = usedTokens
        ticket.budget.tokensSource = tokensSource
        ticket.budget.endedAt = nowIso()

        if (isNonEmptyString(payload.blockedReason)) {
          ticket.blocked = {
            reason: payload.blockedReason.trim(),
            need: String(payload.blockedNeed || '').trim() || '需要人决定',
            by,
            at: nowIso(),
          }
          move(ticket, 'blocked', by, ticket.blocked.reason)
          emit('ticket.blocked', ticket, { reason: ticket.blocked.reason })
          return ticket
        }

        if (!summary) throw new Error('report 需要一句话 summary')
        if (evidence.length === 0) throw new Error('report 需要至少一条 evidence，不能只凭自述')
        if (ticket.scope.length > 0 && files.length === 0) {
          throw new Error('工单声明了 scope，report 必须给出 files（不能省略）')
        }

        const violations = scopeViolationsOf(files, ticket.scope)
        ticket.result.scopeViolations = violations
        if (violations.length > 0) {
          ticket.blocked = {
            reason: 'scope_violation',
            need: `以下文件超出 scope：${violations.join('、')}；需要人确认是否放行`,
            by,
            at: nowIso(),
          }
          move(ticket, 'blocked', by, 'scope_violation')
          emit('ticket.blocked', ticket, { reason: 'scope_violation' })
          return ticket
        }

        // 预算必须靠实测或显式自报：两者都没有时拒绝，避免“已用 0 tokens”空转。
        if (!hasTokens) {
          throw new Error('report 缺少 usedTokens：未取到 cost-meter 实测用量时必须显式上报（blocked 报告可省略）')
        }

        const overTokens = usedTokens > ticket.budget.tokens
        const overMinutes = minutes > ticket.budget.minutes
        if (overTokens || overMinutes) {
          ticket.blocked = {
            reason: 'budget_exceeded',
            need: `超出预算（tokens ${usedTokens}/${ticket.budget.tokens}，分钟 ${round1(minutes)}/${ticket.budget.minutes}），需要人决定是否追加`,
            by,
            at: nowIso(),
          }
          move(ticket, 'blocked', by, 'budget_exceeded')
          emit('ticket.blocked', ticket, { reason: 'budget_exceeded' })
          return ticket
        }

        move(ticket, 'review', by, summary)
        emit('ticket.reported', ticket, { evidence: evidence.length })
        return ticket
      })
    },

    async review(id, payload = {}) {
      return mutate((state, emit) => {
        const ticket = need(state, id)
        if (ticket.status !== 'review') {
          throw new Error(`只有 review 才能复核（当前 ${ticket.status}）`)
        }
        const reviewer = String(payload.reviewer || '').trim()
        if (!reviewer) throw new Error('review 需要 reviewer')
        const verdict = payload.verdict === 'reject' ? 'reject' : 'approve'
        const claimant = ticket.claimedBy?.name
        let role = payload.role
        if (role !== 'self' && role !== 'independent') {
          role = claimant && reviewer === claimant ? 'self' : 'independent'
        }
        if (role === 'self' && claimant && reviewer !== claimant) {
          throw new Error('self 复核人必须是执行人本人')
        }
        if (role === 'independent' && claimant && reviewer === claimant) {
          throw new Error('独立复核人必须与执行人不同')
        }
        if (ticket.reviews.some((item) => item.reviewer === reviewer)) {
          throw new Error(`复核人 ${reviewer} 已经给过结论`)
        }

        ticket.reviews.push({
          reviewer,
          role,
          verdict,
          note: String(payload.note || '').trim(),
          at: nowIso(),
        })
        emit('ticket.reviewed', ticket, { reviewer, role, verdict })

        if (verdict === 'reject') {
          move(ticket, 'working', reviewer, 'review rejected')
          emit('ticket.rejected', ticket, { reviewer })
          return ticket
        }

        const approvals = ticket.reviews.filter((item) => item.verdict === 'approve')
        const selfApproved = approvals.some((item) => item.role === 'self')
        const independentApproved = approvals.some((item) => item.role === 'independent')
        if (selfApproved && independentApproved) {
          move(ticket, 'done', reviewer, '双审通过')
          ticket.budget.endedAt = nowIso()
          emit('ticket.done', ticket)
        }
        return ticket
      })
    },

    async block(id, reason, needText, by) {
      return mutate((state, emit) => {
        const ticket = need(state, id)
        ticket.blocked = {
          reason: String(reason || '').trim() || 'blocked',
          need: String(needText || '').trim() || '需要人决定',
          by: String(by || 'lead').trim(),
          at: nowIso(),
        }
        move(ticket, 'blocked', by || 'lead', ticket.blocked.reason)
        emit('ticket.blocked', ticket, { reason: ticket.blocked.reason })
        return ticket
      })
    },

    async unblock(id, by) {
      return mutate((state, emit) => {
        const ticket = need(state, id)
        ticket.blocked = null
        move(ticket, 'queued', by || 'lead', 'unblocked')
        emit('ticket.unblocked', ticket)
        return ticket
      })
    },

    async cancel(id, reason, by) {
      return mutate((state, emit) => {
        const ticket = need(state, id)
        move(ticket, 'cancelled', by || 'lead', String(reason || '').trim() || 'cancelled')
        ticket.blocked = null
        emit('ticket.cancelled', ticket, { reason: String(reason || '').trim() })
        return ticket
      })
    },

    events(limit = 50, ticketId) {
      if (!fs.existsSync(eventsFile)) return []
      const lines = fs.readFileSync(eventsFile, 'utf8').split('\n').filter((line) => line.trim())
      const events = []
      for (const line of lines) {
        try {
          events.push(JSON.parse(line))
        } catch {
          // 跳过损坏行，历史不因一行坏掉而全丢
        }
      }
      const filtered = ticketId
        ? events.filter((event) => event.ticketId === String(ticketId).trim().toUpperCase())
        : events
      const capped = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 50
      return filtered.slice(-capped)
    },
  }
}
