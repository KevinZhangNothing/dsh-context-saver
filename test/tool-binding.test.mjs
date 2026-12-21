import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'

// lib/index.js imports host packages that are only resolvable inside the DSH
// Host. Load it with inert stand-ins for those imports; the dsh-tools stub
// mirrors the real defineTool contract: execute is captured and called as a
// plain function, so a tool method cannot rely on `this` being the plugin.
const stub = (body) => 'data:text/javascript,' + encodeURIComponent(body)
const stubs = {
  '@deepseek-ai/dsh-compaction-basic': stub('export class BasicCompactionEngine { static inject = [] }'),
  '@deepseek-ai/dsh-llm': stub('export function freezeMessage(message) { return message }'),
  '@deepseek-ai/schemastery': stub([
    'const builder = new Proxy(function () {}, { get: () => () => builder, apply: () => builder })',
    'const z = new Proxy({}, { get: () => () => builder })',
    'export default z',
  ].join('\n')),
  '@deepseek-ai/dsh-tools': stub([
    'export function defineTool(options) {',
    '  const userExecute = options.execute',
    '  return { ...options, async execute(args, exec) { return userExecute(args, exec) } }',
    '}',
  ].join('\n')),
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.hasOwn(stubs, specifier)) return { url: stubs[specifier], shortCircuit: true }
    return nextResolve(specifier, context)
  },
})

const { ContextSaver } = await import('../lib/index.js')

function install() {
  const self = {
    stats: { expands: 0 },
    lookup: (code) => (code === 'abcd1234' ? { text: 'hello world' } : undefined),
    unfold: (code, session) => ({ code, chars: session.id.length }),
  }
  const tools = new Map()
  const ctx = {
    tools: { register(tool) { tools.set(tool.name, tool) } },
    on() {},
    logger: { warn() {} },
  }
  ContextSaver.prototype.installFolding.call(self, ctx)
  return { self, tools }
}

test('recall_folded executes without a receiver-bound this', async () => {
  const { tools } = install()
  const value = await tools.get('recall_folded').execute({ code: 'abcd1234' })
  assert.deepEqual(value, { code: 'abcd1234', chars: 11, text: 'hello world' })
  await assert.rejects(tools.get('recall_folded').execute({ code: 'missing' }), /unknown fold code/)
})

test('unfold forwards the agent session without a receiver-bound this', async () => {
  const { tools } = install()
  const value = await tools.get('unfold').execute({ code: 'abcd1234' }, { agent: { session: { id: 'sess' } } })
  assert.deepEqual(value, { code: 'abcd1234', chars: 4 })
})

test('save_token_expand resolves codes and counts expands', async () => {
  const { self, tools } = install()
  const value = await tools.get('save_token_expand').execute({ id: 'abcd1234' })
  assert.deepEqual(value, { id: 'abcd1234', chars: 11, source: 'context-saver', text: 'hello world' })
  assert.equal(self.stats.expands, 1)
})

