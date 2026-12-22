// Programmable stdio MCP server for broker refresh tests. No dependencies.
// The always-present `switch_mode` tool drives the advertised tool list so a
// test can change it while the client stays connected.
import { createInterface } from 'node:readline'

const VARIANTS = {
  a: [{ name: 'alpha', description: 'Alpha tool (mode a)', inputSchema: { type: 'object' } }],
  b: [
    { name: 'beta', description: 'Beta tool (mode b)', inputSchema: { type: 'object' } },
    { name: 'delta', description: 'Delta tool (mode b)', inputSchema: { type: 'object' } },
  ],
  c: [{ name: 'gamma', description: 'Gamma tool (mode c)', inputSchema: { type: 'object' } }],
}

const CONTROL = [
  {
    name: 'switch_mode',
    description: 'Change the advertised tool list',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string' },
        notify: { type: 'number' },
        listDelayMs: { type: 'number' },
        listError: { type: 'number' },
      },
    },
  },
  { name: 'stats', description: 'Report server state', inputSchema: { type: 'object' } },
]

const state = { mode: 'a', listCount: 0, listError: 0, listDelayMs: 0 }
let bumpAfterFirstList = process.env.FAKE_BUMP_AFTER_FIRST_LIST === '1'

function toolsFor(mode) {
  return [
    {
      name: 'echo',
      description: `Echo args in mode ${mode}`,
      inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
    },
    ...(VARIANTS[mode] ?? []),
    ...CONTROL,
  ]
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function notifyListChanged(count) {
  for (let i = 0; i < count; i += 1) send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
}

function reply(id, result) { send({ jsonrpc: '2.0', id, result }) }
function fail(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }) }

function handleToolsList(id) {
  state.listCount += 1
  const listNumber = state.listCount
  if (state.listError > 0) {
    state.listError -= 1
    fail(id, -32000, 'forced tools/list failure')
    return
  }
  const tools = toolsFor(state.mode)
  const deliver = () => {
    reply(id, { tools })
    if (bumpAfterFirstList && listNumber === 1) {
      bumpAfterFirstList = false
      state.mode = 'c'
      notifyListChanged(1)
    }
  }
  if (state.listDelayMs > 0) setTimeout(deliver, state.listDelayMs)
  else deliver()
}

function handleToolsCall(id, params) {
  const name = params?.name
  const args = params?.arguments ?? {}
  if (name === 'switch_mode') {
    if (typeof args.mode === 'string' && VARIANTS[args.mode] !== undefined) state.mode = args.mode
    if (typeof args.listDelayMs === 'number') state.listDelayMs = args.listDelayMs
    if (typeof args.listError === 'number') state.listError = args.listError
    const count = typeof args.notify === 'number' ? args.notify : args.notify === false ? 0 : 1
    if (count > 0) notifyListChanged(count)
    reply(id, { content: [{ type: 'text', text: JSON.stringify({ mode: state.mode, notified: count }) }] })
    return
  }
  if (name === 'stats') {
    reply(id, { content: [{ type: 'text', text: JSON.stringify({ mode: state.mode, listCount: state.listCount, listError: state.listError, listDelayMs: state.listDelayMs }) }] })
    return
  }
  if (name === 'echo') {
    reply(id, { content: [{ type: 'text', text: `echo:${args.value ?? ''} in mode ${state.mode}` }] })
    return
  }
  if (name === 'alpha' || name === 'beta' || name === 'gamma' || name === 'delta') {
    reply(id, { content: [{ type: 'text', text: `called ${name} in mode ${state.mode}` }] })
    return
  }
  reply(id, { content: [{ type: 'text', text: `unknown tool: ${name}` }], isError: true })
}

const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  let message
  try { message = JSON.parse(line) } catch { return }
  const { id, method, params } = message
  if (method === 'initialize') {
    reply(id, {
      protocolVersion: params?.protocolVersion ?? '2024-11-05',
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: 'fake-mcp', version: '1.0.0' },
    })
    return
  }
  if (method === 'notifications/initialized' || id === undefined) return
  if (method === 'tools/list') { handleToolsList(id); return }
  if (method === 'tools/call') { handleToolsCall(id, params); return }
  if (method === 'ping') { reply(id, {}); return }
  fail(id, -32601, `method not found: ${method}`)
})