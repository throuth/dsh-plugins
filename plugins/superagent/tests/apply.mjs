/**
 * 插件接线测试：工具注册 / Router 提示 / HTTP 路由 / worker 门控。
 * 运行：node tests/apply.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-apply-'))
process.env.DSH_SUPERAGENT_DIR = dir

const tools = new Map()
const routes = new Map()
const prompts = []
const restricted = []

const workerAgent = {
  session: { header: { id: 'worker-1', origin: 'subagent' } },
  ctx: { tools: { restrict(payload) { restricted.push(payload) } } },
}
const leadAgent = { session: { header: { id: 'lead-1', origin: 'main' } } }

// 假 cost-meter：getSessionCost 返回会话累计 token，用来验证 claim 基线 + report 差值。
let meterTokens = null
let meterEnabled = true

const ctx = {
  get(name) {
    if (name === 'costMeter' && meterEnabled && meterTokens != null) {
      return {
        async getSessionCost() {
          return { own: { input: meterTokens, output: 0, cacheRead: 0, cacheWrite: 0 } }
        },
      }
    }
    return undefined
  },
  tools: {
    register(definition) {
      tools.set(definition.name, definition)
      return () => {}
    },
  },
  webServer: {
    register({ path: pathname, handler }) {
      routes.set(pathname, handler)
      return () => {}
    },
  },
  systemPrompt: {
    context(definition) {
      prompts.push(definition)
      return () => {}
    },
  },
  effect(fn) {
    return fn()
  },
  on() {
    return () => {}
  },
  agents: {
    list() {
      return [workerAgent]
    },
  },
}

const mod = await import('../index.js')
assert.equal(mod.name, 'superagent')
assert.ok(mod.inject.includes('agents'), 'agents 服务必须声明在 inject 里，否则 cordis 访问 ctx.agents 会抛错')
mod.apply(ctx)

function passes(name) {
  console.log(`ok - ${name}`)
}

// 1. 工具与路由齐全
assert.deepEqual(
  [...tools.keys()].sort(),
  ['ticket_claim', 'ticket_list', 'ticket_new', 'ticket_next', 'ticket_report', 'ticket_review', 'ticket_status'],
)
assert.deepEqual([...routes.keys()].sort(), [
  '/superagent/',
  '/superagent/api/events',
  '/superagent/api/tickets',
])
passes('注册 7 个工具与 3 条路由')

// 2. worker 工具面收窄
assert.deepEqual(restricted, [{ deny: ['ticket_new', 'ticket_next'] }])
const denied = await tools.get('ticket_new').execute({ title: 'worker 建单', goal: '不该成功' }, { agent: workerAgent })
assert.equal(denied.ok, false)
assert.match(denied.message, /子代理不能建单/)
passes('worker 被 restrict 掉建单/派单，execute 里也兜底')

// 3. lead 建单 + next
const created = await tools.get('ticket_new').execute({ title: '接入看板', goal: '路由可用' }, { agent: leadAgent })
assert.equal(created.ok, true)
assert.equal(created.id, 'T-001')
const next = await tools.get('ticket_next').execute({}, { agent: leadAgent })
assert.equal(next.ok, true)
assert.match(next.message, /可派发/)
assert.match(next.message, /T-001/)
passes('lead 建单后 ticket_next 给出派发包')

// 3.5 提示词只给 lead，worker 为空（有活跃工单时注入）
assert.equal(prompts.length, 1)
assert.match(prompts[0].text({ agent: leadAgent }), /Superagent 工单/)
assert.equal(prompts[0].text({ agent: workerAgent }), '')
passes('Router 提示只注入 lead，worker 不携带')

// 4. worker 认领 / 交报告 / 双审（用量走 cost-meter 实测差值）
meterTokens = 1000
const claim = await tools.get('ticket_claim').execute({ id: 'T-001' }, { agent: workerAgent })
assert.equal(claim.ok, true)
const noEvidence = await tools.get('ticket_report').execute(
  { id: 'T-001', summary: '做完了' },
  { agent: workerAgent },
)
assert.equal(noEvidence.ok, false)
assert.match(noEvidence.message, /evidence/)
meterTokens = 1800
const reported = await tools.get('ticket_report').execute({
  id: 'T-001',
  summary: '路由与看板已接通',
  evidence: ['GET /superagent/api/tickets 返回 200'],
  spentMinutes: 1,
}, { agent: workerAgent })
assert.equal(reported.ok, true)
assert.match(reported.message, /800 tokens，cost-meter 实测/)

const selfReview = await tools.get('ticket_review').execute(
  { id: 'T-001', reviewer: 'worker-1', verdict: 'approve' },
  { agent: workerAgent },
)
assert.equal(selfReview.ok, true)
assert.match(selfReview.message, /独立复核/)
const independent = await tools.get('ticket_review').execute(
  { id: 'T-001', reviewer: 'worker-2', role: 'independent', verdict: 'approve' },
  { agent: workerAgent },
)
assert.equal(independent.ok, true)
assert.match(independent.message, /done/)
passes('认领 → 报告（证据门槛）→ 自审 + 独立复核 → done')

// 4.5 cost-meter 不可用且没自报 → 拒绝；显式上报才放行
const noMeterTicket = await tools.get('ticket_new').execute(
  { title: '无实测也要报账', goal: '验证拒绝空转' },
  { agent: leadAgent },
)
assert.equal(noMeterTicket.ok, true)
const noMeterClaim = await tools.get('ticket_claim').execute({ id: noMeterTicket.id }, { agent: workerAgent })
assert.equal(noMeterClaim.ok, true)
meterEnabled = false
const missingTokens = await tools.get('ticket_report').execute(
  { id: noMeterTicket.id, summary: '做完了', evidence: ['echo ok'] },
  { agent: workerAgent },
)
assert.equal(missingTokens.ok, false)
assert.match(missingTokens.message, /usedTokens/)
meterEnabled = true
const explicitTokens = await tools.get('ticket_report').execute({
  id: noMeterTicket.id,
  summary: '补上报账',
  evidence: ['echo ok'],
  usedTokens: 50,
}, { agent: workerAgent })
assert.equal(explicitTokens.ok, true)
assert.match(explicitTokens.message, /50 tokens，自报/)
const cancelled = await request('POST', '/superagent/api/tickets', {
  action: 'cancel',
  id: noMeterTicket.id,
  reason: '测试清理',
})
assert.equal(cancelled.status, 200)
passes('cost-meter 缺失时 report 必须自报 usedTokens，不再默认 0')

// 5. HTTP 路由
function makeResponse() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) {
      this.status = status
      this.headers = headers
    },
    end(body) {
      this.body = body
    },
  }
}

async function request(method, url, payload) {
  const req = { method, url }
  if (payload !== undefined) {
    req[Symbol.asyncIterator] = async function* iterator() {
      yield Buffer.from(JSON.stringify(payload), 'utf8')
    }
  }
  const res = makeResponse()
  await routes.get('/superagent/api/tickets')(req, res)
  return { status: res.status, json: res.body ? JSON.parse(res.body) : null }
}

const list = await request('GET', '/superagent/api/tickets?status=all')
assert.equal(list.status, 200)
assert.equal(list.json.ok, true)
assert.equal(list.json.tickets.length, 2)
assert.equal(list.json.tickets[0].status, 'done')
assert.equal(list.json.tickets[1].status, 'cancelled')
assert.equal(list.json.attention.length, 0)

const bad = await request('POST', '/superagent/api/tickets', { action: 'nope' })
assert.equal(bad.status, 400)

const eventsRes = makeResponse()
await routes.get('/superagent/api/events')({ method: 'GET', url: '/superagent/api/events?limit=10' }, eventsRes)
const events = JSON.parse(eventsRes.body)
assert.equal(events.ok, true)
assert.ok(events.events.some((event) => event.type === 'ticket.done'))

const boardRes = makeResponse()
await routes.get('/superagent/')({ method: 'GET', url: '/superagent/' }, boardRes)
assert.equal(boardRes.status, 200)
assert.match(boardRes.body, /Superagent 任务看板/)
passes('看板 HTML / tickets API / events API 可用')

console.log(`\n全部通过（数据目录：${dir}）`)
