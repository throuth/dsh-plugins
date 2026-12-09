// Pure-function tests for thinking-guard. No DSH startup, no network.
import assert from 'node:assert/strict'
import { buildFoldNote, findDegenerate, hasToolCall, planSpan } from '../lib/thinking-guard.mjs'
import { detect, longestRun, runVerdict } from '../lib/escape-valve.mjs'
import { rotationHit } from '../lib/detect-v2.mjs'

function repeat(sentence, count, separator = ' ') {
  return Array(count).fill(sentence).join(separator)
}

// --- repeat detector (Chinese) ---
const chineseLoop = repeat('继续检查配置', 30, '。') + '。'
const chineseHit = detect(chineseLoop, {})
assert.ok(chineseHit, 'repeated Chinese sentence should hit')
assert.ok(chineseHit.count >= 25, `expected >=25 repeats, got ${chineseHit?.count}`)
assert.equal(detect('先检查配置，再运行测试，最后看日志。'.repeat(5), {}), null, 'normal text should not hit')

// --- longest run / v3 verdict ---
const englishRun = repeat('Go.', 31, ' ')
const measured = longestRun(englishRun, {})
assert.ok(measured && measured.run >= 30, `expected a long run, got ${measured?.run}`)
assert.equal(runVerdict(englishRun, { maxRun: 20 }).verdict, 'fold')
assert.equal(runVerdict(englishRun, { maxRun: 0 }).verdict, 'ok', 'maxRun=0 disables v3')

// --- short-sentence rotation detector (English) ---
const rotationText = Array.from({ length: 40 }, (_, i) => {
  return ['Let me write it.', 'Go.', 'Now.', 'OK.', 'Writing.'][i % 5]
}).join(' ')
const rotation = rotationHit(rotationText, { minParts: 25 })
assert.ok(rotation, 'rotating short sentences should hit')
assert.equal(rotation.via, 'rotation')

// --- content-level selection ---
const content = [
  { type: 'text', text: 'visible text' },
  { type: 'reasoning', text: chineseLoop },
]
const hits = findDegenerate(content, { minChars: 50 })
assert.equal(hits.length, 1)
assert.equal(hits[0].index, 1)
assert.equal(findDegenerate([{ type: 'reasoning', text: '太短' }], { minChars: 400 }).length, 0)
assert.equal(hasToolCall([{ type: 'tool-call' }]), true)
assert.equal(hasToolCall([{ type: 'text' }]), false)

// --- v2 span planning ---
const events = {
  11: { type: 'assistant/message' },
  12: { type: 'tool/result' },
  13: { type: 'tool/result' },
}
const view = { nodes: [10, 11, 12, 13], eventAt: (seq) => events[seq] }
assert.deepEqual(planSpan(view, 11, 2), { ok: true, span: [11, 12, 13] })
assert.equal(planSpan(view, 11, 3).ok, false, 'incomplete tool pairing must not fold')
assert.deepEqual(planSpan(view, 99, 0), { ok: false, why: 'not-in-surface' })

// --- fold note keeps tool context ---
const note = buildFoldNote({
  unit: 'Go',
  count: 30,
  share: 0.9,
  calls: [],
  results: [{ name: 'read', args: 'file.txt', isError: false, text: 'ok' }],
  text: 'visible text',
})
assert.ok(note.includes('read'), 'fold note should mention the tool')
assert.ok(note.includes('可见文字'), 'fold note should keep visible text')

console.log('thinking-guard tests passed')
