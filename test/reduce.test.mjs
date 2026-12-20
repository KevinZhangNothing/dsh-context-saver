import assert from 'node:assert/strict'
import test from 'node:test'
import { fnv1a } from '../lib/fold.js'
import { isReducedText, REDUCED_RE, reduceToolResult } from '../lib/reduce.js'

test('reduces a uniform JSON array and keeps a recall code for the original', () => {
  const rows = Array.from({ length: 300 }, (_, index) => ({
    id: index,
    model: `model-${index}`,
    input: index * 2,
    output: index * 3,
  }))
  const original = JSON.stringify(rows, null, 2)
  const result = reduceToolResult(original)
  assert.ok(result, 'a 300-row uniform array must be reducible')
  assert.ok(result.text.length < original.length, 'candidate must be smaller')
  assert.equal(result.code, fnv1a(original), 'recall code identifies the untouched original')
  assert.match(result.text, REDUCED_RE)
  assert.match(result.text, new RegExp(`recall_folded\\(code="${result.code}"\\)`))
  assert.ok(isReducedText(result.text), 'the marker is detectable so a later pass skips it')
})

test('never-worse: bodies below the gate are returned untouched', () => {
  assert.equal(reduceToolResult('short output'), null)
  assert.equal(reduceToolResult('x'.repeat(5000), { minBytes: 8192 }), null)
})

test('jsonl rows take the lossless route', () => {
  const lines = Array.from({ length: 400 }, (_, index) =>
    JSON.stringify({ id: index, name: `item-${index}`, value: index * 7 }))
  const original = lines.join('\n')
  const result = reduceToolResult(original)
  assert.ok(result)
  assert.ok(result.lossless, `expected a lossless route, got ${result?.strategy}`)
  assert.ok(result.after < result.before)
})
