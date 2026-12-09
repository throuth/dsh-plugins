/**
 * detect-v2 —— 极短句轮换判据（英文碎片）。
 *
 * 与 escape-valve 的 detect 分开：它只给 thinking-guard 的折叠使用，
 * 不塞进急停阀共用的判据，避免把更激进的动作连坐。
 */

const SPLIT = /[。！？!?\n]+|\.\s+/
const MEANINGFUL = /[A-Za-z0-9\u4e00-\u9fff]/
const CODE_FENCE = /```[\s\S]*?```/g

/** 归一化后的词数（与 Python 侧 norm_words 同口径：小写、数字→#、只留 a-z 与空白）。 */
function wordCount(s) {
  return s.toLowerCase().replace(/\d+/g, '#').replace(/[^a-z#\s]/g, ' ').trim().split(/\s+/).filter(Boolean).length
}

/**
 * 纯函数：判断一个 reasoning 块是不是「极短句轮换」型退化。
 * @param {string} text
 * @param {object} cfg - { tailChars, shortWordsMax, shortShareMin, topUnitShareMin, minParts }
 * @returns {null | {unit:string, count:number, share:number, shortShare:number, parts:number, top:Array}}
 */
export function rotationHit(text, cfg = {}) {
  if (typeof text !== 'string' || text.length === 0) return null
  const tailChars = Number.isFinite(cfg.tailChars) ? cfg.tailChars : 4000
  const shortWordsMax = Number.isFinite(cfg.shortWordsMax) ? cfg.shortWordsMax : 3
  const shortShareMin = Number.isFinite(cfg.shortShareMin) ? cfg.shortShareMin : 0.35
  const topUnitShareMin = Number.isFinite(cfg.topUnitShareMin) ? cfg.topUnitShareMin : 0.5
  const minParts = Number.isFinite(cfg.minParts) ? cfg.minParts : 25

  const tail = (text.length > tailChars ? text.slice(-tailChars) : text).replace(CODE_FENCE, ' ')
  const parts = tail.split(SPLIT).map((s) => s.trim()).filter(Boolean)
  if (parts.length < minParts) return null

  let short = 0
  const counts = new Map()
  for (const p of parts) {
    if (wordCount(p) <= shortWordsMax) short += 1
    if (MEANINGFUL.test(p)) counts.set(p, (counts.get(p) || 0) + 1)
  }
  if (counts.size === 0) return null

  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
  const shortShare = short / parts.length
  const topUnitShare = top.reduce((sum, [, n]) => sum + n, 0) / parts.length
  if (shortShare < shortShareMin || topUnitShare < topUnitShareMin) return null

  return {
    via: 'rotation',
    unit: top[0][0],
    count: top[0][1],
    share: topUnitShare,
    shortShare,
    parts: parts.length,
    top,
  }
}

export default rotationHit
