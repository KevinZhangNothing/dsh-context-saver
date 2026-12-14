/** Pure fold policy, digest, and deterministic seed-index rendering. */

export const FOLDED_RE = /^\{#([0-9a-f]{8}) FOLDED\}/

/** FNV-1a 32-bit, lowercase hex: stable content identity for a folded block. */
export function fnv1a(text) {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/** Character-based token estimate (same 4 chars/token heuristic the fold policy uses). */
export function tokensOfChars(chars) {
  return Math.ceil((chars ?? 0) / 4)
}

export function estimateTokens(text) {
  return tokensOfChars(text?.length ?? 0)
}

export function textOfBlocks(blocks) {
  let text = ''
  for (const block of blocks ?? []) {
    if (block?.type === 'text' && typeof block.text === 'string') text += block.text
  }
  return text
}

export function isFoldedText(text) {
  return FOLDED_RE.test(text ?? '')
}

export function codeOfFoldedText(text) {
  return FOLDED_RE.exec(text ?? '')?.[1]
}

/** Lines that must survive folding: error and failure evidence. */
export function keptLines(text, limit = 3) {
  const kept = []
  for (const line of text.split('\n')) {
    if (!/(error|exception|traceback|failed|fatal|错误|失败)/i.test(line)) continue
    const trimmed = line.trim().slice(0, 120)
    if (trimmed.length === 0 || kept.includes(trimmed)) continue
    kept.push(trimmed)
    if (kept.length >= limit) break
  }
  return kept
}

/** Deterministic pointer replacing a folded tool result. */
export function foldMarker(code, text, label) {
  const first = (text.split('\n').find(line => line.trim().length > 0) ?? '').trim().slice(0, 80)
  const parts = [
    `{#${code} FOLDED} ${text.length} chars ~ ${estimateTokens(text)} tokens`,
  ]
  if (label) parts.push(label)
  if (first) parts.push(`first line: ${JSON.stringify(first)}`)
  const kept = keptLines(text)
  if (kept.length > 0) parts.push(`kept: ${kept.join(' | ')}`)
  parts.push(`recall_folded(code="${code}") restores it`)
  return parts.join(' · ')
}

/**
 * Select fold candidates. Items are tool results in surface order (oldest first).
 * Folds only when usage crosses the trigger, always keeps the newest tail,
 * and requires each fold event to free at least one ladder step.
 */
export function selectFolds(items, policy) {
  const { usageTokens, foldAtTokens, foldStepTokens, tailTokens, minFoldChars } = policy
  if (usageTokens < foldAtTokens) return []
  let tail = 0
  let cut = 0
  for (let index = items.length - 1; index >= 0; index -= 1) {
    tail += tokensOfChars(items[index].chars)
    if (tail > tailTokens) { cut = index + 1; break }
  }
  // The newest tool result is always protected: folding is never empty-tailed.
  cut = Math.min(cut, Math.max(0, items.length - 1))
  const candidates = items
    .slice(0, cut)
    .filter(item => !item.folded && item.chars >= minFoldChars)
  const freed = candidates.reduce((sum, item) => sum + tokensOfChars(item.chars), 0)
  if (freed < foldStepTokens) return []
  return candidates.map(item => item.seq)
}

function clip(text, max) {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`
}

/**
 * Render a deterministic seed index from derived messages. No model call, no
 * paraphrase: requests, conclusions, actions, and errors in surface order.
 */
export function renderSeedIndex(entries, maxChars = 24000) {
  const groups = { request: [], conclusion: [], action: [], error: [] }
  for (const entry of entries) {
    const bucket = groups[entry.kind]
    if (bucket === undefined) continue
    bucket.push(entry.text)
  }
  const sections = []
  const push = (title, lines) => {
    if (lines.length === 0) return
    sections.push(`### ${title}`, ...lines.map(line => `- ${line}`), '')
  }
  push('Requests', groups.request)
  push('Conclusions', groups.conclusion)
  push('Actions', groups.action)
  push('Errors', groups.error)
  const head = [
    '## Verbatim seed index (deterministic extraction, no summarization)',
    '',
    'Exact facts carried forward from the compacted span: user requests, assistant conclusions, executed actions, and errors, in order. Nothing here is paraphrased; tool output bodies are not reproduced.',
    '',
  ].join('\n')
  let body = sections.join('\n')
  const budget = Math.max(512, maxChars - head.length)
  if (body.length > budget) body = `${body.slice(0, budget)}\n… (seed index truncated)`
  return `${head}${body}`
}

/** Classify derived messages into seed-index entries. */
export function seedEntries(messages) {
  const entries = []
  for (const message of messages ?? []) {
    const role = message?.role
    const blocks = Array.isArray(message?.content) ? message.content : []
    if (role === 'user') {
      const text = textOfBlocks(blocks).trim()
      if (text.length > 0) entries.push({ kind: 'request', text: clip(text, 300) })
      continue
    }
    if (role === 'assistant') {
      const text = textOfBlocks(blocks).trim()
      if (text.length > 0) entries.push({ kind: 'conclusion', text: clip(text, 300) })
      for (const block of blocks) {
        if (block?.type === 'tool-call' || block?.type === 'tool_use') {
          const name = block.name ?? block.toolName ?? 'tool'
          const args = JSON.stringify(block.arguments ?? block.input ?? {})
          entries.push({ kind: 'action', text: `${name} ${clip(args, 160)}` })
        }
      }
      continue
    }
    if (role === 'tool') {
      const text = textOfBlocks(blocks)
      if (/(error|exception|failed|失败|错误)/i.test(text)) {
        entries.push({ kind: 'error', text: clip(text, 200) })
      }
    }
  }
  return entries
}
