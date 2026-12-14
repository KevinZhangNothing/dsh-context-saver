/** Pure catalog helpers: tool naming, search ranking, prompt-section rendering. */

export function encodeToolName(server, tool) {
  return `mcp__${server}__${tool}`
}

export function decodeToolName(name) {
  if (typeof name !== 'string' || !name.startsWith('mcp__')) return null
  const rest = name.slice(5)
  const cut = rest.indexOf('__')
  if (cut <= 0) return null
  return { server: rest.slice(0, cut), tool: rest.slice(cut + 2) }
}

function tokenize(query) {
  return query.toLowerCase().split(/[^a-z0-9\u4e00-\u9fff]+/).filter(Boolean)
}

/**
 * Rank catalog entries against a free-text query. Empty query returns the
 * catalog in server order. Scoring is deterministic and makes no model call.
 */
export function searchCatalog(entries, query, limit) {
  const cap = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 50) : 8
  if (!query || !query.trim()) {
    return entries.slice(0, cap).map(entry => ({ ...entry, score: 0 }))
  }
  const tokens = tokenize(query)
  const scored = []
  for (const entry of entries) {
    const name = entry.tool.toLowerCase()
    const full = entry.name.toLowerCase()
    const desc = (entry.description ?? '').toLowerCase()
    let score = 0
    for (const token of tokens) {
      if (name === token) score += 100
      else if (name.includes(token)) score += 40
      else if (full.includes(token)) score += 20
      if (desc.includes(token)) score += 8
    }
    if (score > 0) scored.push({ ...entry, score })
  }
  scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
  return scored.slice(0, cap)
}

/**
 * Render the `mcp_servers` prompt section: one line per server, descriptions
 * clipped, total bounded by maxChars (Pi caps its section the same way).
 */
export function renderServersSection(servers, maxChars = 4096) {
  const lines = []
  let used = 0
  const head = [
    '## MCP servers (on-demand)',
    '',
    'Their tools are not declared. Inside one `run_code` program, call `mcp_find_tools` and then `mcp_call_tool` with the exact name — keep find+call in the same program instead of separate turns.',
    'Use `mcp_show_tool` only when the argument schema is unclear.',
    '',
  ].join('\n')
  used = head.length
  let omitted = 0
  for (const server of servers) {
    const status = server.status === 'ready' ? `${server.tools.length} tools` : server.status
    const summary = (server.description ?? '').trim().replace(/\s+/g, ' ')
    const line = `- ${server.name} (${status})${summary ? `: ${summary}` : ''}`
    if (used + line.length + 1 > maxChars) { omitted += 1; continue }
    lines.push(line)
    used += line.length + 1
  }
  if (omitted > 0) lines.push(`- …and ${omitted} more server(s)`);
  return lines.length === 0 ? undefined : `${head}${lines.join('\n')}`
}
