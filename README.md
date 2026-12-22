# dsh-context-saver

[![test](https://github.com/KevinZhangNothing/dsh-context-saver/actions/workflows/test.yml/badge.svg)](https://github.com/KevinZhangNothing/dsh-context-saver/actions/workflows/test.yml)

一个 DSH 插件管住上下文预算：MCP 工具按需暴露、tool output 可逆折叠、压缩输出确定性 seed index。实测把大型会话的系统提示从 275,891 字符压到 87,364 字符（约 79.7k → 25k token），新会话直连 `mcp__*` 声明为 0。

五件事一起做：

1. **MCP 按需暴露**：MCP 工具不再直连注册，收进 `mcp_search_tools` / `mcp_describe_tool` / `mcp_execute_tool`，完整 schema 不进工具声明，只在提示词里留一段服务清单（≤4096 字符）。
2. **连续折叠**：过期的 tool output 换成 `{#code FOLDED}` 指针，`recall_folded` 读原文，`unfold` 换回上下文。

> 三个 broker 工具叫 `mcp_find_tools` / `mcp_show_tool` / `mcp_call_tool`，与官方 mcp-manager 自带的 `mcp_search_tools` / `mcp_describe_tool` / `mcp_execute_tool` 不冲突。
3. **确定性压缩**：复用 `dsh-compaction-basic` 的选段与 durable 替换，只覆盖它的唯一扩展点 `summarize()`，输出 verbatim seed index，不调用模型。
4. **内联瘦身**：超大 tool output 先做保留结构的压缩（TOON 表、带原始行号的步进窗口、错误行保留），仍超标才折叠成指针。原文进 sidecar，`recall_folded` 逐字节取回。压缩走 never-worse 双门（字节 + token），过不了门就原样发。
5. **发送端裁剪**：在 `llm/stream` 上裁**请求副本**——中间回合的思考文本、内容完全相同的重复读取、终端入参、上下文中部回合。本地会话日志、聊天记录、轨迹视图、导出**始终是全量**；关掉开关后发送内容与原始逐字节一致。

> 第 4、5 项分别移植自 [dsh-plugin-save-token](https://github.com/playwithai/dsh-plugin-save-token) 与 [DaVinci-2nd/dsh-context-saver](https://github.com/DaVinci-2nd/dsh-context-saver)，两者均为 MIT；完整声明见 [ATTRIBUTION.md](ATTRIBUTION.md)。

外加一个 `ptc-fold` 预设：PTC 的副本，压缩组只留 `tool-result-pruner` 和 `/compact`，压缩交给本插件。一个 bundle 安装，一次生效。

## 结构

| 文件 | 作用 |
|---|---|
| `lib/index.js` | `ContextSaver extends BasicCompactionEngine`：折叠钩子、`recall_folded`/`unfold`、seed-index `summarize()`，并调用 MCP 安装器 |
| `lib/mcp.js` | MCP 服务器连接与三个 broker 工具 |
| `lib/mcp-client.js` | MCP stdio JSON-RPC 客户端 |
| `lib/catalog.js` | 工具名编解码、检索排序、服务段落渲染 |
| `lib/fold.js` | 折叠策略、`{#code FOLDED}` 摘要、seed index 渲染 |
| `lib/reduce.js` | 内联瘦身：结构感知压缩与 never-worse 双门（移植自 save-token） |
| `lib/trim.js` | 发送端裁剪：思考 / 重复读取 / 终端入参 / 中部回合（移植自 DaVinci 版） |
| `cordis.patch.yml` | Host 行 + `ptc-fold` 预设 |

## 设置项：设置页有入口，也可以直接改 JSON

插件带一个客户端页面，在 **设置 → 上下文预算** 里可改下面的数值/开关；保存时写入 `~/.dsh/context-saver.json`（通过 Host 的 `webServer` JSON 路由），插件监听到文件变化后约 1 秒内生效，不需要重挂。也可以直接编辑这个 JSON 文件。

| 字段 | 默认 | 含义 |
|---|---|---|
| `thresholdRatio` | 0.45 | 压缩触发比例（Pi 标准值） |
| `retainRatio` | 0.16 | 压缩后保留比例（`retainTokens` 为 0 时才生效） |
| `retainTokens` | 12000 | 压缩后保留的绝对 token 数，优先于比例 |
| `maxInlineToolChars` | 40000 | 单条 MCP 结果超过此长度直接折叠成指针 |
| `headroomTokens` | 65536 | 窗口余量 |
| `foldAtRatio` | 0.45 | 折叠触发比例（有 cacheRead 时） |
| `coldFoldAtRatio` | 0.25 | 无 cacheRead 时的折叠比例 |
| `foldStepRatio` | 0.12 | 单次折叠至少释放的窗口比例 |
| `tailRatio` | 0.12 | 受保护尾部比例，最新结果永不折叠 |
| `contextWindow` | 1048576 | 读不到会话窗口时的回退值 |
| `foldAtTokens` / `foldStepTokens` / `tailTokens` | 0 | 设为 >0 则改用绝对值，覆盖上面三个比例 |
| `minFoldChars` | 2000 | 低于此长度不折叠 |
| `seedIndexMaxChars` | 24000 | seed index 上限 |
| `reduceInline` | `true` | 内联瘦身总开关 |
| `reduceMinBytes` | 8192 | 低于此字节数的结果不瘦身 |
| `reduceMinSavingBytes` | 1024 | 至少省这么多字节才采用候选 |
| `reduceKeepRatioMax` | 0.72 | 压缩后不得大于原文的该比例 |
| `trimEnabled` | `true` | 请求裁剪总开关 |
| `trimThinking` | `true` | 剔除中间回合的思考文本（首尾回合保留） |
| `trimRepeatedReads` | `true` | 折叠内容完全相同的重复读取（<200 字符不替换） |
| `trimTerminalArgs` | `false` | 清空终端类工具调用的入参 |
| `trimMiddleTurns` | `false` | 剔除上下文中部回合（有丢信息风险） |
| `keepHeadTurns` / `keepTailTurns` | 5 / 5 | 中部剔除时保留的首尾回合数，最小 1 |
| `callTimeoutMs` | 120000 | MCP 调用超时 |
| `servers` | `[]`（不写则镜像 manager） | 差集：manager 里没有的服务器，或对同名服务器的字段覆盖 |

## 折叠与压缩怎么走

折叠是离散事件：每个 `step/end` 检查一次，用量 ≥ `foldAtTokens` 且本次可释放 ≥ `foldStepTokens` 才动手；最新一条 tool result 永不折叠。替换沿用 pruner 协议（`compaction/prune` 影子计价 + `surfaceOp replace` + `sourceEventSeqs`），原文进 `~/.dsh/context-saver/<session>.jsonl`。

压缩时 `summarize()` 抽取请求、结论、tool_call 动作、错误行，渲染成 seed index；base 引擎负责选段、framing、重试与 durable 写入。

顺序是 **先瘦身后折叠**：`maybeFold()` 的同一次检查里，超大的 tool result 先做内联瘦身（保留结构，body 仍在上下文里），瘦完仍超标（或整体用量越过触发线）才折叠成指针。瘦身过的结果打 `{#code REDUCED}` 标记，后续检查直接跳过，不会反复改写同一段、也就不会反复打掉缓存前缀。

发送端裁剪在 `llm/stream` 瀑布上跑，`{ global: true, prepend: true }`：用 `ctx.llm.stream()` 重新派发重建后的请求，并用 `WeakSet` 挡住二次进入。`purpose !== undefined` 的请求（压缩、会话标题）直接放行，不改它们自己的输入。

## 配置：零配置，自动跟随官方 Connectors

插件把官方 Connectors 的 MCP 服务器（profile patch 里 `@deepseek-ai/dsh-mcp-manager/server` 的行）镜像成自己的清单：从 `ctx.configEditor.configuration()` 取每行的 config，并监听 profile patch（`configEditor.documentPath`，1s 轮询 + 500ms 去抖）。用户在 **插件 → Connectors** 里增删改 MCP，插件自动跟随，**不需要写任何配置文件、也不需要重挂**；变更后 diff：新增/参数变化重连，删除断开并清理目录与 deny 名单。只镜像 `transport: stdio` 的行。

`~/.dsh/context-saver.json` 是可选的差集覆盖，只写 Connectors 之外的服务器（例如 `cua-driver`）或个别字段覆盖（`command`/`args`/`env`/`cwd`）；`disabled: true` 可让某台不被接管。不写这个文件时插件完全靠 mirror 工作，阈值走 bundle 默认值。

与其他 MCP 注册共存：插件在 `agent/created`（`{ global: true }`，否则 Host 收不到 agent 作用域事件）时对该 agent 执行 `tools.restrict({ deny })`，只隐藏**本插件接管的服务器**的直连 `mcp__*` 工具；Connectors 里新增但没被接管（非 stdio）的服务器保留直连，不会被误伤。

工具名来自插件自己的目录，并缓存到 `~/.dsh/context-saver.catalog.json`：冷启动时先用缓存里的名单拦截，服务连上后再补一次，避免「新会话早于目录就绪」。缓存按当前接管列表裁剪，删除的服务器不会留下幽灵 deny。**已存在的会话不受影响**，需要新会话才生效。

MCP 工具目录在运行中自动跟随服务端变化，对所有被接管的 stdio 服务器通用，不针对具体 provider：

- 收到 MCP 标准通知 `notifications/tools/list_changed` 后，对该服务器重新执行 `tools/list`（翻完所有页），**整体替换**它在 broker 目录里的工具（新增、移除、描述与 schema 变化都会反映到 `mcp_find_tools` / `mcp_show_tool` / `mcp_call_tool`，`mcp_servers` 段落的工具数也会更新）。不需要重连 MCP 进程，也不需要新会话。
- 每个服务器单飞刷新：刷新期间的多次通知合并为一次补刷；刷新失败保留旧目录、不把服务器标为失败，后续通知可恢复；重连/断连后旧连接迟到的结果与通知会被丢弃。
- 对不发通知的服务器：`mcp_find_tools({ server })` 查询无命中，或 `mcp_show_tool` / `mcp_call_tool` 用了当前目录里没有的工具名时，会对该服务器自动刷新一次再重试（每台服务器约 3 秒冷却）。
- `mcp_find_tools` 新增可选参数 `refresh: true`：先强制刷新该服务器（不传 `server` 时刷新所有就绪服务器）再搜索，绕过冷却。

## 安装

```bash
git clone https://github.com/KevinZhangNothing/dsh-context-saver.git
```

```text
plugin_manager action=install_bundle target=./dsh-context-saver
```

**环境要求**：Node.js >= 22.19；`engines.dsh: ^0.3.0-rc.4`（0.3.0-rc.4 验证过；`BasicCompactionEngine`、`tools.restrict` 是内部接口，跨大版本可能失效）。

安装即用：插件自动镜像 Connectors 里已配置的 stdio 服务器（官方 `@deepseek-ai/dsh-mcp-manager/server` 行），不需要再写清单，被接管服务器的直连工具会在新会话隐藏。只有当某台服务器不在 Connectors 里、或需要覆盖启动命令时，才在 `~/.dsh/context-saver.json` 里补一条差集。新会话选 **PTC + Fold** 可用确定性压缩，选 **PTC** 也能享受折叠与按需暴露。

## 验证记录

- `node --test`：10/10（折叠 5 + MCP 目录 5）
- 假 ctx + 真实 `mcp-server-mobile` 干跑：注册 5 个工具、生成 `mcp_servers` 段落、`mcp_search_tools` 命中 3 条、`mcp_execute_tool` 返回真实设备列表
- 同一干跑里折叠 2 条 8000 字符结果（最新一条保护），`recall_folded` 原文一致，`unfold` 后 surface 恢复
- `cordis.patch.yml` YAML 校验：两行（`context-saver`、`preset-ptc-fold`），预设 24 个插件
- 干跑确认保留量走绝对值：`plainPolicy` 只发 `retainTokens`、不发 `retainRatio`；`foldExternal` 对 5 万字符结果生成指针且 `recall_folded` 原文一致
- 真实 Host 复测：`include:context-saver` → `fiberPhase: active`；新会话系统提示 87,364 字符、直连 `mcp__*` 为 0、5 台服务器 178 个工具全部经 broker 暴露
- 自动跟随：`mount servers=5 mirror=4 overlay=5`（4 台来自 manager 镜像，1 台来自差集）；改 `context-saver.json` 后目录 170→164→170、改 `mcp-manager.json` 同样触发 reload，全程不重挂
- 0.2.0 内联瘦身：真实 Host 上一条 49,973 字符的工具结果被改写成 `{#d5f23023 REDUCED} 49,973 -> 12,519 bytes (lines)`，sidecar 记录 `blocks` 完整，`recall_folded` 原文一致
- 0.2.0 请求裁剪：移植测试 14/14 通过（含"确定性 —— 同样输入两次裁剪结果一致，缓存前缀稳定"）
- 0.2.0 全量：`node --test` 27/27（折叠 5 + MCP 目录 5 + 瘦身 3 + 裁剪 14）
- 动态目录：`node --test` 42/42（新增 `test/mcp-refresh.test.mjs` 10 项：`tools/list_changed` 增删改 schema、连发合并、失败保留旧目录并恢复、静默变更由 find/show/call 兜底、冷却与 `refresh: true`、多服务器隔离、建连期间通知不丢、重连后旧连接失效）
- 动态目录 + 真实 firebase MCP：隔离 configstore 的端到端脚本中，同一连接调用 `firebase_update_environment` 改项目目录后收到通知，目录 66→75（新增 9 个 `crashlytics_*`），改回后 75→66；全程同一条 record/client，无重连，`mcp_call_tool` 与 `mcp_show_tool` 直接用新工具

## 限制与风险

- 只镜像 stdio（`command`）服务器；manager 里用 `url` 的远程 MCP 不接管，保持直连。
- 折叠阈值是字符估算，不是 `tokenMeter`（差 10% 量级）。
- `ptc-fold` 复制自本机 0.3.0-rc.1 的 `ptc`，升级 DSH 后需重新生成。
- MCP 仅支持 stdio；`direct` 曝光未实现，会按 `deferred` 处理。
- 在 **PTC + Fold** 里，自动压缩走确定性 seed index，但手动 `/compact` 仍由官方 `dsh-compaction-basic`（`auto: false`）执行，会调用模型生成摘要；这一行存在的目的是提供 `command-compact` 注入的 `compaction` 服务。
- 内联瘦身与折叠都会改写 surface，都会让提示词前缀失效一次；瘦身每个结果只做一次（`{#code REDUCED}` 标记），不会反复打掉缓存。
- 请求裁剪只影响发送副本；关掉 `trimEnabled` 后发送内容与原始逐字节一致。
- `save_token_expand` 与 dsh-plugin-save-token **工具名冲突**，两者不能同时启用：装本插件前先停用 save-token。

## License

MIT。包含来自 [dsh-plugin-save-token](https://github.com/playwithai/dsh-plugin-save-token)（Copyright (c) 2026 PlayWithAI）与 [DaVinci-2nd/dsh-context-saver](https://github.com/DaVinci-2nd/dsh-context-saver)（Copyright (c) 2026 DaVinci-2nd）的 MIT 代码，完整声明见 [ATTRIBUTION.md](ATTRIBUTION.md)。
