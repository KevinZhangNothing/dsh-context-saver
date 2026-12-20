// dsh-context-saver — client half.
//
// Registers a Settings page that edits ~/.dsh/context-saver.json through the
// host half's webServer JSON route (GET/POST /dsh-context-saver/config).
// The host writes the file, its watcher reloads immediately, so a save is live
// without restarting anything.
//
// Client entries are classic scripts registering via the module loader.
window.__ModuleLoader__.load({
  id: 'dsh-context-saver',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement

    const FIELDS = [
      { key: 'auto', label: '自动压缩', kind: 'boolean', hint: '关闭后只保留折叠与按需暴露' },
      { key: 'thresholdRatio', label: '压缩触发比例', step: 0.01, hint: '窗口占用达到该比例时压缩' },
      { key: 'headroomTokens', label: '窗口余量（token）', step: 1024 },
      { key: 'retainRatio', label: '压缩后保留比例', step: 0.01, hint: 'retainTokens 为 0 时才生效' },
      { key: 'retainTokens', label: '压缩后保留（token）', step: 1024, hint: '大于 0 时优先于保留比例' },
      { key: 'maxInlineToolChars', label: '单条结果折叠阈值（字符）', step: 1000 },
      { key: 'foldAtRatio', label: '折叠触发比例', step: 0.01, hint: '有 cacheRead 时使用' },
      { key: 'coldFoldAtRatio', label: '无缓存折叠比例', step: 0.01 },
      { key: 'foldStepRatio', label: '单次折叠释放比例', step: 0.01 },
      { key: 'tailRatio', label: '尾部保护比例', step: 0.01, hint: '最新结果永不折叠' },
      { key: 'minFoldChars', label: '最小折叠长度（字符）', step: 100 },
      { key: 'seedIndexMaxChars', label: 'seed index 上限（字符）', step: 1000 },
      { key: 'reduceInline', label: '内联瘦身', kind: 'boolean', hint: '超大 tool 结果先保留结构压缩，仍超标才折叠' },
      { key: 'reduceMinBytes', label: '瘦身最小字节', step: 512 },
      { key: 'reduceMinSavingBytes', label: '瘦身最小节省（字节）', step: 256 },
      { key: 'reduceKeepRatioMax', label: '瘦身保留上限比例', step: 0.02, hint: '压缩后不得大于原文的该比例' },
      { key: 'trimEnabled', label: '请求裁剪总开关', kind: 'boolean', hint: '只改发送副本，会话日志、轨迹、导出始终完整' },
      { key: 'trimThinking', label: '剔除中间回合思考', kind: 'boolean', hint: '首尾回合的思考原文保留' },
      { key: 'trimRepeatedReads', label: '剔除重复读取', kind: 'boolean', hint: '内容完全相同的文件/网页只保留第一次' },
      { key: 'trimTerminalArgs', label: '剔除终端入参', kind: 'boolean', hint: '只留终端输出，删掉命令参数' },
      { key: 'trimMiddleTurns', label: '剔除上下文中部', kind: 'boolean', hint: '可能丢掉长上下文中部的重要内容' },
      { key: 'keepHeadTurns', label: '保留开头回合数', step: 1, hint: '仅在中部剔除开启时生效，最小 1' },
      { key: 'keepTailTurns', label: '保留结尾回合数', step: 1, hint: '仅在中部剔除开启时生效，最小 1' },
      { key: 'callTimeoutMs', label: 'MCP 调用超时（毫秒）', step: 1000 },
      { key: 'maxServersSectionChars', label: '服务器段落上限（字符）', step: 256 },
    ]

    function statsLine(stats) {
      const s = stats ?? {}
      const kb = value => `${Math.round((value ?? 0) / 1024)}KB`
      const before = s.reducedBytesIn ?? 0
      const after = s.reducedBytesOut ?? 0
      const pct = before > 0 ? Math.round((1 - after / before) * 100) : 0
      return `本次进程：请求裁剪 ${s.trims ?? 0} 次 · 内联瘦身 ${s.reduceItems ?? 0} 条（${kb(before)} → ${kb(after)}${pct > 0 ? `，省 ${pct}%` : ''}）· 折叠 ${s.folds ?? 0} 条 · seed index ${s.seedIndexes ?? 0} 次 · 展开 ${s.expands ?? 0} 次`
    }

    const card = {
      background: 'var(--dsw-alias-bg-layer-1)',
      border: '1px solid var(--dsw-alias-border-l4)',
      borderRadius: 10,
      padding: 16,
    }
    const labelStyle = { color: 'var(--dsw-alias-label-secondary)', fontSize: 12, fontWeight: 500 }
    const hintStyle = { color: 'var(--dsw-alias-label-tertiary)', fontSize: 12, lineHeight: '18px' }

    async function request(method, payload) {
      const init = { method, headers: {} }
      if (payload !== undefined) {
        init.headers['Content-Type'] = 'application/json'
        init.body = JSON.stringify(payload)
      }
      const response = await fetch('/dsh-context-saver/config', init)
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error((data && data.error) || `HTTP ${response.status}`)
      return data
    }

    function Row({ field, value, onChange }) {
      return h('label', {
        style: { display: 'grid', gridTemplateColumns: '1fr 160px', gap: 12, alignItems: 'center', padding: '8px 0' },
      }, [
        h('span', { key: 'label', style: { display: 'flex', flexDirection: 'column', gap: 2 } }, [
          h('span', { key: 'name', style: labelStyle }, field.label),
          field.hint ? h('span', { key: 'hint', style: hintStyle }, field.hint) : null,
        ]),
        field.kind === 'boolean'
          ? h('input', { key: 'input', type: 'checkbox', checked: Boolean(value), onChange: event => onChange(event.target.checked) })
          : h('input', {
              key: 'input',
              type: 'number',
              step: field.step ?? 1,
              value: Number.isFinite(value) ? value : 0,
              onChange: event => onChange(Number(event.target.value)),
              style: { width: '100%', padding: '6px 8px' },
            }),
      ])
    }

    function ContextSaverPage() {
      const [snapshot, setSnapshot] = React.useState({ path: '', servers: [], stats: {} })
      const [draft, setDraft] = React.useState({})
      const [state, setState] = React.useState({ loading: true, busy: false, error: '', saved: '' })

      const load = React.useCallback(async () => {
        setState(previous => ({ ...previous, loading: true, error: '' }))
        try {
          const data = await request('GET')
          setSnapshot({ path: data.path, servers: data.servers ?? [], stats: data.stats ?? {} })
          setDraft(data.values ?? {})
          setState({ loading: false, busy: false, error: '', saved: '' })
        } catch (error) {
          setState({ loading: false, busy: false, error: String(error.message || error), saved: '' })
        }
      }, [])

      React.useEffect(() => { void load() }, [load])

      const save = async () => {
        setState(previous => ({ ...previous, busy: true, error: '', saved: '' }))
        try {
          const data = await request('POST', { patch: draft })
          setSnapshot({ path: data.path, servers: data.servers ?? [], stats: data.stats ?? {} })
          setDraft(data.values ?? {})
          setState({ loading: false, busy: false, error: '', saved: '已保存，约 1 秒内生效' })
        } catch (error) {
          setState({ loading: false, busy: false, error: String(error.message || error), saved: '' })
        }
      }

      const title = h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'baseline', justifyContent: 'space-between' } }, [
        h('div', { key: 'title', style: { fontSize: 16, fontWeight: 600 } }, '上下文预算'),
        h('div', { key: 'path', style: hintStyle }, snapshot.path),
      ])

      if (state.loading) return h('div', { style: { padding: 16 } }, '正在读取设置…')

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12, maxWidth: 760 } }, [
        title,
        h('div', { key: 'servers', style: hintStyle },
          snapshot.servers.length === 0 ? '未接管 MCP 服务器' : `已接管：${snapshot.servers.join('、')}`),
        h('div', { key: 'stats', style: hintStyle }, statsLine(snapshot.stats)),
        h('div', { key: 'fields', style: card }, FIELDS.map(field =>
          h(Row, {
            key: field.key,
            field,
            value: draft[field.key],
            onChange: value => setDraft(previous => ({ ...previous, [field.key]: value })),
          }))),
        h('div', { key: 'actions', style: { display: 'flex', alignItems: 'center', gap: 12 } }, [
          h('button', { key: 'save', onClick: save, disabled: state.busy }, state.busy ? '保存中…' : '保存'),
          h('button', { key: 'reload', onClick: load, disabled: state.busy }, '重新读取'),
          state.error ? h('span', { key: 'error', style: { color: 'var(--dsw-alias-state-error-primary)', fontSize: 12 } }, state.error) : null,
          state.saved ? h('span', { key: 'saved', style: hintStyle }, state.saved) : null,
        ]),
        h('div', { key: 'note', style: hintStyle }, '服务器列表由 mcp-manager 自动镜像，不在此页编辑；改完保存即可热更新。'),
      ])
    }

    const name = 'dsh-context-saver'

    function apply(ctx) {
      const slots = ctx.get('slots')
      if (slots === undefined) return
      slots.inject('settings.section', () => slots.register({
        name: 'settings.section',
        id: 'context-saver',
        order: 60,
        label: () => '上下文预算',
      }, ContextSaverPage))
    }

    exports.name = name
    exports.apply = apply
    exports.inject = ['slots']
    return module.exports
  },
})
