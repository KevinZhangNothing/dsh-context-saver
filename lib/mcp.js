/**
 * Pi-style MCP exposure for DeepSeek Harness.
 *
 * Servers are connected by this plugin instead of being registered as direct
 * tools. Their tools are reachable through `mcp_find_tools` /
 * `mcp_show_tool` / `mcp_call_tool`, so full input schemas never enter
 * the model tool declarations (PTC renders every registered tool into the
 * system prompt).
 *
 * MCP servers may change their tool list at runtime. `tools/list_changed`
 * notifications relist every server through the same path; a miss in the
 * broker triggers one rate-limited relist for servers that change silently.
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { StdioMcpServer } from './mcp-client.js'
import { decodeToolName, encodeToolName, renderServersSection, searchCatalog } from './catalog.js'

const EXPOSURES = new Set(['deferred', 'direct', 'hidden'])
const LIST_TIMEOUT_MS = 30000
/** Minimum gap between two automatic (miss-triggered) relists of one server. */
const AUTO_REFRESH_COOLDOWN_MS = 3000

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

  function isCurrent(record, client) {
    return records.get(record.server.name) === record && (client === undefined || record.client === client)
  }

  /** Rebuild the broker catalog in place from every ready record. */
  function rebuildCatalog() {
    const nextEntries = []
    const nextByName = new Map()
    for (const record of records.values()) {
      if (record.status !== 'ready') continue
      for (const tool of record.tools) {
        const entry = {
          name: encodeToolName(record.server.name, tool.name),
          server: record.server.name,
          tool: tool.name,
          description: tool.description ?? '',
          inputSchema: tool.inputSchema,
        }
        if (nextByName.has(entry.name)) continue
        nextByName.set(entry.name, entry)
        nextEntries.push(entry)
      }
    }
    entries.splice(0, entries.length, ...nextEntries)
    byName.clear()
    for (const [key, value] of nextByName) byName.set(key, value)
  }

  function nameDelta(before, after) {
    const previous = new Set(before.map(tool => tool?.name))
    const next = new Set(after.map(tool => tool?.name))
    return {
      added: [...next].filter(name => !previous.has(name)),
      removed: [...previous].filter(name => !next.has(name)),
    }
  }

  /** Apply one successful relist; the whole page set replaces the old catalog. */
  function applyTools(record, client, tools, reason) {
    if (!isCurrent(record, client)) return false
    const before = record.tools
    record.tools = tools
    rebuildCatalog()
    refreshSection()
    const { added, removed } = nameDelta(before, tools)
    try {
      hooks.onToolsRefreshed?.({ server: record.server.name, reason, count: tools.length, added, removed })
    } catch (error) {
      ctx.logger?.warn?.(`mcp-exposure: refresh hook failed: ${error instanceof Error ? error.message : error}`)
    }
    hooks.onCatalogChanged?.()
    return true
  }

  /**
   * Serial worker: a notification that lands while a list is in flight sets
   * `refreshRequested`, and the loop relists once more when the current list
   * settles. Failures keep the previous catalog and leave the server ready.
   */
  async function runRefreshLoop(record) {
    let ok = true
    while (record.refreshRequested) {
      // Still connecting: leave the flag for connect() to pick up after it
      // has finished the initial tools/list.
      if (record.status !== 'ready') break
      record.refreshRequested = false
      const reason = record.refreshReason ?? 'refresh'
      record.refreshReason = undefined
      const client = record.client
      const before = record.tools
      try {
        const tools = await client.listTools(LIST_TIMEOUT_MS)
        if (!isCurrent(record, client)) return ok
        ok = applyTools(record, client, tools, reason) || ok
      } catch (error) {
        ok = false
        if (isCurrent(record, client) && record.status === 'ready') {
          ctx.logger?.warn?.(`mcp-exposure: relisting ${record.server.name} failed (${error instanceof Error ? error.message : error}); keeping ${before.length} cached tool(s)`)
        }
        break
      }
    }
    return ok
  }

  function requestRefresh(record, reason = 'refresh') {
    record.refreshRequested = true
    record.refreshReason ??= reason
    if (!record.refreshLoop) {
      record.refreshLoop = runRefreshLoop(record)
        .catch((error) => {
          ctx.logger?.warn?.(`mcp-exposure: relisting ${record.server.name} failed: ${error instanceof Error ? error.message : error}`)
          return false
        })
        .finally(() => {
          record.refreshLoop = null
          if (record.refreshRequested && record.status === 'ready' && isCurrent(record)) {
            void requestRefresh(record, 'refresh')
          }
        })
    }
    return record.refreshLoop
  }

  /** Miss-triggered refresh, rate-limited per server. Returns whether it ran. */
  async function autoRefresh(record, reason) {
    if (record === undefined || record.status !== 'ready') return false
    const now = Date.now()
    if (now - record.lastAutoRefreshAt < AUTO_REFRESH_COOLDOWN_MS) return false
    record.lastAutoRefreshAt = now
    await requestRefresh(record, reason)
    return true
  }

  /** An unknown `mcp__<server>__<tool>` name may simply be ahead of the catalog. */
  async function refreshForMissing(name, reason) {
    const decoded = decodeToolName(name)
    if (decoded === null) return false
    return autoRefresh(records.get(decoded.server), reason)
  }

  async function connect(server) {
    const record = {
      server,
      status: 'connecting',
      tools: [],
      client: null,
      error: null,
      // Per-server refresh state: one worker at a time, flags coalesce bursts.
      refreshLoop: null,
      refreshRequested: false,
      refreshReason: undefined,
      lastAutoRefreshAt: 0,
    }
    records.set(server.name, record)
    rebuildCatalog()
    refreshSection()
    try {
      const client = new StdioMcpServer({
        name: server.name,
        command: server.command,
        args: server.args,
        env: server.env,
        cwd: server.cwd,
        startupTimeoutMs: server.startupTimeoutMs,
        onToolsListChanged: () => {
          // A replaced or disconnected connection must not schedule work.
          if (!isCurrent(record, client)) return
          void requestRefresh(record, 'notification')
        },
      })
      record.client = client
      await client.start()
      const tools = await client.listTools(LIST_TIMEOUT_MS)
      if (!isCurrent(record)) return
      record.tools = tools
      record.status = 'ready'
      record.error = null
      rebuildCatalog()
    } catch (error) {
      if (!isCurrent(record)) return
      record.status = 'failed'
      record.error = error instanceof Error ? error.message : String(error)
      ctx.logger?.warn?.(`mcp-exposure: ${server.name} unavailable: ${record.error}`)
    }
    rebuildCatalog()
    refreshSection()
    hooks.onCatalogChanged?.()
    // A notification that arrived during the initial list was parked above.
    if (record.status === 'ready' && record.refreshRequested) void requestRefresh(record, 'notification')
  }

  async function startAll() {
    await Promise.allSettled([...records.values()].map(record => connect(record.server)))
  }

  /** Drop one server: close its client and forget its catalog entries. */
  async function disconnect(name) {
    const record = records.get(name)
    if (record !== undefined) {
      records.delete(name)
      record.refreshRequested = false
      try {
        await record.client?.close?.()
      } catch {
        // A dead client is already gone.
      }
    }
    rebuildCatalog()
    refreshSection()
    hooks.onCatalogChanged?.()
  }

  /** Explicit relist: every ready server, or just the named ones. */
  async function refreshServers(names, reason = 'explicit') {
    const targets = names === undefined
      ? [...records.values()]
      : names.map(name => records.get(name)).filter(record => record !== undefined)
    await Promise.all(targets.filter(record => record.status === 'ready').map(record => requestRefresh(record, reason)))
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

  return { records, entries, byName, connect, disconnect, startAll, waitReady, refreshSection, sectionDisposer: () => sectionDisposer?.(), toolNames: () => [...byName.keys()], requestRefresh, autoRefresh, refreshForMissing, refreshServers }
}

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
    runtime.records.set(server.name, {
      server,
      status: 'connecting',
      tools: [],
      client: null,
      error: null,
      refreshLoop: null,
      refreshRequested: false,
      refreshReason: undefined,
      lastAutoRefreshAt: 0,
    })
  }

  ctx.tools.register(defineTool({
    name: 'mcp_find_tools',
    description: 'Search MCP tools that are exposed on demand. Omit the query to list the catalog. Use the exact returned name with mcp_show_tool or mcp_call_tool. Pass refresh: true to relist servers whose tool set may have changed.',
    parameters: {
      query: { type: 'string', description: 'Keywords describing the needed capability.' },
      server: { type: 'string', description: 'Optional exact MCP server name.' },
      limit: { type: 'number', description: 'Result count, 1-50 (default 8).' },
      refresh: { type: 'boolean', description: 'Relist this server first (or every ready server when server is omitted) before searching.' },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: renderMatches(value) }] },
    async execute(args) {
      if (args.refresh === true) await runtime.refreshServers(args.server === undefined ? undefined : [args.server], 'explicit')
      const search = () => {
        const pool = args.server === undefined ? runtime.entries : runtime.entries.filter(entry => entry.server === args.server)
        return { pool, matches: searchCatalog(pool, args.query, args.limit) }
      }
      let { pool, matches } = search()
      // A silent server-side list change looks exactly like an empty match;
      // relist once (rate-limited) before reporting nothing.
      if (args.refresh !== true && matches.length === 0 && args.server !== undefined) {
        if (await runtime.autoRefresh(runtime.records.get(args.server), 'find-empty')) {
          ;({ pool, matches } = search())
        }
      }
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
      let entry = runtime.byName.get(args.name)
      if (entry === undefined && await runtime.refreshForMissing(args.name, 'unknown-tool')) {
        entry = runtime.byName.get(args.name)
      }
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
      let entry = runtime.byName.get(args.name)
      // The name may have just appeared server-side; relist once before failing.
      if (entry === undefined && await runtime.refreshForMissing(args.name, 'unknown-tool')) {
        entry = runtime.byName.get(args.name)
      }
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