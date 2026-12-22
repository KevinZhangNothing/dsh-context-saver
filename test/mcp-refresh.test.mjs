import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

// lib/mcp.js imports @deepseek-ai/dsh-tools, which only resolves inside the
// DSH Host. defineTool is the identity here: the tests call execute directly.
const stub = (body) => 'data:text/javascript,' + encodeURIComponent(body)
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-tools') {
      return { url: stub('export function defineTool(options) { return options }'), shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})

const { installMcpExposure } = await import('../lib/mcp.js')
const FIXTURE = fileURLToPath(new URL('./fixtures/fake-mcp-server.mjs', import.meta.url))

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(check, timeoutMs = 5000, what = 'condition') {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(10)
  }
}

function makeContext() {
  const tools = new Map()
  const disposers = []
  let section
  const ctx = {
    tools: { register(tool) { tools.set(tool.name, tool) } },
    systemPrompt: {
      section(entry) {
        section = entry
        return () => { if (section === entry) section = undefined }
      },
    },
    logger: { warnings: [], warn(message) { this.warnings.push(message) } },
    effect(fn) { disposers.push(fn()) },
  }
  return {
    ctx, tools, getSection: () => section,
    dispose: async () => { for (const d of disposers) await d?.() },
  }
}

async function startRuntime(names = ['fake'], env = {}) {
  const { ctx, tools, getSection, dispose } = makeContext()
  const servers = names.map(name => ({
    name,
    command: process.execPath,
    args: [FIXTURE],
    env,
    cwd: process.cwd(),
    startupTimeoutMs: 10000,
  }))
  const runtime = installMcpExposure(ctx, { servers, callTimeoutMs: 5000, maxInlineToolChars: 40000 }, {})
  try {
    await waitFor(
      () => names.every(name => runtime.records.get(name)?.status === 'ready'),
      8000, 'servers to become ready',
    )
  } catch (error) {
    await dispose()
    throw error
  }
  return { runtime, tools, getSection, dispose, ctx }
}

async function callTool(tools, name, args = {}) {
  const result = await tools.get('mcp_call_tool').execute({ name, arguments: args })
  return (result?.content ?? []).map(block => block.text).join('\n')
}

function switchMode(tools, server, options) {
  return callTool(tools, `mcp__${server}__switch_mode`, options)
}

async function stats(tools, server) {
  return JSON.parse(await callTool(tools, `mcp__${server}__stats`))
}

function find(tools, args) {
  return tools.get('mcp_find_tools').execute(args)
}

const toolNames = (runtime, server) => runtime.entries.filter(entry => entry.server === server).map(entry => entry.tool).sort()

test('tools/list_changed replaces the broker catalog (add, remove, schema)', async () => {
  const h = await startRuntime(['fake'])
  try {
    assert.deepEqual(toolNames(h.runtime, 'fake'), ['alpha', 'echo', 'stats', 'switch_mode'])
    const echoBefore = await h.tools.get('mcp_show_tool').execute({ name: 'mcp__fake__echo' })
    assert.match(echoBefore.description, /mode a/)
    assert.match(h.getSection().text, /fake \(4 tools\)/)

    const before = (await stats(h.tools, 'fake')).listCount
    await switchMode(h.tools, 'fake', { mode: 'b' })
    await waitFor(() => h.runtime.byName.has('mcp__fake__beta'), 3000, 'notification refresh')

    assert.equal(h.runtime.byName.has('mcp__fake__alpha'), false, 'removed tool must disappear')
    assert.deepEqual(toolNames(h.runtime, 'fake'), ['beta', 'delta', 'echo', 'stats', 'switch_mode'])
    assert.equal((await stats(h.tools, 'fake')).listCount, before + 1, 'one notification → one relist')
    assert.match(h.getSection().text, /fake \(5 tools\)/, 'system prompt section count updates')

    const echoAfter = await h.tools.get('mcp_show_tool').execute({ name: 'mcp__fake__echo' })
    assert.match(echoAfter.description, /mode b/)
    assert.deepEqual(echoAfter.inputSchema.properties, { value: { type: 'string' } })
    assert.equal(await callTool(h.tools, 'mcp__fake__echo', { value: 'hi' }), 'echo:hi in mode b')
    const listed = await find(h.tools, { server: 'fake' })
    assert.deepEqual(listed.matches.map(m => m.tool).sort(), ['beta', 'delta', 'echo', 'stats', 'switch_mode'])

    await assert.rejects(
      () => callTool(h.tools, 'mcp__fake__alpha'),
      /unknown MCP tool "mcp__fake__alpha"/,
    )
    assert.equal(h.runtime.records.get('fake').status, 'ready')
  } finally { await h.dispose() }
})

test('a burst of notifications coalesces into at most one extra relist', async () => {
  const h = await startRuntime(['fake'])
  try {
    const before = (await stats(h.tools, 'fake')).listCount
    // Delay tools/list so every notification lands while the first relist is in flight.
    await switchMode(h.tools, 'fake', { mode: 'b', notify: 5, listDelayMs: 120 })
    await waitFor(() => h.runtime.byName.has('mcp__fake__beta'), 4000, 'burst refresh')
    await sleep(400)
    const state = await stats(h.tools, 'fake')
    assert.equal(state.mode, 'b')
    const relists = state.listCount - before
    assert.ok(relists >= 1, `expected at least one relist, got ${relists}`)
    assert.ok(relists <= 2, `expected 5 notifications to coalesce into <=2 relists, got ${relists}`)
    assert.equal(h.runtime.byName.has('mcp__fake__alpha'), false)
    assert.deepEqual(toolNames(h.runtime, 'fake'), ['beta', 'delta', 'echo', 'stats', 'switch_mode'])
  } finally { await h.dispose() }
})

test('a failed relist keeps the old catalog; a later notification recovers', async () => {
  const h = await startRuntime(['fake'])
  try {
    await switchMode(h.tools, 'fake', { mode: 'b' })
    await waitFor(() => h.runtime.byName.has('mcp__fake__beta'), 3000, 'refresh to mode b')

    await switchMode(h.tools, 'fake', { mode: 'c', notify: 1, listError: 1 })
    await waitFor(() => h.ctx.logger.warnings.some(line => /relisting fake failed/.test(line)), 3000, 'refresh failure log')
    assert.equal(h.runtime.records.get('fake').status, 'ready', 'failure must not mark the server failed')
    assert.ok(h.runtime.byName.has('mcp__fake__beta'), 'old catalog survives a failed relist')
    assert.equal(h.runtime.byName.has('mcp__fake__gamma'), false)
    assert.equal(await callTool(h.tools, 'mcp__fake__echo', { value: 'x' }), 'echo:x in mode c')

    await switchMode(h.tools, 'fake', { mode: 'a' })
    await waitFor(() => h.runtime.byName.has('mcp__fake__alpha'), 3000, 'recovery refresh')
    assert.equal(h.runtime.byName.has('mcp__fake__beta'), false)
    assert.deepEqual(toolNames(h.runtime, 'fake'), ['alpha', 'echo', 'stats', 'switch_mode'])
  } finally { await h.dispose() }
})

test('a silent list change is recovered by mcp_find_tools on an empty match', async () => {
  const h = await startRuntime(['fake'])
  try {
    await switchMode(h.tools, 'fake', { mode: 'b', notify: 0 })
    assert.equal(h.runtime.byName.has('mcp__fake__beta'), false, 'no notification → catalog is stale')
    const before = (await stats(h.tools, 'fake')).listCount
    const found = await find(h.tools, { server: 'fake', query: 'beta' })
    assert.deepEqual(found.matches.map(m => m.tool), ['beta'])
    assert.equal(found.total, 5)
    assert.equal((await stats(h.tools, 'fake')).listCount, before + 1)
    assert.ok(h.runtime.byName.has('mcp__fake__alpha') === false)
  } finally { await h.dispose() }
})

test('a silent list change is recovered by mcp_call_tool on an unknown name', async () => {
  const h = await startRuntime(['fake'])
  try {
    await switchMode(h.tools, 'fake', { mode: 'b', notify: 0 })
    const before = (await stats(h.tools, 'fake')).listCount
    assert.equal(await callTool(h.tools, 'mcp__fake__beta'), 'called beta in mode b')
    assert.equal((await stats(h.tools, 'fake')).listCount, before + 1)
    assert.ok(h.runtime.byName.has('mcp__fake__beta'))
    // the refreshed entry now stays in the catalog; no second relist is needed
    assert.equal(await callTool(h.tools, 'mcp__fake__delta'), 'called delta in mode b')
    assert.equal((await stats(h.tools, 'fake')).listCount, before + 1)
  } finally { await h.dispose() }
})

test('a silent list change is recovered by mcp_show_tool on an unknown name', async () => {
  const h = await startRuntime(['fake'])
  try {
    await switchMode(h.tools, 'fake', { mode: 'b', notify: 0 })
    const shown = await h.tools.get('mcp_show_tool').execute({ name: 'mcp__fake__beta' })
    assert.match(shown.description, /Beta tool/)
    assert.equal(shown.server, 'fake')
    assert.ok(shown.inputSchema)
    await assert.rejects(
      () => h.tools.get('mcp_show_tool').execute({ name: 'mcp__fake__does_not_exist' }),
      /unknown MCP tool "mcp__fake__does_not_exist"/,
    )
  } finally { await h.dispose() }
})

test('automatic relists are rate-limited; refresh: true always relists', async () => {
  const h = await startRuntime(['fake'])
  try {
    await switchMode(h.tools, 'fake', { mode: 'b', notify: 0 })
    const before = (await stats(h.tools, 'fake')).listCount
    const first = await find(h.tools, { server: 'fake', query: 'beta' })
    assert.equal(first.matches[0].tool, 'beta')
    const afterFirst = (await stats(h.tools, 'fake')).listCount
    assert.equal(afterFirst, before + 1)

    // a second miss inside the cooldown window must not relist again
    const miss = await find(h.tools, { server: 'fake', query: 'qqqqzzzz' })
    assert.equal(miss.matches.length, 0)
    assert.equal((await stats(h.tools, 'fake')).listCount, afterFirst)

    await switchMode(h.tools, 'fake', { mode: 'c', notify: 0 })
    const explicit = await find(h.tools, { server: 'fake', query: 'gamma', refresh: true })
    assert.deepEqual(explicit.matches.map(m => m.tool), ['gamma'])
    assert.equal((await stats(h.tools, 'fake')).listCount, afterFirst + 1, 'explicit refresh bypasses the cooldown')
    assert.ok(h.runtime.byName.has('mcp__fake__gamma'))
  } finally { await h.dispose() }
})

test('refreshes are isolated per server; refresh: true without server relists all', async () => {
  const h = await startRuntime(['one', 'two'])
  try {
    const beforeOne = (await stats(h.tools, 'one')).listCount
    const beforeTwo = (await stats(h.tools, 'two')).listCount

    await switchMode(h.tools, 'one', { mode: 'b' })
    await waitFor(() => h.runtime.byName.has('mcp__one__beta'), 3000, 'server one refresh')
    assert.ok(h.runtime.byName.has('mcp__two__alpha'))
    assert.equal(h.runtime.byName.has('mcp__two__beta'), false)
    assert.equal((await stats(h.tools, 'one')).listCount, beforeOne + 1)
    assert.equal((await stats(h.tools, 'two')).listCount, beforeTwo, 'other server untouched')

    await switchMode(h.tools, 'two', { mode: 'c', notify: 0 })
    await find(h.tools, { query: '', refresh: true })
    assert.ok(h.runtime.byName.has('mcp__two__gamma'))
    assert.ok(h.runtime.byName.has('mcp__one__beta'), 'server one stays on its refreshed list')
    assert.equal((await stats(h.tools, 'one')).listCount, beforeOne + 2)
    assert.equal((await stats(h.tools, 'two')).listCount, beforeTwo + 1)
  } finally { await h.dispose() }
})

test('a list_changed notification received while connecting is not lost', async () => {
  const h = await startRuntime(['fake'], { FAKE_BUMP_AFTER_FIRST_LIST: '1' })
  try {
    await waitFor(() => h.runtime.byName.has('mcp__fake__gamma'), 4000, 'post-connect notification refresh')
    assert.equal(h.runtime.byName.has('mcp__fake__alpha'), false)
    const state = await stats(h.tools, 'fake')
    assert.equal(state.mode, 'c')
    assert.ok(state.listCount >= 2, `expected a follow-up relist, got ${state.listCount}`)
  } finally { await h.dispose() }
})

test('a stale connection cannot schedule or apply a refresh after reconnect', async () => {
  const h = await startRuntime(['fake'])
  try {
    const firstRecord = h.runtime.records.get('fake')
    const staleNotify = firstRecord.client.options.onToolsListChanged
    await h.runtime.disconnect('fake')
    assert.equal(h.runtime.byName.size, 0)
    assert.equal(h.runtime.entries.length, 0)
    assert.equal(h.getSection(), undefined)

    await h.runtime.connect(firstRecord.server)
    await waitFor(
      () => h.runtime.records.get('fake')?.status === 'ready' && h.runtime.records.get('fake') !== firstRecord,
      5000, 'reconnect',
    )
    const listBefore = (await stats(h.tools, 'fake')).listCount
    staleNotify()
    await sleep(50)
    assert.equal((await stats(h.tools, 'fake')).listCount, listBefore, 'stale callback must be ignored')
    assert.ok(h.runtime.byName.has('mcp__fake__alpha'))

    await switchMode(h.tools, 'fake', { mode: 'b' })
    await waitFor(() => h.runtime.byName.has('mcp__fake__beta'), 3000, 'new connection refresh')
    assert.equal(h.runtime.byName.has('mcp__fake__alpha'), false)
  } finally { await h.dispose() }
})