import assert from 'node:assert/strict'
import test from 'node:test'

// configSnapshot() is a method on the plugin class, which imports host services
// at module scope and therefore cannot load outside a Host. These tests pin the
// exact defect it had instead: a reactive accessor must be unwrapped before it
// reaches JSON, or every field serializes as {}.

/** Mirrors the helper in lib/index.js. */
function unwrap(value) {
  return value && typeof value.get === 'function' ? value.get() : value
}

/** A reactive field the way Cordis hands it to a plugin constructor. */
function reactive(value) {
  return { get: () => value, set: () => {} }
}

test('unwrapped accessors survive JSON, raw ones do not', () => {
  const effective = { foldAtRatio: reactive(0.45), reduceInline: reactive(true), plain: 8192 }

  const broken = { foldAtRatio: effective.foldAtRatio, reduceInline: effective.reduceInline, plain: effective.plain }
  assert.deepEqual(JSON.parse(JSON.stringify(broken)), { foldAtRatio: {}, reduceInline: {}, plain: 8192 },
    'a raw accessor serializes as {} — this is the blank settings page')

  const fixed = { foldAtRatio: unwrap(effective.foldAtRatio), reduceInline: unwrap(effective.reduceInline), plain: unwrap(effective.plain) }
  assert.deepEqual(JSON.parse(JSON.stringify(fixed)), { foldAtRatio: 0.45, reduceInline: true, plain: 8192 })
})

test('unwrap leaves plain values and undefined alone', () => {
  assert.equal(unwrap(0.45), 0.45)
  assert.equal(unwrap(undefined), undefined)
  assert.equal(unwrap(null), null)
  assert.equal(unwrap(false), false)
})
