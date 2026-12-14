/**
 * Pi-style MCP exposure for DeepSeek Harness.
 *
 * Servers are connected by this plugin instead of being registered as direct
 * tools. Their tools are reachable through `mcp_find_tools` /
 * `mcp_show_tool` / `mcp_call_tool`, so full input schemas never enter
 * the model tool declarations (PTC renders every registered tool into the
 * system prompt).
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { StdioMcpServer } from './mcp-client.js'
import { encodeToolName, renderServersSection, searchCatalog } from './catalog.js'

const EXPOSURES = new Set(['deferred', 'direct', 'hidden'])

/** Volatile Config leaves arrive as references in the host; clients get plain values. */
const unwrap = (value) => (value && typeof value.get === 'function' ? value.get() : value)

function numberOption(value, fallback) {
  const plain = unwrap(value)
  return typeof plain === 'number' && Number.isFinite(plain) ? plain : fallback
}


function textBlocks(result) {
  const blocks = Array.isArray(result?.content) ? result.content : []
  const parts = blocks.map(block => (block?.type === 'text' ? block.text : `[${block?.type ?? 'block'} omitted]`))
  return parts.length > 0 ? parts.join('\n') : JSON.stringify(result ?? null, null, 2)
}

function renderMatches(value) {
  if (!value?.matches?.length) return `No MCP tool matches${value?.query ? ` "${value.query}"` : ''}.`
  return [
    `${value.matches.length} of ${value.total} MCP tools:`,
    ...value.matches.map(m => `- ${m.name} — ${(m.description ?? '').slice(0, 120)}`),
  ].join('\n')
}

function renderDescription(value) {
  return [
    `${value.name} (server ${value.server})`,
    value.description ?? '',
    '',
    `input schema: ${JSON.stringify(value.inputSchema ?? {}, null, 2)}`,
  ].join('\n')
}

/** Per-server runtime state: connection, catalog, readiness. */
function createRuntime(config, ctx, hooks = {}) {
  const records = new Map()
  const entries = []
  const byName = new Map()
  let sectionDisposer
  let sectionText

  function sectionSnapshot() {
    return [...records.values()].map(record => ({
      name: record.server.name,
      status: record.status,
      tools: record.tools,
      description: record.server.description,
    }))
  }

  function refreshSection() {
    const text = renderServersSection(sectionSnapshot(), numberOption(config.maxServersSectionChars, 4096))
    if (text === sectionText) return
    sectionText = text
    sectionDisposer?.()
    sectionDisposer = undefined
    if (text !== undefined) {
      sectionDisposer = ctx.systemPrompt.section({ name: 'mcp_servers', order: 520, text })
    }
  }

  async function connect(server) {
    const record = { server, status: 'connecting', tools: [], client: null, error: null }
    records.set(server.name, record)
    refreshSection()
    try {
      const client = new StdioMcpServer({
        name: server.name,
        command: server.command,
        args: server.args,
        env: server.env,
        cwd: server.cwd,
        startupTimeoutMs: server.startupTimeoutMs,
      })
      record.client = client
      await client.start()
      record.tools = await client.listTools()
      record.status = 'ready'
      for (const tool of record.tools) {
        const entry = {
          name: encodeToolName(server.name, tool.name),
          server: server.name,
          tool: tool.name,
          description: tool.description ?? '',
          inputSchema: tool.inputSchema,
        }
        if (byName.has(entry.name)) continue
        byName.set(entry.name, entry)
        entries.push(entry)
      }
    } catch (error) {
      record.status = 'failed'
      record.error = error instanceof Error ? error.message : String(error)
      ctx.logger?.warn?.(`mcp-exposure: ${server.name} unavailable: ${record.error}`)
    }
    refreshSection()
    hooks.onCatalogChanged?.()
  }

  async function startAll() {
    await Promise.allSettled([...records.values()].map(record => connect(record.server)))
  }

  /** Drop one server: close its client and forget its catalog entries. */
  async function disconnect(name) {
    const record = records.get(name)
    if (record !== undefined) {
      records.delete(name)
      try {
        await record.client?.close?.()
      } catch {
        // A dead client is already gone.
      }
    }
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      if (entries[index].server === name) entries.splice(index, 1)
    }
    for (const [key, value] of byName) {
      if (value.server === name) byName.delete(key)
    }
    refreshSection()
    hooks.onCatalogChanged?.()
  }

  function waitReady(serverName) {
    const record = records.get(serverName)
    if (record === undefined) throw new Error(`MCP server "${serverName}" is not configured`)
    if (record.status === 'ready') return Promise.resolve(record)
    return record.readyPromise ??= new Promise((resolve, reject) => {
      const startedAt = Date.now()
      const poll = setInterval(() => {
        const current = records.get(serverName)
        if (current?.status === 'ready') { clearInterval(poll); resolve(current) }
        else if (current?.status === 'failed') { clearInterval(poll); reject(new Error(current.error ?? 'unavailable')) }
        else if (Date.now() - startedAt > (current?.server.startupTimeoutMs ?? 30000)) {
          clearInterval(poll)
          reject(new Error(`MCP server "${serverName}" did not become ready in time`))
        }
      }, 50)
      poll.unref?.()
    })
  }

  return { records, entries, byName, connect, disconnect, startAll, waitReady, refreshSection, sectionDisposer: () => sectionDisposer?.(), toolNames: () => [...byName.keys()] }
}

/**
 * Connect the configured MCP servers and register the on-demand broker.
 * Servers are never registered as direct tools, so their schemas stay out of
 * the model tool declarations.
 */
/**
 * Connect the configured MCP servers and register the on-demand broker.
 * Servers are never registered as direct tools, so their schemas stay out of
 * the model tool declarations. Oversized results are folded by the caller.
 */
export function installMcpExposure(ctx, config, hooks = {}) {
  const servers = (config.servers ?? []).map(server => {
    const exposure = EXPOSURES.has(server.exposure) ? server.exposure : 'deferred'
    if (exposure === 'direct') {
      ctx.logger?.warn?.(`mcp-exposure: ${server.name} requests exposure "direct", which this plugin does not register; treating it as deferred`)
    }
    return { ...server, exposure }
  })

  const runtime = createRuntime(config, ctx, hooks)
  const active = servers.filter(server => server.exposure !== 'hidden')
  for (const server of active) {
    runtime.records.set(server.name, { server, status: 'connecting', tools: [], client: null, error: null })
  }

  ctx.tools.register(defineTool({
    name: 'mcp_find_tools',
    description: 'Search MCP tools that are exposed on demand. Omit the query to list the catalog. Use the exact returned name with mcp_show_tool or mcp_call_tool.',
    parameters: {
      query: { type: 'string', description: 'Keywords describing the needed capability.' },
      server: { type: 'string', description: 'Optional exact MCP server name.' },
      limit: { type: 'number', description: 'Result count, 1-50 (default 8).' },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: renderMatches(value) }] },
    async execute(args) {
      const pool = args.server === undefined ? runtime.entries : runtime.entries.filter(entry => entry.server === args.server)
      const matches = searchCatalog(pool, args.query, args.limit)
      return {
        query: args.query ?? '',
        total: pool.length,
        matches: matches.map(m => ({ name: m.name, server: m.server, tool: m.tool, description: m.description, score: m.score })),
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'mcp_show_tool',
    description: 'Return one on-demand MCP tool\'s description and full input schema.',
    parameters: {
      name: { type: 'string', required: true, description: 'Exact mcp__<server>__<tool> name from mcp_find_tools.' },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: renderDescription(value) }] },
    async execute(args) {
      const entry = runtime.byName.get(args.name)
      if (entry === undefined) throw new Error(`unknown MCP tool "${args.name}"; call mcp_find_tools first`)
      return { name: entry.name, server: entry.server, tool: entry.tool, description: entry.description, inputSchema: entry.inputSchema }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'mcp_call_tool',
    description: 'Execute one on-demand MCP tool by exact name. Pass arguments matching its input schema.',
    parameters: {
      name: { type: 'string', required: true, description: 'Exact mcp__<server>__<tool> name.' },
      arguments: { type: 'json', description: 'Arguments matching the tool input schema.' },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: textBlocks(value) }] },
    async execute(args) {
      const entry = runtime.byName.get(args.name)
      if (entry === undefined) throw new Error(`unknown MCP tool "${args.name}"; call mcp_find_tools first`)
      const record = await runtime.waitReady(entry.server)
      const result = await record.client.callTool(entry.tool, args.arguments ?? {}, numberOption(config.callTimeoutMs, 120000))
      const cap = numberOption(config.maxInlineToolChars, 40000)
      const text = textBlocks(result)
      if (text.length > cap && typeof hooks.foldExternal === 'function') {
        return { content: [{ type: 'text', text: hooks.foldExternal(text, entry.name) }], folded: true, chars: text.length }
      }
      return result ?? { content: [] }
    },
  }))

  ctx.effect(() => {
    void runtime.startAll()
    return () => {
      runtime.sectionDisposer()
      for (const record of runtime.records.values()) record.client?.close?.()
    }
  })
  return runtime
}
