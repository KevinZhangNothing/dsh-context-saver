/*!
 * MIT License — Copyright (c) 2026 DaVinci-2nd
 *
 * Taken verbatim from DaVinci-2nd/dsh-context-saver (`src/trim.js`,
 * https://github.com/DaVinci-2nd/dsh-context-saver). Only the JSDoc type
 * reference was retargeted to this package's local typedef, because upstream
 * imports `./settings.js`, which does not ship in this package. The upstream
 * license notice is retained in ATTRIBUTION.md.
 *
 * ---------------------------------------------------------------------------
 *
 * Send-time request trimming, ported verbatim from
 * DaVinci-2nd/dsh-context-saver src/trim.js (MIT) after reviewing its
 * design notes. Pure functions: same input array in, new array or the
 * same reference out; nothing here touches durable state.
 */
/**
 * Pure, send-time context trimming for the DSH model request.
 *
 * Every function here takes the frozen `RequestMessage[]` seen by the
 * `llm/stream` waterfall and returns a new array, or the very same reference
 * when it has nothing to do. The caller keeps the local Session log untouched:
 * nothing in this module mutates or inspects durable state.
 *
 * Shapes emitted here are constrained by the DeepSeek Messages adapter:
 * - `tool-call` blocks are never dropped, only their `arguments` are emptied,
 *   because the adapter rejects a `tool_result` without a matching `tool_use`
 *   and rejects an unanswered `tool_use`.
 * - `reasoning` blocks are never dropped: the first and the last turn keep
 *   their text verbatim, the turns between them keep the block with its `text`
 *   emptied. Keeping the block count equal to the stored native replay
 *   metadata lets the provider keep receiving its signatures.
 * - `tool` messages are never dropped, only their content is emptied, so the
 *   pairing above still holds.
 */

/**
 * @typedef {object} TrimSettings
 * @property {boolean} enabled master switch
 * @property {boolean} stripThink empty the text of reasoning blocks
 * @property {boolean} dedupeReads collapse byte-identical file and page reads
 * @property {boolean} stripTerminal empty terminal tool arguments
 * @property {boolean} stripMiddle empty turns between the head and tail windows
 * @property {number} keepHeadTurns leading turns kept when stripMiddle is on
 * @property {number} keepTailTurns trailing turns kept when stripMiddle is on
 */

/** Tools whose result is a plain read of a file or a page, eligible for dedupe. */
const READ_TOOLS = new Set(['read', 'read_image', 'web_fetch', 'web_search', 'glob', 'grep'])

/** Tools that run a terminal command; only their output is worth keeping. */
const TERMINAL_TOOLS = new Set([
  'bash',
  'pwsh',
  'sh',
  'zsh',
  'cmd',
  'powershell',
  'terminal_open',
  'terminal_read',
  'terminal_send',
  'terminal_signal',
])

/** Upper bound for the two turn counters, so a typo cannot disable the session. */
const MAX_TURNS = 1000

/** Marker left in place of a repeated read. Stable, so the cached prefix stays stable. */
function duplicateMarker(ordinal) {
  return `[重复内容已省略：与第 ${ordinal} 条工具结果完全一致 / duplicate content omitted]`
}

/** Lower bound on the body a read must have before a repeat is worth collapsing. */
const MIN_DEDUPE_CHARS = 200

function isBlock(value) {
  return value !== null && typeof value === 'object'
}

/**
 * Concatenate a message's text blocks, or `undefined` when any block is not a
 * text block. Only fully textual content can be compared for equality.
 *
 * @param {readonly unknown[]} content
 * @returns {string | undefined}
 */
function textOf(content) {
  if (!Array.isArray(content)) return undefined
  let text = ''
  for (const block of content) {
    if (!isBlock(block) || block.type !== 'text' || typeof block.text !== 'string') return undefined
    text += block.text
  }
  return text
}

/**
 * Map every tool call id in the history to the tool name that emitted it. A
 * tool result message carries only its call id, so the name has to come from
 * the assistant message that requested it.
 *
 * @param {readonly unknown[]} messages
 * @returns {Map<string, string>}
 */
function toolNamesOf(messages) {
  const names = new Map()
  for (const message of messages) {
    if (!isBlock(message) || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (isBlock(block) && block.type === 'tool-call' && typeof block.id === 'string' && typeof block.name === 'string') {
        names.set(block.id, block.name)
      }
    }
  }
  return names
}

/**
 * Indices where each turn starts. One turn is one `user` message plus every
 * model message after it up to the next `user` message, so a turn may span
 * several assistant messages and tool round trips.
 *
 * @param {readonly any[]} messages
 * @returns {number[]}
 */
function turnStarts(messages) {
  const starts = []
  for (let index = 0; index < messages.length; index += 1) {
    if (messages[index]?.role === 'user') starts.push(index)
  }
  return starts
}

/**
 * Keep each `reasoning` block and its position, but empty its text — except in
 * the first and the last turn, whose thinking is kept verbatim. Local history
 * and the chat UI keep the full thinking either way; the model receives the
 * same block skeleton, empty for the turns in between.
 *
 * A conversation of at most two turns has nothing between its ends, and is
 * returned unchanged. Without any `user` message there is no turn to keep,
 * so the list is returned unchanged as well.
 *
 * @param {readonly any[]} messages
 * @returns {readonly any[]}
 */
export function stripReasoningText(messages) {
  const starts = turnStarts(messages)
  if (starts.length <= 2) return messages
  const firstTurnEnd = starts[1]
  const lastTurnStart = starts[starts.length - 1]
  let changed = false
  const next = messages.map((message, index) => {
    if (index < firstTurnEnd || index >= lastTurnStart) return message
    if (!isBlock(message) || !Array.isArray(message.content)) return message
    let touched = false
    const content = message.content.map((block) => {
      if (!isBlock(block) || block.type !== 'reasoning' || block.text === '') return block
      touched = true
      return { ...block, text: '' }
    })
    if (!touched) return message
    changed = true
    return { ...message, content }
  })
  return changed ? next : messages
}

/**
 * Collapse byte-identical file and page reads. The first occurrence keeps its
 * full content; every later occurrence keeps its role, call id, and position
 * but carries only a marker naming the retained one.
 *
 * A read shorter than {@link MIN_DEDUPE_CHARS} is left alone: replacing it with
 * the marker would cost more than it saves.
 *
 * @param {readonly any[]} messages
 * @returns {readonly any[]}
 */
export function dedupeRepeatedReads(messages) {
  const names = toolNamesOf(messages)
  /** @type {Map<string, number>} content -> 1-based ordinal of the retained read */
  const retained = new Map()
  let changed = false
  let ordinal = 0
  const next = messages.map((message) => {
    if (!isBlock(message) || message.role !== 'tool') return message
    ordinal += 1
    const name = names.get(message.toolCallId)
    if (name === undefined || !READ_TOOLS.has(name)) return message
    const text = textOf(message.content)
    if (text === undefined || text.length < MIN_DEDUPE_CHARS) return message
    const first = retained.get(text)
    if (first === undefined) {
      retained.set(text, ordinal)
      return message
    }
    changed = true
    return { ...message, content: [{ type: 'text', text: duplicateMarker(first) }] }
  })
  return changed ? next : messages
}

/**
 * Empty the model-supplied arguments of terminal commands, keeping the call id,
 * the tool name, and therefore the matching terminal output.
 *
 * @param {readonly any[]} messages
 * @returns {readonly any[]}
 */
export function stripTerminalInputs(messages) {
  let changed = false
  const next = messages.map((message) => {
    if (!isBlock(message) || !Array.isArray(message.content)) return message
    let touched = false
    const content = message.content.map((block) => {
      if (!isBlock(block) || block.type !== 'tool-call') return block
      if (!TERMINAL_TOOLS.has(block.name) || block.arguments === '{}') return block
      touched = true
      return { ...block, arguments: '{}' }
    })
    if (!touched) return message
    changed = true
    return { ...message, content }
  })
  return changed ? next : messages
}

/**
 * Empty one message while keeping every structure the wire protocol depends on.
 *
 * Tool calls survive with empty arguments so their results still match, and
 * reasoning blocks survive with empty text so the count still matches the stored
 * replay metadata — a mismatch makes the adapter discard the native signatures
 * with a warning on every later request.
 *
 * @param {any} message
 * @returns {any}
 */
function emptyMessage(message) {
  const content = []
  if (Array.isArray(message.content)) {
    for (const block of message.content) {
      if (!isBlock(block)) continue
      if (block.type === 'tool-call') content.push({ ...block, arguments: '{}' })
      else if (block.type === 'reasoning') content.push({ ...block, text: '' })
    }
  }
  return { ...message, content }
}

/**
 * Empty every turn outside the leading and trailing retention windows.
 *
 * One turn is one user message plus the model output that follows it, so turns
 * are delimited by `user` messages. System and developer messages are protocol
 * structure rather than turn content and are never emptied. A conversation that
 * fits inside both windows is left completely alone.
 *
 * At least one turn is always kept at each end. The trailing turn carries the
 * current prompt: emptying it would send a request with no question in it, so a
 * configured `0` is raised to `1` rather than honoured.
 *
 * @param {readonly any[]} messages
 * @param {number} keepHead leading turns to keep
 * @param {number} keepTail trailing turns to keep
 * @returns {readonly any[]}
 */
export function stripMiddleTurns(messages, keepHead, keepTail) {
  const starts = turnStarts(messages)
  const count = starts.length
  const head = Math.min(MAX_TURNS, Math.max(1, Math.trunc(Number(keepHead)) || 0))
  const tail = Math.min(MAX_TURNS, Math.max(1, Math.trunc(Number(keepTail)) || 0))
  if (count <= head + tail) return messages
  const from = starts[head]
  const to = starts[count - tail]
  if (!(from < to)) return messages
  const next = messages.slice()
  for (let index = from; index < to; index += 1) {
    const message = messages[index]
    if (message?.role === 'developer' || message?.role === 'system') continue
    next[index] = emptyMessage(message)
  }
  return next
}

/**
 * Apply every enabled rule in a fixed order. Middle-turn stripping runs last so
 * it decides the final shape of a removed turn.
 *
 * @param {readonly any[]} messages the request messages seen at `llm/stream`
 * @param {TrimSettings} settings
 * @returns {readonly any[]} the same reference when nothing was trimmed
 */
export function trimMessages(messages, settings) {
  if (!Array.isArray(messages) || messages.length === 0) return messages
  if (settings?.enabled !== true) return messages
  let next = messages
  if (settings.stripThink) next = stripReasoningText(next)
  if (settings.dedupeReads) next = dedupeRepeatedReads(next)
  if (settings.stripTerminal) next = stripTerminalInputs(next)
  if (settings.stripMiddle) next = stripMiddleTurns(next, settings.keepHeadTurns, settings.keepTailTurns)
  return next
}
