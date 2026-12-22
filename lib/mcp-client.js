/** Minimal MCP stdio client: initialize, tools/list, tools/call. */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const PROTOCOL_VERSION = '2024-11-05'
const STDERR_TAIL_CHARS = 4096

export class McpError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'McpError'
    this.code = code
  }
}

export class StdioMcpServer {
  constructor(options) {
    this.options = options
    this.nextId = 1
    this.pending = new Map()
    this.child = null
    this.lines = null
    this.stopping = false
    this.stderrTail = ''
    this.serverInfo = undefined
  }

  async start() {
    const { name, command, args = [], env = {}, cwd, startupTimeoutMs = 30000 } = this.options
    this.child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child.once('error', (error) => this.#failAll(new McpError(`MCP server "${name}" failed to start: ${error.message}`, 'SPAWN') )) 
    this.child.once('exit', (code, signal) => this.#failAll(new McpError(`MCP server "${name}" exited (${code ?? signal})${this.stderrTail ? `; stderr: ${this.stderrTail.slice(-400)}` : ''}`, 'EXITED')))
    this.child.stderr.on('data', (chunk) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-STDERR_TAIL_CHARS)
    })
    this.lines = createInterface({ input: this.child.stdout })
    this.lines.on('line', (line) => this.#onLine(line))
    const init = await this.#request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'dsh-mcp-exposure', version: '0.1.0' },
    }, startupTimeoutMs)
    this.#notify('notifications/initialized')
    this.serverInfo = init?.serverInfo
    return this
  }

  async listTools(timeoutMs = 30000) {
    const tools = []
    let cursor
    do {
      const page = await this.#request('tools/list', cursor ? { cursor } : {}, timeoutMs)
      for (const tool of page?.tools ?? []) tools.push(tool)
      cursor = page?.nextCursor
    } while (cursor)
    return tools
  }

  async callTool(tool, args, timeoutMs = 120000) {
    return this.#request('tools/call', { name: tool, arguments: args ?? {} }, timeoutMs)
  }

  async close() {
    this.stopping = true
    this.#failAll(new McpError('MCP server closed', 'CLOSED'))
    if (this.lines) this.lines.close()
    const child = this.child
    if (!child || child.exitCode !== null) return
    await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve() }, 2000)
      child.once('exit', () => { clearTimeout(timer); resolve() })
      child.kill('SIGTERM')
    })
  }

  #notify(method, params) {
    if (!this.child || this.child.killed) return
    const payload = params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`)
  }

  #request(method, params, timeoutMs) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new McpError(`${method} timed out after ${timeoutMs}ms`, 'TIMEOUT'))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value) },
        reject: (error) => { clearTimeout(timer); reject(error) },
      })
      try {
        this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      } catch (error) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(error)
      }
    })
  }

  #onLine(line) {
    const text = line.trim()
    if (!text) return
    let message
    try { message = JSON.parse(text) } catch { return }
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      const waiter = this.pending.get(message.id)
      if (!waiter) return
      this.pending.delete(message.id)
      if (message.error) waiter.reject(new McpError(message.error.message ?? String(message.error.code), 'RPC'))
      else waiter.resolve(message.result)
      return
    }
    if (message.method && message.id !== undefined) this.#answer(message)
    // Server-initiated notifications carry no id. A tools/list_changed
    // notification tells the broker to relist that server; a throwing consumer
    // callback must never break the read loop.
    if (message.method === 'notifications/tools/list_changed') {
      try { this.options.onToolsListChanged?.() } catch {}
    }
  }

  #answer(message) {
    let result = null
    if (message.method === 'ping') result = {}
    else if (message.method === 'roots/list') result = { roots: [] }
    if (result === null) {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'not supported' } })}\n`)
      return
    }
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`)
  }

  #failAll(error) {
    for (const waiter of this.pending.values()) waiter.reject(error)
    this.pending.clear()
  }
}
