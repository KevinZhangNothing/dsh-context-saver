/**
 * dsh-context-saver: one plugin for the whole context budget.
 *
 * 1. MCP tools are exposed on demand (search/describe/execute), so their
 *    schemas never enter the model tool declarations.
 * 2. Stale tool results fold into `{#code FOLDED}` pointers, reversible
 *    through `recall_folded` / `unfold`.
 * 3. Compaction reuses the shipped basic engine but overrides its one
 *    documented hook `summarize()` to emit a deterministic seed index.
 */
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { freezeMessage } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unwatchFile, watchFile, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { codeOfFoldedText, estimateTokens, foldMarker, fnv1a, isFoldedText, renderSeedIndex, seedEntries, selectFolds, textOfBlocks } from './fold.js'
import { installMcpExposure } from './mcp.js'
import { isReducedText, reduceToolResult, REDUCE_DEFAULTS } from './reduce.js'
import { trimMessages } from './trim.js'

const SECTION_TEXT = [
  '## Folded tool results',
  '',
  'Older tool results may be replaced by a `{#code FOLDED}` pointer. It keeps size, first line, error lines, and a stable code; the body is not in context.',
  'Read the original with `recall_folded({ code })`; restore it with `unfold({ code })` only when the body is needed again. Do not rerun a tool merely to read folded output.',
  'Folding is a discrete event, so a fold invalidates the prompt prefix once; keep that in mind before asking for a larger tail.',
].join('\n')

/** Numeric/boolean fields the settings page may write into context-saver.json. */
const EDITABLE_SETTINGS = {
  auto: 'boolean',
  thresholdRatio: 'number',
  headroomTokens: 'number',
  retainRatio: 'number',
  retainTokens: 'number',
  maxInlineToolChars: 'number',
  foldAtRatio: 'number',
  coldFoldAtRatio: 'number',
  foldStepRatio: 'number',
  tailRatio: 'number',
  contextWindow: 'number',
  foldAtTokens: 'number',
  foldStepTokens: 'number',
  tailTokens: 'number',
  minFoldChars: 'number',
  seedIndexMaxChars: 'number',
  callTimeoutMs: 'number',
  maxServersSectionChars: 'number',
  reduceInline: 'boolean',
  reduceMinBytes: 'number',
  reduceMinSavingBytes: 'number',
  reduceKeepRatioMax: 'number',
  trimEnabled: 'boolean',
  trimThinking: 'boolean',
  trimRepeatedReads: 'boolean',
  trimTerminalArgs: 'boolean',
  trimMiddleTurns: 'boolean',
  keepHeadTurns: 'number',
  keepTailTurns: 'number',
}

/** Cap for a legacy spill file handed back by `save_token_expand`. */
const MAX_SPILL_READ = 32 * 1024 * 1024

/** Read one legacy spill file, bounded so one expand cannot blow up the context. */
function readSpillFile(locator) {
  const info = statSync(locator)
  if (!info.isFile()) throw new Error(`not a file: ${locator}`)
  const truncated = info.size > MAX_SPILL_READ
  const raw = readFileSync(locator)
  return { text: (truncated ? raw.subarray(0, MAX_SPILL_READ) : raw).toString('utf8'), truncated }
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', chunk => chunks.push(typeof chunk === 'string' ? chunk : chunk.toString()))
    req.on('end', () => resolve(chunks.join('')))
    req.on('error', reject)
  })
}

const serverSchema = z.object({
  name: z.string().required(),
  command: z.string().required(),
  args: z.array(z.string()).default([]),
  env: z.dict(z.string()).default({}),
  cwd: z.string(),
  description: z.string(),
  exposure: z.string().default('deferred'),
  startupTimeoutMs: z.number().step(1).min(1).default(30000),
})

function unwrap(value) {
  return value && typeof value.get === 'function' ? value.get() : value
}

function num(value, fallback) {
  const plain = unwrap(value)
  return typeof plain === 'number' && Number.isFinite(plain) ? plain : fallback
}

/** Volatile-Config-safe snapshot for the inherited engine policy. */
/** Plugin-owned settings file; nothing here touches the App or profile config. */
function homeSettings() {
  const file = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'context-saver.json')
  try {
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
  } catch {
    return {}
  }
}

function plainPolicy(config) {
  const source = config ?? {}
  // The inherited engine validates this snapshot against BasicCompactionConfig,
  // which rejects unknown keys: emit only its fields, never the MCP/fold ones.
  const policy = {
    auto: unwrap(source.auto) !== false,
    thresholdRatio: num(source.thresholdRatio, 0.45),
    headroomTokens: num(source.headroomTokens, 65536),
    maxTokens: num(source.maxTokens, 65536),
    compactionRetries: num(source.compactionRetries, 1),
    maxOverflowRetries: num(source.maxOverflowRetries, 1),
    summarizationProvider: typeof source.summarizationProvider === 'string' ? source.summarizationProvider : '',
    summarizationModel: typeof source.summarizationModel === 'string' ? source.summarizationModel : '',
  }
  // Absolute retention wins; the ratio is only a fallback. Sending both would
  // make the inherited validator decide, so emit exactly one.
  const retainTokens = num(source.retainTokens, 0)
  if (retainTokens > 0) policy.retainTokens = retainTokens
  else policy.retainRatio = num(source.retainRatio, 0.16)
  if (Array.isArray(source.modelPolicies)) policy.modelPolicies = source.modelPolicies
  return policy
}

export class ContextSaver extends BasicCompactionEngine {
  static inject = [...new Set([...(BasicCompactionEngine.inject ?? []), 'tools', 'systemPrompt', 'llm'])]

  static Config = z.object({
    servers: z.array(serverSchema).default([]),
    callTimeoutMs: z.number().step(1).min(1).default(120000).volatile(),
    maxServersSectionChars: z.number().step(1).min(256).default(4096).volatile(),
    auto: z.boolean().default(true).volatile(),
    thresholdRatio: z.number().min(0.01).max(1).default(0.45).volatile(),
    headroomTokens: z.number().step(1).min(0).default(65536).volatile(),
    retainRatio: z.number().min(0.01).max(0.9).default(0.16).volatile(),
    retainTokens: z.number().step(1).min(0).default(12000).volatile(),
    maxInlineToolChars: z.number().step(1).min(1000).default(40000).volatile(),
    summarizationProvider: z.string().default(''),
    summarizationModel: z.string().default(''),
    maxTokens: z.number().step(1).min(1).default(65536).volatile(),
    compactionRetries: z.number().step(1).min(0).default(1),
    maxOverflowRetries: z.number().step(1).min(0).default(1),
    foldAtRatio: z.number().min(0.05).max(0.9).default(0.45).volatile(),
    coldFoldAtRatio: z.number().min(0.05).max(0.9).default(0.25).volatile(),
    foldStepRatio: z.number().min(0.01).max(0.5).default(0.12).volatile(),
    tailRatio: z.number().min(0.01).max(0.5).default(0.12).volatile(),
    contextWindow: z.number().step(1).min(1000).default(1048576).volatile(),
    foldAtTokens: z.number().step(1).min(0).default(0).volatile(),
    foldStepTokens: z.number().step(1).min(0).default(0).volatile(),
    tailTokens: z.number().step(1).min(0).default(0).volatile(),
    minFoldChars: z.number().step(1).min(1).default(2000).volatile(),
    seedIndexMaxChars: z.number().step(1).min(512).default(24000).volatile(),
    // In-place slimming borrowed from dsh-plugin-save-token: keep a
    // structure-preserving body inline instead of folding it away.
    reduceInline: z.boolean().default(true).volatile(),
    reduceMinBytes: z.number().step(1).min(200).default(8192).volatile(),
    reduceMinSavingBytes: z.number().step(1).min(0).default(1024).volatile(),
    reduceKeepRatioMax: z.number().min(0.1).max(1).default(0.72).volatile(),
    // Send-time trimming (ported from DaVinci-2nd/dsh-context-saver): the
    // request copy is trimmed, the local session log stays complete.
    trimEnabled: z.boolean().default(true).volatile(),
    trimThinking: z.boolean().default(true).volatile(),
    trimRepeatedReads: z.boolean().default(true).volatile(),
    trimTerminalArgs: z.boolean().default(false).volatile(),
    trimMiddleTurns: z.boolean().default(false).volatile(),
    keepHeadTurns: z.number().step(1).min(1).default(5).volatile(),
    keepTailTurns: z.number().step(1).min(1).default(5).volatile(),
  })

  rawConfig
  store = new Map()
  unfolded = new Set()
  sidecarDir
  sidecarLoaded = false
  folding = new WeakSet()
  /** Requests this plugin already rebuilt at `llm/stream`, so re-entry falls through. */
  trimmedRequests = new WeakSet()
  /** Process-lifetime counters surfaced by the settings page and diag log. */
  stats = {
    trims: 0,
    trimCharsIn: 0,
    reduceItems: 0,
    reducedBytesIn: 0,
    reducedBytesOut: 0,
    folds: 0,
    foldedChars: 0,
    expands: 0,
    seedIndexes: 0,
  }

  constructor(ctx, config) {
    // Precedence: plugin-owned settings file > bundle row config > schema
    // defaults. The base engine only ever receives its own fields.
    const bundleConfig = config ?? {}
    const merged = { ...bundleConfig, ...homeSettings() }
    super(ctx, plainPolicy(merged))
    this.bundleConfig = bundleConfig
    this.rawConfig = merged
    this.sidecarDir = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'context-saver')
    this.syncPolicy()
    this.installFolding(ctx)
    this.installRequestTrim(ctx)
    this.agents = new Set()
    this.masks = new Map()
    this.bySession = new Map()
    this.lastUsage = new Map()
    this.deniedNames = new Set()
    this.knownTools = new Set(this.loadCatalogCache())
    this.innerSettings = homeSettings()
    this.signatures = new Map()
    const servers = this.activeServers()
    this.activeNames = new Set(servers.map(server => server.name))
    this.mcp = installMcpExposure(ctx, { ...merged, servers }, {
      foldExternal: (text, label) => this.foldExternal(text, label),
      onCatalogChanged: () => { this.rememberCatalog(); this.refreshDenials() },
      onToolsRefreshed: ({ server, reason, count, added, removed }) => {
        this.diag(`mcp-tools server=${server} reason=${reason} count=${count} added=${added.join(',') || '-'} removed=${removed.join(',') || '-'}`)
      },
    })
    for (const server of servers) this.signatures.set(server.name, JSON.stringify(server))
    this.diag(`mount servers=${servers.length} mirror=${this.mirrorServers().length} overlay=${(this.innerSettings.servers ?? []).length}`)
    this.installDenial(ctx)
    this.pruneKnownTools()
    this.installWatcher(ctx)
    this.hostCtx = ctx
    this.installConfigRoute(ctx)
  }

  /** Settings page backend: the browser half reads and writes the same JSON. */
  installConfigRoute(ctx) {
    if (typeof ctx.inject !== 'function') return
    ctx.inject(['webServer'], (child) => {
      try {
        child.effect(() => child.webServer.register({
          kind: 'exact',
          auth: 'required',
          path: '/dsh-context-saver/config',
          handler: (req, res) => { void this.serveConfig(req, res) },
        }), 'context-saver:config-route')
      } catch (error) {
        this.diag(`config route unavailable ${error?.message ?? error}`)
      }
    })
  }

  settingsPath() {
    return join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'context-saver.json')
  }

  configSnapshot() {
    const effective = { ...(this.bundleConfig ?? {}), ...(homeSettings() ?? {}) }
    const values = {}
    // Cordis hands the constructor schema-normalized config whose fields are
    // reactive accessors, not plain values: reading one yields an object whose
    // `get()` returns the number. Copying the accessor straight into the
    // snapshot serialized every field as `{}`, so the settings page showed
    // blanks for values that were in fact in effect. Unwrap here, the same way
    // every other reader in this file does.
    for (const key of Object.keys(EDITABLE_SETTINGS)) values[key] = unwrap(effective[key])
    return {
      path: this.settingsPath(),
      values,
      servers: this.activeServers().map(server => server.name),
      stats: { ...this.stats },
    }
  }

  async serveConfig(req, res) {
    const send = (status, body) => {
      res.statusCode = status
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.end(JSON.stringify(body))
    }
    try {
      if (req.method === 'GET') {
        send(200, this.configSnapshot())
        return
      }
      if (req.method !== 'POST') {
        send(405, { error: 'method not allowed' })
        return
      }
      const raw = await readRequestBody(req)
      let parsed = {}
      try {
        parsed = raw === '' ? {} : JSON.parse(raw)
      } catch {
        send(400, { error: 'invalid JSON body' })
        return
      }
      const patch = parsed?.patch
      if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
        send(400, { error: 'patch object required' })
        return
      }
      const current = homeSettings() ?? {}
      const next = { ...current }
      for (const [key, value] of Object.entries(patch)) {
        const type = EDITABLE_SETTINGS[key]
        if (type === undefined) continue
        if (type === 'boolean' && typeof value !== 'boolean') {
          send(400, { error: `${key} must be a boolean` })
          return
        }
        if (type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) {
          send(400, { error: `${key} must be a finite number` })
          return
        }
        next[key] = value
      }
      mkdirSync(dirname(this.settingsPath()), { recursive: true })
      writeFileSync(this.settingsPath(), `${JSON.stringify(next, null, 2)}\n`)
      this.scheduleReload(this.hostCtx)
      send(200, this.configSnapshot())
    } catch (error) {
      send(500, { error: String(error?.message ?? error) })
    }
  }

  /** Watch both the plugin settings and the official manager so the list never goes stale. */
  installWatcher(ctx) {
    const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
    const files = [join(home, 'context-saver.json'), join(home, 'mcp-manager.json')]
    const listener = () => {
      try {
        this.scheduleReload(ctx)
      } catch (error) {
        this.diag(`reload error ${error?.message ?? error}`)
      }
    }
    for (const file of files) watchFile(file, { interval: 1000 }, listener)
    ctx.effect(() => () => { for (const file of files) unwatchFile(file, listener) })
    // Official Connectors: @deepseek-ai/dsh-mcp-manager/server rows are the source of
    // truth. Watch the profile patch they are written to, and re-read on change.
    if (typeof ctx.inject === 'function') {
      ctx.inject(['configEditor'], (child) => {
        try {
          this.editor = child.configEditor
          const documentPath = child.configEditor?.documentPath
          if (typeof documentPath === 'string') {
            watchFile(documentPath, { interval: 1000 }, listener)
            child.effect(() => () => unwatchFile(documentPath, listener))
          }
          this.scheduleReload(ctx)
        } catch (error) {
          this.diag(`editor unavailable ${error?.message ?? error}`)
        }
      })
    }
  }

  /** Servers managed by the official Connectors: @deepseek-ai/dsh-mcp-manager/server rows. */
  mirrorServers() {
    const editor = this.editor
    if (editor === undefined) return this.lastMirror ?? []
    let rows
    try {
      rows = editor.configuration()
    } catch (error) {
      this.diag(`configuration unreadable ${error?.message ?? error}`)
      return this.lastMirror ?? []
    }
    const servers = []
    for (const item of rows) {
      const options = item?.entry?.options ?? {}
      if (options.name !== '@deepseek-ai/dsh-mcp-manager/server') continue
      if (options.disabled === true) continue
      const config = { ...(item.inherited ?? {}), ...(item.override ?? {}) }
      if (config.transport !== 'stdio' || typeof config.serverName !== 'string' || typeof config.command !== 'string') continue
      servers.push({
        name: config.serverName,
        command: config.command,
        args: Array.isArray(config.args) ? config.args : [],
        env: config.env && typeof config.env === 'object' ? config.env : {},
        cwd: typeof config.cwd === 'string' && config.cwd !== '' ? config.cwd : undefined,
      })
    }
    this.lastMirror = servers
    return servers
  }

  /** Manager list first, then per-server overrides/extras from the settings file. */
  activeServers() {
    const byName = new Map()
    for (const server of this.mirrorServers()) byName.set(server.name, server)
    for (const override of this.innerSettings?.servers ?? []) {
      if (typeof override?.name !== 'string') continue
      if (override.disabled === true) {
        byName.delete(override.name)
        continue
      }
      const base = byName.get(override.name) ?? {}
      const merged = { ...base, ...override }
      delete merged.disabled
      if (typeof merged.command === 'string') byName.set(override.name, merged)
    }
    return [...byName.values()]
  }

  scheduleReload(ctx) {
    if (this.reloadTimer !== undefined) clearTimeout(this.reloadTimer)
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = undefined
      void this.reloadServers(ctx)
    }, 500)
    this.reloadTimer.unref?.()
  }

  /** Diff the server list and reconnect only what changed. */
  async reloadServers(ctx) {
    const settings = homeSettings() ?? {}
    const next = { ...this.bundleConfig, ...settings }
    this.innerSettings = settings
    const servers = this.activeServers()
    this.activeNames = new Set(servers.map(server => server.name))
    const upcoming = new Map(servers.map(server => [server.name, JSON.stringify(server)]))
    const previous = this.signatures ?? new Map()
    const added = []
    const changed = []
    const removed = []
    for (const name of previous.keys()) {
      if (!upcoming.has(name)) removed.push(name)
    }
    for (const [name, signature] of upcoming) {
      const before = previous.get(name)
      if (before === undefined) added.push(name)
      else if (before !== signature) changed.push(name)
    }
    for (const name of [...removed, ...changed]) {
      await this.mcp?.disconnect?.(name)
    }
    for (const server of servers) {
      if (!added.includes(server.name) && !changed.includes(server.name)) continue
      void this.mcp?.connect?.(server)
    }
    this.signatures = upcoming
    this.rawConfig = next
    this.syncPolicy()
    this.pruneKnownTools()
    this.refreshDenials()
    this.diag(`reload servers=${servers.length} mirror=${this.mirrorServers().length} added=${added.join(',') || '-'} removed=${removed.join(',') || '-'} changed=${changed.join(',') || '-'}`)
  }

  /** Servers this plugin brokers; only their direct tools are hidden. */
  denyServers() {
    return this.activeNames ?? new Set()
  }

  serverOf(name) {
    return name.startsWith('mcp__') ? name.slice(5).split('__')[0] : ''
  }

  /** Drop cached names whose server is no longer configured. */
  pruneKnownTools() {
    // Before configEditor is injected we cannot know the official server list yet:
    // pruning against the overlay alone would wipe the warm catalog cache.
    if (this.editor === undefined) return
    const keep = this.denyServers()
    let changed = false
    for (const name of [...this.knownTools]) {
      if (keep.has(this.serverOf(name))) continue
      this.knownTools.delete(name)
      this.deniedNames.delete(name)
      changed = true
    }
    if (changed) this.writeCatalogCache()
  }

  writeCatalogCache() {
    try {
      writeFileSync(this.catalogCachePath(), JSON.stringify([...this.knownTools].sort(), null, 2))
    } catch {
      // Cache is best-effort.
    }
  }

  /** Re-derive the plain policy snapshot so live Settings edits reach the inherited engine. */
  syncPolicy() {
    try {
      this.config = plainPolicy(this.rawConfig)
    } catch (error) {
      this.ctx?.logger?.warn?.(`context-saver: config not writable (${error?.message ?? error}); volatile edits are ignored`)
    }
  }

  async compactIfNeeded(agent, trigger, signal) {
    this.syncPolicy()
    return super.compactIfNeeded(agent, trigger, signal)
  }

  async compactNow(agent, signal, sourceCommandId) {
    this.syncPolicy()
    return super.compactNow(agent, signal, sourceCommandId)
  }

  async compactRegion(start, end, agent, signal) {
    this.syncPolicy()
    return super.compactRegion(start, end, agent, signal)
  }

  /** Deterministic compaction: verbatim seed index instead of an LLM summary. */
  async summarize(input, agent) {
    const text = renderSeedIndex(
      seedEntries(input?.messages ?? []),
      num(this.rawConfig?.seedIndexMaxChars, 24000),
    )
    this.stats.seedIndexes += 1
    this.persistSeedIndex(agent, text)
    return { summary: [{ type: 'text', text }], provider: 'deterministic', model: 'seed-index' }
  }

  /** Persist the deterministic index so compaction replays identically (Pi parity). */
  persistSeedIndex(agent, text) {
    try {
      mkdirSync(this.sidecarDir, { recursive: true })
      appendFileSync(join(this.sidecarDir, 'seed-index.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), sessionId: agent?.session?.id, chars: text.length, text })}\n`)
    } catch {
      // Persistence is best-effort; compaction still works.
    }
  }

  installFolding(ctx) {
    ctx.tools.register(defineTool({
      name: 'recall_folded',
      description: 'Read the original body of a folded tool result by its FOLDED code. Read-only; does not change context.',
      parameters: {
        code: { type: 'string', required: true, description: 'Code from a {#code FOLDED} pointer.' },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: value.text }] },
      execute: async (args) => {
        const hit = this.lookup(args.code)
        if (hit === undefined) throw new Error(`unknown fold code "${args.code}"`)
        return { code: args.code, chars: hit.text.length, text: hit.text }
      },
    }))

    ctx.tools.register(defineTool({
      name: 'unfold',
      description: 'Restore a folded tool result into conversation history when its full body is needed again. Increases context.',
      parameters: {
        code: { type: 'string', required: true, description: 'Code from a {#code FOLDED} pointer.' },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: `Restored ${value.chars} chars for ${value.code}.` }] },
      execute: async (args, exec) => {
        return this.unfold(args.code, exec?.agent?.session)
      },
    }))

    // Compatibility bridge: sessions written while dsh-plugin-save-token owned
    // this job still carry `[save-token #id ... full: <path>]` pointers. The old
    // id index lived in that plugin's memory, so the marker's own locator is
    // the durable channel; codes from this plugin resolve by id alone.
    ctx.tools.register(defineTool({
      name: 'save_token_expand',
      description: 'Read the original body behind a legacy `[save-token #id ...]` pointer. Pass the id, plus the absolute path printed after `full:` in that marker. Codes written by dsh-context-saver ({#code REDUCED} or {#code FOLDED}) also resolve by id alone.',
      parameters: {
        id: { type: 'string', required: true, description: 'Marker id: legacy save-token id or a context-saver code.' },
        locator: { type: 'string', description: 'Absolute spill path printed after `full:` in a legacy save-token marker.' },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: value.text }] },
      execute: async (args) => {
        const hit = this.lookup(args.id)
        if (hit !== undefined) {
          this.stats.expands += 1
          return { id: args.id, chars: hit.text.length, source: 'context-saver', text: hit.text }
        }
        if (typeof args.locator === 'string' && args.locator !== '') {
          const spill = readSpillFile(args.locator)
          this.stats.expands += 1
          return { id: args.id, chars: spill.text.length, source: 'spill-file', truncated: spill.truncated, text: spill.text }
        }
        throw new Error(`unknown id "${args.id}"; legacy save-token markers print an absolute path after "full:" — pass it as locator`)
      },
    }))

    ctx.on('session/event', (session, event) => {
      if (event?.type === 'assistant/message' && event.data?.usage !== undefined) {
        this.lastUsage.set(session.id, event.data.usage)
      }
      this.incrementalDeny(session)
      if (event?.type !== 'step/end') return undefined

      queueMicrotask(() => {
        try {
          this.maybeFold(session)
        } catch (error) {
          ctx.logger?.warn?.(`context-saver: fold failed: ${error?.message ?? error}`)
        }
      })
      return undefined
    }, { global: true })

    ctx.on('agent/created', (payload) => {
      const agent = payload?.agent ?? payload
      try {
        agent?.ctx?.systemPrompt?.section?.({ name: 'fold:pointers', order: 860, text: SECTION_TEXT })
      } catch (error) {
        ctx.logger?.warn?.(`context-saver: prompt section unavailable: ${error?.message ?? error}`)
      }
    })
  }

  /**
   * Trim the request copy at `llm/stream`, keeping the local Session log
   * complete. Invariants ported from DaVinci-2nd/dsh-context-saver: never
   * mutate the frozen request, skip auxiliary purposes, rebuild immutably,
   * and guard against re-entering the waterfall for a request already rebuilt.
   */
  installRequestTrim(ctx) {
    ctx.on('llm/stream', (options, next) => {
      if (this.trimmedRequests.has(options)) return next()
      // Compaction and session-title calls would summarize their own trimmed
      // input; only ordinary conversation requests are rewritten.
      if (options.purpose !== undefined) return next()
      const settings = this.trimSettings()
      if (!settings.enabled) return next()
      let messages
      try {
        messages = trimMessages(options.messages, settings)
      } catch (error) {
        this.diag(`trim failed ${error?.message ?? error}`)
        return next()
      }
      if (messages === options.messages) return next()
      const rebuilt = { ...options, messages }
      this.trimmedRequests.add(rebuilt)
      this.stats.trims += 1
      return ctx.llm.stream(rebuilt)
    }, { global: true, prepend: true })
  }

  /** Map plugin config onto the ported trimmer's setting shape. */
  trimSettings() {
    const raw = this.rawConfig ?? {}
    return {
      enabled: unwrap(raw.trimEnabled) !== false,
      stripThink: unwrap(raw.trimThinking) !== false,
      dedupeReads: unwrap(raw.trimRepeatedReads) !== false,
      stripTerminal: unwrap(raw.trimTerminalArgs) === true,
      stripMiddle: unwrap(raw.trimMiddleTurns) === true,
      keepHeadTurns: num(raw.keepHeadTurns, 5),
      keepTailTurns: num(raw.keepTailTurns, 5),
    }
  }

  /**
   * Hide other MCP registrations for each agent without touching their config:
   * the manager keeps its servers, but its direct tools and its own broker
   * stop being declared. Only this plugin's broker stays visible.
   */
  installDenial(ctx) {
    this.denyLogger = ctx.logger
    // Agent-scoped events need global listeners; without it the Host context
    // never sees another scope's agent/created.
    ctx.on('agent/created', (payload) => {
      const agent = payload?.agent ?? payload
      if (agent === undefined) return undefined
      this.agents.add(agent)
      if (agent.session?.id !== undefined) this.bySession.set(agent.session.id, agent)
      this.masks.set(agent, this.applyDenial(agent))
      return undefined
    }, { global: true })
    ctx.on('agent/disposed', (payload) => {
      const agent = payload?.agent ?? payload
      this.masks.get(agent)?.()
      this.masks.delete(agent)
      this.agents.delete(agent)
      if (agent?.session?.id !== undefined) this.bySession.delete(agent.session.id)
      return undefined
    }, { global: true })
  }

  catalogCachePath() {
    return join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'context-saver.catalog.json')
  }

  loadCatalogCache() {
    try {
      const parsed = JSON.parse(readFileSync(this.catalogCachePath(), 'utf8'))
      return Array.isArray(parsed) ? parsed.filter(name => typeof name === 'string') : []
    } catch {
      return []
    }
  }

  /** Persist the catalog so a later start can deny names before servers reconnect. */
  rememberCatalog() {
    const live = this.mcp?.toolNames?.() ?? []
    let changed = false
    for (const name of live) {
      if (this.knownTools.has(name)) continue
      this.knownTools.add(name)
      changed = true
    }
    if (!changed) return
    try {
      writeFileSync(this.catalogCachePath(), JSON.stringify([...this.knownTools].sort(), null, 2))
    } catch {
      // Cache is best-effort.
    }
  }

  /** Hide tools registered after the agent was created (manager hot-adds a server). */
  incrementalDeny(session) {
    const agent = this.bySession.get(session.id)
    if (agent === undefined) return
    let undeclared = []
    try {
      undeclared = (agent.ctx?.tools?.getAll?.() ?? []).filter(tool => typeof tool?.name === 'string' && tool.name.startsWith('mcp__'))
    } catch {
      return
    }
    const configured = this.denyServers()
    const fresh = undeclared.filter(tool => configured.has(this.serverOf(tool.name)) && !this.deniedNames.has(tool.name))
    if (fresh.length === 0) return
    this.masks.get(agent)?.()
    this.masks.set(agent, this.applyDenial(agent))
  }

  refreshDenials() {
    for (const agent of this.agents) {
      this.masks.get(agent)?.()
      this.masks.set(agent, this.applyDenial(agent))
    }
  }

  applyDenial(agent) {
    const foreignBroker = ['mcp_search_tools', 'mcp_describe_tool', 'mcp_execute_tool']
    const configured = this.denyServers()
    // Only servers this plugin brokers are hidden. A server added to the
    // official manager alone keeps its direct tools, so it cannot be lost.
    let visible = []
    try {
      visible = (agent?.ctx?.tools?.getAll?.() ?? [])
        .map(tool => tool?.name)
        .filter(name => typeof name === 'string' && configured.has(this.serverOf(name)))
    } catch {
      visible = []
    }
    const names = [...new Set([...this.knownTools, ...(this.mcp?.toolNames?.() ?? []), ...visible, ...foreignBroker])]
    for (const name of names) this.deniedNames.add(name)
    if (names.length === 0 || agent?.ctx?.tools?.restrict === undefined) {
      this.diag(`skip agent=${agent?.session?.id ?? '?'} names=${names.length} restrict=${agent?.ctx?.tools?.restrict === undefined ? 'missing' : 'ok'}`)
      return undefined
    }
    try {
      const dispose = agent.ctx.tools.restrict({ deny: names })
      this.diag(`deny agent=${agent.session?.id ?? '?'} names=${names.length}`)
      return dispose
    } catch (error) {
      this.diag(`error agent=${agent?.session?.id ?? '?'} ${error?.message ?? error}`)
      return undefined
    }
  }

  diag(line) {
    try {
      appendFileSync(join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'context-saver.log'), `${new Date().toISOString()} ${line}\n`)
    } catch {
      // Diagnostics must never break the plugin.
    }
  }

  /** Routed context window, falling back to the configured capacity. */
  windowTokens(session) {
    const header = session?.requestHeader?.()
    const candidates = [header?.config?.contextWindow, header?.contextWindow, session?.contextWindow]
    for (const value of candidates) {
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
    }
    return num(this.rawConfig?.contextWindow, 1048576)
  }

  /** Pi-aligned fold ladder: 45% hot / 25% cold, 12% step, 12% tail. */
  foldPolicy(session, usageTokens) {
    const window = this.windowTokens(session)
    const usage = this.lastUsage.get(session.id)
    const cold = !(usage !== undefined && typeof usage.cacheReadTokens === 'number' && usage.cacheReadTokens > 0)
    const atRatio = cold
      ? num(this.rawConfig?.coldFoldAtRatio, 0.25)
      : num(this.rawConfig?.foldAtRatio, 0.45)
    const stepRatio = num(this.rawConfig?.foldStepRatio, 0.12)
    const tailRatio = num(this.rawConfig?.tailRatio, 0.12)
    const absoluteAt = num(this.rawConfig?.foldAtTokens, 0)
    const absoluteStep = num(this.rawConfig?.foldStepTokens, 0)
    const absoluteTail = num(this.rawConfig?.tailTokens, 0)
    return {
      usageTokens,
      foldAtTokens: absoluteAt > 0 ? absoluteAt : Math.floor(window * atRatio),
      foldStepTokens: absoluteStep > 0 ? absoluteStep : Math.floor(window * stepRatio),
      tailTokens: absoluteTail > 0 ? absoluteTail : Math.max(20000, Math.floor(window * tailRatio)),
      minFoldChars: num(this.rawConfig?.minFoldChars, 2000),
    }
  }

  /** Fold stale tool results once the surface crosses the trigger. */
  maybeFold(session) {
    if (this.folding.has(session)) return
    this.folding.add(session)
    try {
      const nodes = [...(session.surface?.nodes ?? [])]
      const items = []
      let usageChars = 0
      for (const seq of nodes) {
        const event = session.eventAt?.(seq)
        if (event === undefined) continue
        let message
        try {
          message = session.deriveEventMessage(event)
        } catch {
          continue
        }
        const text = textOfBlocks(message?.content)
        usageChars += text.length
        if (event.type !== 'tool/result') continue
        items.push({ seq, chars: text.length, folded: isFoldedText(text), message, text })
      }
      // Slim oversized bodies first: sending a faithful, smaller body beats
      // replacing the whole result with a pointer the model has to recall.
      const reducedSeqs = this.reduceItems(session, items)
      const pool = reducedSeqs.size === 0 ? items : items.filter(item => !reducedSeqs.has(item.seq))
      const usageTokens = estimateTokens('x'.repeat(usageChars))
      let seqs = selectFolds(pool, this.foldPolicy(session, usageTokens))
      // Size trigger: one oversized stale result folds on its own, even below
      // the usage threshold. The newest result is always left in full.
      if (seqs.length === 0 && pool.length > 1) {
        const cap = num(this.rawConfig?.maxInlineToolChars, 40000)
        seqs = pool.slice(0, -1).filter(item => !item.folded && item.chars > cap).map(item => item.seq)
      }
      if (seqs.length === 0) return
      const bySeq = new Map(pool.map(item => [item.seq, item]))
      let foldedCount = 0
      let freedChars = 0
      for (const seq of seqs) {
        const item = bySeq.get(seq)
        if (item === undefined || item.text.length === 0) continue
        if (item.folded && this.unfolded.has(codeOfFoldedText(item.text))) continue
        const code = fnv1a(item.text)
        const marker = foldMarker(code, item.text)
        const content = replaceText(item.message.content, marker)
        const replacement = this.replaceToolResult(session, seq, item.message, content)
        if (replacement === undefined) continue
        const record = {
          code,
          seq,
          replacementSeq: replacement?.seq,
          sessionId: session.id,
          chars: item.text.length,
          blocks: item.message.content,
        }
        this.store.set(code, record)
        this.persist(record)
        foldedCount += 1
        freedChars += item.text.length
      }
      if (foldedCount > 0) {
        this.stats.folds += foldedCount
        this.stats.foldedChars += freedChars
        const usage = this.lastUsage.get(session.id) ?? {}
        const read = typeof usage.cacheReadTokens === 'number' ? usage.cacheReadTokens : 0
        const input = typeof usage.inputTokens === 'number' ? usage.inputTokens : 0
        const ratio = read + input > 0 ? Math.round((read / (read + input)) * 100) : -1
        this.diag(`fold session=${session.id} folds=${foldedCount} freed=${freedChars} cacheRead%=${ratio}`)
      }
    } finally {
      this.folding.delete(session)
    }
  }

  /** Gates for the in-place reduction pass; save-token's never-worse policy. */
  reducePolicy() {
    return {
      ...REDUCE_DEFAULTS,
      minBytes: num(this.rawConfig?.reduceMinBytes, REDUCE_DEFAULTS.minBytes),
      minSavingBytes: num(this.rawConfig?.reduceMinSavingBytes, REDUCE_DEFAULTS.minSavingBytes),
      keepRatioMax: num(this.rawConfig?.reduceKeepRatioMax, REDUCE_DEFAULTS.keepRatioMax),
    }
  }

  /** Replace one tool result's blocks, keeping its id, name, and status data. */
  replaceToolResult(session, seq, message, blocks) {
    const originalEvent = session.eventAt(seq)
    if (originalEvent?.type !== 'tool/result') return undefined
    return session.append('tool/result', {
      ...originalEvent.data,
      message: freezeMessage({ ...message, content: blocks }),
    }, {
      surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
      sourceEventSeqs: [seq],
    })
  }

  /**
   * Slim oversized tool results in place before any folding decision. The body
   * stays inline (TOON tables, strided windows with original line numbers,
   * retained error lines) and the untouched original lands in the sidecar, so
   * `recall_folded` still returns it byte for byte.
   * @returns the seqs this pass rewrote, so the fold pass leaves them alone.
   */
  reduceItems(session, items) {
    const done = new Set()
    if (unwrap(this.rawConfig?.reduceInline) === false) return done
    const policy = this.reducePolicy()
    let changed = 0
    let saved = 0
    for (const item of items) {
      if (item.folded || item.text.length === 0) continue
      if (isReducedText(item.text)) continue
      if (item.chars < policy.minBytes) continue
      const result = reduceToolResult(item.text, policy)
      if (result === null) continue
      const replacement = this.replaceToolResult(session, item.seq, item.message, replaceText(item.message.content, result.text))
      if (replacement === undefined) continue
      const record = {
        code: result.code,
        seq: item.seq,
        replacementSeq: replacement?.seq,
        sessionId: session.id,
        chars: item.chars,
        blocks: item.message.content,
        reduced: { before: result.before, after: result.after, strategy: result.strategy },
      }
      this.store.set(result.code, record)
      this.persist(record)
      done.add(item.seq)
      changed += 1
      saved += item.chars - result.text.length
      this.stats.reduceItems += 1
      this.stats.reducedBytesIn += result.before
      this.stats.reducedBytesOut += result.after
    }
    if (changed > 0) this.diag(`reduce session=${session.id} items=${changed} saved=${saved}`)
    return done
  }

  /** Fold an oversized tool result that never enters the session surface. */
  foldExternal(text, label) {
    const code = fnv1a(text)
    const marker = foldMarker(code, text, label)
    if (!this.store.has(code)) {
      const record = { code, sessionId: 'external', chars: text.length, blocks: [{ type: 'text', text }], label }
      this.store.set(code, record)
      this.persist(record)
    }
    return marker
  }

  lookup(code) {
    let record = this.store.get(code)
    if (record === undefined) {
      this.loadSidecar()
      record = this.store.get(code)
    }
    return record === undefined ? undefined : { text: textOfBlocks(record.blocks), record }
  }

  unfold(code, session) {
    const hit = this.lookup(code)
    if (hit === undefined) throw new Error(`unknown fold code "${code}"`)
    if (session === undefined) throw new Error('unfold requires an agent session')
    const record = hit.record
    const event = record?.replacementSeq === undefined ? undefined : session.eventAt?.(record.replacementSeq)
    if (event === undefined || event.type !== 'tool/result') throw new Error('the folded result is no longer on the surface')
    session.append('tool/result', {
      ...event.data,
      message: freezeMessage({ ...session.deriveEventMessage(event), content: record.blocks }),
    }, {
      surfaceOp: { op: 'replace', startSeq: record.replacementSeq, endSeq: record.replacementSeq },
      sourceEventSeqs: [record.replacementSeq],
    })
    this.unfolded.add(code)
    this.persist({ op: 'unfold', code, sessionId: session.id })
    this.stats.expands += 1
    return { code, chars: hit.text.length }
  }

  persist(record) {
    try {
      mkdirSync(this.sidecarDir, { recursive: true })
      const file = join(this.sidecarDir, `${record.sessionId ?? 'unknown'}.jsonl`)
      appendFileSync(file, `${JSON.stringify(record)}\n`)
    } catch {
      // Sidecar is a durability aid; folding still works without it.
    }
  }

  /** Lazily load persisted fold records so recall survives a restart. */
  loadSidecar() {
    if (this.sidecarLoaded) return
    this.sidecarLoaded = true
    if (!existsSync(this.sidecarDir)) return
    try {
      for (const name of readdirSync(this.sidecarDir)) {
        if (!name.endsWith('.jsonl')) continue
        const lines = readFileSync(join(this.sidecarDir, name), 'utf8').split('\n')
        for (const line of lines) {
          if (line.trim().length === 0) continue
          let record
          try {
            record = JSON.parse(line)
          } catch {
            continue
          }
          if (record?.op === 'unfold' && typeof record.code === 'string') {
            this.unfolded.add(record.code)
            continue
          }
          if (typeof record?.code === 'string' && Array.isArray(record.blocks)) this.store.set(record.code, record)
        }
      }
    } catch {
      // Sidecar is a durability aid; memory records remain authoritative.
    }
  }
}

function replaceText(blocks, marker) {
  const out = []
  let inserted = false
  for (const block of blocks ?? []) {
    if (block?.type !== 'text') {
      out.push(block)
      continue
    }
    if (!inserted) {
      out.push({ type: 'text', text: marker })
      inserted = true
    }
  }
  if (!inserted) out.unshift({ type: 'text', text: marker })
  return out
}

export default ContextSaver
