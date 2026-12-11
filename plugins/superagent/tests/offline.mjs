/**
 * 离线测试：状态机 / 预算 / 双审 / 注意力漏斗 / 事件日志。
 * 运行：node tests/offline.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { attentionOf, createStore } from '../lib/tickets.js'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-offline-'))
const store = createStore({ dir, defaultBudget: { tokens: 5000, minutes: 10 } })

function passes(name) {
  console.log(`ok - ${name}`)
}

// 1. 建单进入 queued，并带上默认预算
const t1 = await store.create({ title: '写离线测试', goal: '测试全绿', priority: 'high' })
assert.equal(t1.id, 'T-001')
assert.equal(t1.status, 'queued')
assert.equal(t1.budget.tokens, 5000)
assert.equal(t1.budget.minutes, 10)
passes('建单进入 queued，默认预算 5000 tokens / 10 分钟')

// 2. 未认领不能交报告（非法流转）
await assert.rejects(
  () => store.report(t1.id, { summary: '偷跑', evidence: ['fake'] }),
  /只有 working/,
)
passes('queued 直接 report 被状态机拒绝')

// 3. 认领 → working，并开始计时
const claimed = await store.claim(t1.id, 'alice')
assert.equal(claimed.status, 'working')
assert.ok(claimed.budget.startedAt)
assert.equal(claimed.claimedBy.baselineTokens, null)
await assert.rejects(() => store.claim(t1.id, 'bob'), /不允许的状态流转/)

const meterClaim = await store.create({ title: '实测基线', goal: '记录 claim 元数据' })
const meterClaimed = await store.claim(meterClaim.id, 'meter-worker', { sessionId: 's-001', baselineTokens: 1000 })
assert.equal(meterClaimed.claimedBy.sessionId, 's-001')
assert.equal(meterClaimed.claimedBy.baselineTokens, 1000)
await store.cancel(meterClaim.id, '测试清理', 'lead')
passes('claim 记录 cost-meter 基线（sessionId + baselineTokens），未传时为 null')

// 4. 没有 evidence 不能进 review
await assert.rejects(
  () => store.report(t1.id, { summary: '做完了', evidence: [] }),
  /至少一条 evidence/,
)
assert.equal(store.getSync(t1.id).status, 'working')
passes('无证据 report 被拒绝，状态仍是 working')

// 4b. 既没实测也没自报用量 → 拒绝，避免“已用 0 tokens”空转
await assert.rejects(
  () => store.report(t1.id, { summary: '做完了', evidence: ['echo ok'], spentMinutes: 1 }),
  /缺少 usedTokens/,
)
assert.equal(store.getSync(t1.id).status, 'working')
passes('缺 usedTokens 的 report 被拒绝，状态仍是 working')

// 5. 正常报告 → review
const reported = await store.report(t1.id, {
  summary: '测试已补并跑通',
  evidence: ['node tests/offline.mjs 全绿'],
  files: ['tests/offline.mjs'],
  usedTokens: 1200,
  spentMinutes: 2,
})
assert.equal(reported.status, 'review')
assert.equal(reported.result.evidence.length, 1)
assert.equal(reported.result.tokensSource, 'self-reported')
passes('working + 证据 → review，自报用量标记为 self-reported')

// 6. 自审只记录，不结束
const selfReviewed = await store.review(t1.id, { reviewer: 'alice', verdict: 'approve' })
assert.equal(selfReviewed.status, 'review')
assert.equal(selfReviewed.reviews.length, 1)
assert.equal(selfReviewed.reviews[0].role, 'self')
passes('执行人自审记录为 self，仍停在 review')

// 7. 执行人不能冒充独立复核
await assert.rejects(
  () => store.review(t1.id, { reviewer: 'alice', verdict: 'approve' }),
  /已经给过结论/,
)
await assert.rejects(
  () => store.review(t1.id, { reviewer: 'alice', role: 'independent', verdict: 'approve' }),
  /独立复核人必须与执行人不同/,
)
const otherTicket = await store.create({ title: '另一个', goal: '另一个目标', budget: { tokens: 1000, minutes: 5 } })
await store.claim(otherTicket.id, 'carol')
await assert.rejects(
  () => store.review(otherTicket.id, { reviewer: 'carol', role: 'self', verdict: 'approve' }),
  /只有 review/,
)
await store.cancel(otherTicket.id, '测试清理', 'lead')
passes('同一复核人不能重复给结论，独立复核人不能是执行人')

// 8. 独立复核通过 → done
const done = await store.review(t1.id, {
  reviewer: 'bob',
  role: 'independent',
  verdict: 'approve',
  note: '证据可复现',
})
assert.equal(done.status, 'done')
assert.equal(done.reviews.length, 2)
passes('self + independent 双通过 → done')

// 9. 驳回退回 working
const t2 = await store.create({ title: '超预算任务', goal: '验证预算', budget: { tokens: 1000, minutes: 5 } })
await store.claim(t2.id, 'dave')
const blocked = await store.report(t2.id, {
  summary: '做了一半',
  evidence: ['partial.log'],
  usedTokens: 9999,
  spentMinutes: 1,
})
assert.equal(blocked.status, 'blocked')
assert.equal(blocked.blocked.reason, 'budget_exceeded')
passes('超预算报告直接 blocked，不自动追加')

// 9b. blocked 报告允许省略用量，但明确标成 none，不算成真实消耗 0
const t4 = await store.create({ title: '卡住的活', goal: '验证 blocked 省略用量' })
await store.claim(t4.id, 'ivy')
const blockedNoTokens = await store.report(t4.id, {
  blockedReason: '缺权限',
  blockedNeed: '需要开通写权限',
})
assert.equal(blockedNoTokens.status, 'blocked')
assert.equal(blockedNoTokens.result.tokensSource, 'none')
assert.equal(blockedNoTokens.budget.usedTokens, 0)
await store.cancel(t4.id, '测试清理', 'lead')
passes('blocked 报告可省略 usedTokens，来源记为 none')

// 10. 注意力漏斗只挑 blocked / review / 超时
let attention = store.summarySync().attention
assert.equal(attention.length, 1)
assert.equal(attention[0].id, t2.id)
assert.equal(attention[0].kind, 'blocked')
const overtime = attentionOf([{
  id: 'T-099',
  title: '拖太久',
  status: 'working',
  priority: 'normal',
  budget: { tokens: 1000, minutes: 10, usedTokens: 0, startedAt: new Date(Date.now() - 11 * 60000).toISOString() },
}])
assert.equal(overtime.length, 1)
assert.equal(overtime[0].kind, 'overtime')
const quiet = attentionOf([{
  id: 'T-100',
  title: '正常干活',
  status: 'working',
  priority: 'normal',
  budget: { tokens: 1000, minutes: 10, usedTokens: 0, startedAt: new Date().toISOString() },
}])
assert.equal(quiet.length, 0)
passes('注意力漏斗只返回 blocked / review / 超时，普通 working 不打扰')

// 11. 解除阻塞 → queued；取消 → cancelled 终态
const unblocked = await store.unblock(t2.id, 'lead')
assert.equal(unblocked.status, 'queued')
assert.equal(store.summarySync().attention.length, 0)
const cancelled = await store.cancel(t2.id, '不做了', 'lead')
assert.equal(cancelled.status, 'cancelled')
await assert.rejects(() => store.claim(t2.id, 'dave'), /不允许的状态流转/)
passes('unblock 回 queued，cancel 进终态且不可再认领')

// 12. 并行槽限制
const t3 = await store.create({ title: 'P1', goal: 'g1' })
await store.create({ title: 'P2', goal: 'g2' })
await store.create({ title: 'P3', goal: 'g3' })
let next = store.next(5, 2)
assert.equal(next.dispatch.length, 2)
assert.equal(next.slots, 2)
await store.claim(t3.id, 'worker-1')
next = store.next(5, 1)
assert.equal(next.slots, 0)
assert.equal(next.dispatch.length, 0)
passes('next 遵守 maxParallelWorkers，满额不再派发')

// 13. 事件只追加、可回读
const events = store.events(200)
assert.ok(events.length >= 10)
assert.ok(events.some((event) => event.type === 'ticket.created'))
assert.ok(events.some((event) => event.type === 'ticket.done'))
assert.ok(events.some((event) => event.type === 'ticket.blocked'))
const filtered = store.events(200, t1.id)
assert.ok(filtered.every((event) => event.ticketId === t1.id))
passes('events.jsonl 追加事件，并可按工单过滤')

// 14. 非法流转守卫（done 不可再动）
await assert.rejects(() => store.cancel(t1.id, '反悔'), /不允许的状态流转/)
passes('done 是终态，拒绝后续流转')

// 15. queued 也能被人工阻塞（高风险管理）
const t6 = await store.create({ title: '高风险任务', goal: '先别做', priority: 'high' })
const queuedBlocked = await store.block(t6.id, '需要人工确认', '确认删除范围', 'lead')
assert.equal(queuedBlocked.status, 'blocked')
assert.equal(store.summarySync().attention.some((item) => item.id === t6.id), true)
passes('queued 可被人工 block，并进入注意力清单')

// 16. scope 是硬校验：报告里的 files 越界就 blocked
const scoped = await store.create({ title: '范围校验', goal: '只改 src', scope: ['src/'] })
await store.claim(scoped.id, 'erin')
const inScope = await store.report(scoped.id, {
  summary: '只改了 src',
  evidence: ['node tests/offline.mjs'],
  files: ['src/a.js'],
  usedTokens: 100,
  spentMinutes: 1,
})
assert.equal(inScope.status, 'review')
assert.deepEqual(inScope.result.scopeViolations, [])

const strayed = await store.create({ title: '越界任务', goal: '只改 src', scope: ['src/'] })
await store.claim(strayed.id, 'frank')
const outOfScope = await store.report(strayed.id, {
  summary: '顺手改了文档',
  evidence: ['node tests/offline.mjs'],
  files: ['src/a.js', 'docs/readme.md'],
  usedTokens: 100,
  spentMinutes: 1,
})
assert.equal(outOfScope.status, 'blocked')
assert.equal(outOfScope.blocked.reason, 'scope_violation')
assert.deepEqual(outOfScope.result.scopeViolations, ['docs/readme.md'])
const noScope = await store.create({ title: '不声明范围', goal: '不校验' })
await store.claim(noScope.id, 'gina')
const freeForm = await store.report(noScope.id, {
  summary: '随便改',
  evidence: ['echo ok'],
  files: ['anywhere/file.txt'],
  usedTokens: 100,
  spentMinutes: 1,
})
assert.equal(freeForm.status, 'review')

const missingFiles = await store.create({ title: '漏报 files', goal: '必须报 files', scope: ['src/'] })
await store.claim(missingFiles.id, 'hank')
await assert.rejects(
  () => store.report(missingFiles.id, {
    summary: '改完了',
    evidence: ['echo ok'],
    usedTokens: 100,
    spentMinutes: 1,
  }),
  /必须给出 files/,
)
assert.equal(store.getSync(missingFiles.id).status, 'working')
const fixedReport = await store.report(missingFiles.id, {
  summary: '补上 files',
  evidence: ['echo ok'],
  files: ['src/b.js'],
  usedTokens: 100,
  spentMinutes: 1,
})
assert.equal(fixedReport.status, 'review')
passes('report 按 scope 校验 files：越界 blocked，省略 files 被拒绝')

// 17. 损坏的工单库不会被静默覆盖
const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-bad-'))
fs.writeFileSync(path.join(badDir, 'tickets.json'), '{not json', 'utf8')
const badStore = createStore({ dir: badDir })
assert.throws(() => badStore.listSync(), /工单库损坏/)
passes('工单库损坏时显式报错，不静默清空')

console.log(`\n全部通过（数据目录：${dir}）`)
