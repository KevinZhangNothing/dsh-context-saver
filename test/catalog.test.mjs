import test from 'node:test'
import assert from 'node:assert/strict'
import { decodeToolName, encodeToolName, renderServersSection, searchCatalog } from '../lib/catalog.js'

const entries = [
  { name: 'mcp__peekaboo__see', server: 'peekaboo', tool: 'see', description: 'Capture the screen and build an element map' },
  { name: 'mcp__peekaboo__click', server: 'peekaboo', tool: 'click', description: 'Click on UI elements' },
  { name: 'mcp__firebase__firestore_get_document', server: 'firebase', tool: 'firestore_get_document', description: 'Get a Firestore document' },
]

test('tool names round-trip', () => {
  const name = encodeToolName('mobile-mcp', 'mobile_click_on_screen_at_coordinates')
  assert.equal(name, 'mcp__mobile-mcp__mobile_click_on_screen_at_coordinates')
  assert.deepEqual(decodeToolName(name), { server: 'mobile-mcp', tool: 'mobile_click_on_screen_at_coordinates' })
  assert.equal(decodeToolName('run_code'), null)
})

test('search ranks exact tool names first', () => {
  const click = searchCatalog(entries, 'click', 5)
  assert.equal(click.length, 1)
  assert.equal(click[0].name, 'mcp__peekaboo__click')
  assert.ok(click[0].score >= 100)
  const peekaboo = searchCatalog(entries, 'peekaboo', 5)
  assert.equal(peekaboo.length, 2)
  assert.ok(peekaboo[0].score >= peekaboo[1].score)
  const described = searchCatalog(entries, 'element map', 5)
  assert.equal(described[0].tool, 'see')
})

test('empty query lists the catalog capped by limit', () => {
  assert.equal(searchCatalog(entries, '', 2).length, 2)
  assert.equal(searchCatalog(entries, undefined, 10).length, 3)
})

test('server filter narrows the pool', () => {
  const pool = entries.filter(e => e.server === 'firebase')
  assert.equal(searchCatalog(pool, 'document', 10).length, 1)
})

test('servers section is bounded and lists status', () => {
  const text = renderServersSection([
    { name: 'peekaboo', status: 'ready', tools: [1, 2], description: 'macOS UI automation' },
    { name: 'firebase', status: 'connecting', tools: [], description: 'Firebase' },
  ], 4096)
  assert.match(text, /peekaboo \(2 tools\): macOS UI automation/)
  assert.match(text, /firebase \(connecting\)/)
  const clipped = renderServersSection(
    Array.from({ length: 40 }, (_, i) => ({ name: `s${i}`, status: 'ready', tools: [], description: 'x'.repeat(120) })),
    600,
  )
  assert.ok(clipped.length <= 700)
})
