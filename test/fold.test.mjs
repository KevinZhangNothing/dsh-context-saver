import test from 'node:test'
import assert from 'node:assert/strict'
import { fnv1a, foldMarker, isFoldedText, selectFolds, renderSeedIndex, seedEntries, codeOfFoldedText } from '../lib/fold.js'

test('fnv1a is stable and 8 hex chars', () => {
  assert.equal(fnv1a('hello'), fnv1a('hello'))
  assert.notEqual(fnv1a('hello'), fnv1a('hello!'))
  assert.match(fnv1a('hello'), /^[0-9a-f]{8}$/)
})

test('marker is a detectable pointer keeping error lines', () => {
  const body = 'line one\nERROR: boom\n' + 'x'.repeat(5000)
  const code = fnv1a(body)
  const marker = foldMarker(code, body)
  assert.ok(isFoldedText(marker))
  assert.equal(codeOfFoldedText(marker), code)
  assert.ok(marker.includes(String(body.length)))
  assert.match(marker, /ERROR: boom/)
  assert.match(marker, /recall_folded/)
})

test('folds only past the trigger and skips the protected tail', () => {
  const items = [
    { seq: 1, chars: 8000, folded: false },
    { seq: 2, chars: 8000, folded: false },
    { seq: 3, chars: 8000, folded: false },
  ]
  const base = { usageTokens: 100, foldAtTokens: 200, foldStepTokens: 100, tailTokens: 0, minFoldChars: 100 }
  assert.deepEqual(selectFolds(items, base), [])
  const hot = { ...base, usageTokens: 3000 }
  assert.deepEqual(selectFolds(items, hot), [1, 2])
  const tailed = { ...hot, tailTokens: 4000 }
  assert.deepEqual(selectFolds(items, tailed), [1])
  const shortTail = { ...hot, tailTokens: 1000 }
  assert.deepEqual(selectFolds(items, shortTail), [1, 2])
  assert.deepEqual(selectFolds([{ seq: 1, chars: 10, folded: false }], { ...hot, minFoldChars: 100 }), [])
})

test('seed index groups entries and truncates', () => {
  const entries = [
    { kind: 'request', text: 'do the thing' },
    { kind: 'conclusion', text: 'done' },
    { kind: 'action', text: 'bash git status' },
    { kind: 'error', text: 'ENOENT' },
  ]
  const text = renderSeedIndex(entries, 4096)
  assert.match(text, /### Requests/)
  assert.match(text, /### Errors/)
  const tiny = renderSeedIndex(entries, 600)
  assert.ok(tiny.length < 900)
})

test('seedEntries classifies derived messages', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'fix the bug' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'found it' }, { type: 'tool-call', name: 'bash', arguments: { command: 'ls' } }] },
    { role: 'tool', content: [{ type: 'text', text: 'Error: nope' }] },
  ]
  const entries = seedEntries(messages)
  assert.deepEqual(entries.map(e => e.kind), ['request', 'conclusion', 'action', 'error'])
})
