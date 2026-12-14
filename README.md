# dsh-context-saver

[![test](https://github.com/KevinZhangNothing/dsh-context-saver/actions/workflows/test.yml/badge.svg)](https://github.com/KevinZhangNothing/dsh-context-saver/actions/workflows/test.yml)

一个 DSH 插件管住上下文预算：MCP 工具按需暴露、tool output 可逆折叠、压缩输出确定性 seed index。实测把大型会话的系统提示从 275,891 字符压到 87,364 字符（约 79.7k → 25k token），新会话直连 `mcp__*` 声明为 0。

三件事一起做：

1. **MCP 按需暴露**：MCP 工具不再直连注册，收进 `mcp_search_tools` / `mcp_describe_tool` / `mcp_execute_tool`，完整 schema 不进工具声明，只在提示词里留一段服务清单（≤4096 字符）。
2. **连续折叠**：过期的 tool output 换成 `{#code FOLDED}` 指针，`recall_folded` 读原文，`unfold` 换回上下文。

> 三个 broker 工具叫 `mcp_find_tools` / `mcp_show_tool` / `mcp_call_tool`，与官方 mcp-manager 自带的 `mcp_search_tools` / `mcp_describe_tool` / `mcp_execute_tool` 不冲突。
3. **确定性压缩**：复用 `dsh-compaction-basic` 的选段与 durable 替换，只覆盖它的唯一扩展点 `summarize()`，输出 verbatim seed index，不调用模型。

外加一个 `ptc-fold` 预设：PTC 的副本，压缩组只留 `tool-result-pruner` 和 `/compact`，压缩交给本插件。一个 bundle 安装，一次生效。

## 结构

| 文件 | 作用 |
|---|---|
| `lib/index.js` | `ContextSaver extends BasicCompactionEngine`：折叠钩子、`recall_folded`/`unfold`、seed-index `summarize()`，并调用 MCP 安装器 |
| `lib/mcp.js` | MCP 服务器连接与三个 broker 工具 |
| `lib/mcp-client.js` | MCP stdio JSON-RPC 客户端 |
| `lib/catalog.js` | 工具名编解码、检索排序、服务段落渲染 |
| `lib/fold.js` | 折叠策略、`{#code FOLDED}` 摘要、seed index 渲染 |
| `cordis.patch.yml` | Host 行 + `ptc-fold` 预设 |

## 设置项（Settings 可改，实时生效）

| 字段 | 默认 | 含义 |
|---|---|---|
| `thresholdRatio` | 0.45 | 压缩触发比例（Pi 标准值） |
| `retainRatio` | 0.16 | 压缩后保留比例（`retainTokens` 为 0 时才生效） |
| `retainTokens` | 12000 | 压缩后保留的绝对 token 数，优先于比例（Pi 的做法） |
| `maxInlineToolChars` | 40000 | MCP 结果超过此长度直接折叠成指针 |
| `headroomTokens` | 65536 | 窗口余量 |
| `foldAtTokens` | 100000 | 折叠触发阈值 |
| `foldStepTokens` | 12000 | 单次折叠至少释放的量 |
| `tailTokens` | 40000 | 受保护尾部，最新结果永不折叠 |
| `minFoldChars` | 2000 | 低于此长度不折叠 |
| `seedIndexMaxChars` | 24000 | seed index 上限 |
| `callTimeoutMs` | 120000 | MCP 调用超时 |
| `servers` | `[]` | MCP 服务器列表（结构化配置，改后重连） |

## 折叠与压缩怎么走

折叠是离散事件：每个 `step/end` 检查一次，用量 ≥ `foldAtTokens` 且本次可释放 ≥ `foldStepTokens` 才动手；最新一条 tool result 永不折叠。替换沿用 pruner 协议（`compaction/prune` 影子计价 + `surfaceOp replace` + `sourceEventSeqs`），原文进 `~/.dsh/context-saver/<session>.jsonl`。

压缩时 `summarize()` 抽取请求、结论、tool_call 动作、错误行，渲染成 seed index；base 引擎负责选段、framing、重试与 durable 写入。

## 配置：零配置，自动跟随 mcp-manager

插件默认把 `~/.dsh/mcp-manager.json` 里的 stdio 服务器原样镜像成自己的清单：用户在 manager 里增删改 MCP，插件自动跟随，**不需要写任何配置文件、也不需要重挂**。两个文件都被监听（1s 轮询 + 500ms 去抖），变更后 diff：新增/参数变化重连，删除断开并清理目录与 deny 名单。

`~/.dsh/context-saver.json` 变成可选的差集覆盖，只写 manager 里没有的服务器（例如不在 manager 里的 `cua-driver`）或个别字段覆盖（`command`/`args`/`env`/`cwd`）；`disabled: true` 可让某台不被接管。不写这个文件时插件完全靠 mirror 工作，阈值走 bundle 默认值。

与其他 MCP 注册共存：插件在 `agent/created`（`{ global: true }`，否则 Host 收不到 agent 作用域事件）时对该 agent 执行 `tools.restrict({ deny })`，只隐藏**本插件接管的服务器**的直连 `mcp__*` 工具；manager 里新增但没被接管（非 stdio）的服务器保留直连，不会被误伤。

工具名来自插件自己的目录，并缓存到 `~/.dsh/context-saver.catalog.json`：冷启动时先用缓存里的名单拦截，服务连上后再补一次，避免「新会话早于目录就绪」。缓存按当前接管列表裁剪，删除的服务器不会留下幽灵 deny。**已存在的会话不受影响**，需要新会话才生效。

## 安装

```bash
git clone https://github.com/KevinZhangNothing/dsh-context-saver.git
```

```text
plugin_manager action=install_bundle target=./dsh-context-saver
```

**环境要求**：Node.js >= 22.19；`@deepseek-ai/dsh-*` 0.3.0-rc.1 系列（`BasicCompactionEngine`、`tools.restrict` 是内部接口，跨大版本可能失效）。

安装即用：插件自动镜像 mcp-manager 里已配置的 stdio 服务器，不需要再写清单，也不需要禁用 mcp-manager（被接管服务器的直连工具会在新会话隐藏）。只有当某台服务器不在 manager 里、或需要覆盖启动命令时，才在 `~/.dsh/context-saver.json` 里补一条差集。新会话选 **PTC + Fold** 可用确定性压缩，选 **PTC** 也能享受折叠与按需暴露。

## 验证记录

- `node --test`：10/10（折叠 5 + MCP 目录 5）
- 假 ctx + 真实 `mcp-server-mobile` 干跑：注册 5 个工具、生成 `mcp_servers` 段落、`mcp_search_tools` 命中 3 条、`mcp_execute_tool` 返回真实设备列表
- 同一干跑里折叠 2 条 8000 字符结果（最新一条保护），`recall_folded` 原文一致，`unfold` 后 surface 恢复
- `cordis.patch.yml` YAML 校验：两行（`context-saver`、`preset-ptc-fold`），预设 24 个插件
- 干跑确认保留量走绝对值：`plainPolicy` 只发 `retainTokens`、不发 `retainRatio`；`foldExternal` 对 5 万字符结果生成指针且 `recall_folded` 原文一致
- 真实 Host 复测：`include:context-saver` → `fiberPhase: active`；新会话系统提示 87,364 字符、直连 `mcp__*` 为 0、5 台服务器 178 个工具全部经 broker 暴露
- 自动跟随：`mount servers=5 mirror=4 overlay=5`（4 台来自 manager 镜像，1 台来自差集）；改 `context-saver.json` 后目录 170→164→170、改 `mcp-manager.json` 同样触发 reload，全程不重挂

## 限制与风险

- 只镜像 stdio（`command`）服务器；manager 里用 `url` 的远程 MCP 不接管，保持直连。
- 折叠阈值是字符估算，不是 `tokenMeter`（差 10% 量级）。
- `ptc-fold` 复制自本机 0.3.0-rc.1 的 `ptc`，升级 DSH 后需重新生成。
- MCP 仅支持 stdio；`direct` 曝光未实现，会按 `deferred` 处理。

## License

MIT
