# pirten-codex-bridge

把 Magpie 的请求交给本机 **Codex CLI** 执行，再经 `codex-universal-proxy` 发往 Pirten 的 Magpie provider 插件。

> 适合已经安装 Codex CLI、`codex-universal-proxy`，并希望用 Magpie 统一管理 Pirten API Key、路由组、压缩模型和长会话交接的场景。

## 功能

- **Provider 接入**：在 Magpie 中注册 `pirten-codex`，模型 `gpt-6.3-astra`。
- **Codex CLI 会话复用**：按 Magpie 会话复用 Codex thread，支持工具调用、流式输出、tool_result 续跑。
- **ide_tools MCP 工具桥**：把 Codex 的 `mcpServer/elicitation` 工具调用转成客户端工具调用，支持 shell / patch / read_file 等。
- **自动交接**：按 80 轮 / 200K tokens 阈值提醒并自动新开 Codex thread；优先读取项目 `HANDOFF.md`，读不到时用压缩模型生成真实摘要。
- **压缩模型**：通过插件 Options 的 `compress_model` 指定路由组模型（如 `group/deepseek-v4.1-flash-1017`），支持 `compress_models` 回退列表。
- **多 API Key 账号**：使用 Magpie 的供应商账号机制，可为 `pirten-codex` 添加多个 API Key，按 Magpie 的顺序/首选/失败切换使用。
- **代理守护**：每 60 秒检查 `codex-universal-proxy`，掉线自动拉起；代理日志写入 `CODEX_HOME/codex-universal-proxy.log`。
- **错误透传**：把上游 403/429 的真实原因带给客户端，而不是只返回笼统 502。

## 目录

```text
index.mjs         插件主体（provider + auth + 交接/压缩/代理守护）
mcp-server.mjs    ide_tools MCP server（由 Codex CLI 启动）
tool-gate.mjs     Codex PreToolUse hook：只允许 ide_tools MCP 工具
package.json      Magpie 插件清单
```

## 依赖

- Magpie（提供 plugin host / Bun 运行时）
- Codex CLI（默认从 PATH 或 `~/.local/bin/codex`、`/usr/local/bin/codex`、`/usr/bin/codex` 自动查找；已用 codex-cli 0.180.0 测试）
- `codex-universal-proxy`（默认从 PATH 或 `~/.local/bin/codex-universal-proxy`、`/usr/local/bin/codex-universal-proxy`、`/usr/bin/codex-universal-proxy` 自动查找）
- Node.js（`mcp-server.mjs` / `tool-gate.mjs` 使用，默认 `node`，可通过 `PIRTEN_NODE_BIN` 指定绝对路径）
- Pirten API Key

## 安装

1. 把本目录放到 Magpie 的插件目录，或在 Magpie 中通过路径添加：

```bash
magpie plugin add /path/to/pirten-codex-bridge
```

2. 打开 Magpie → 供应商 → `pirten-codex`，用 **Pirten API Key** 登录（可添加多个 Key）。
3. 安装 `codex` 和 `codex-universal-proxy`，只要它们在 PATH 里，或位于 `~/.local/bin` / `/usr/local/bin` / `/usr/bin`，插件会自动找到，无需手动配置路径。
4. 首次启动代理时，插件会自动生成 `~/.codex-pirten-bridge/codex-universal-proxy/presets/pirten.toml`，默认上游为 `https://api.pirten.com/v1`；已有文件不会被覆盖。

如需自定义位置，可设置环境变量：

```bash
export PIRTEN_CODEX_HOME="$HOME/.codex-pirten-bridge"
export PIRTEN_CODEX_BIN="$(command -v codex)"
export PIRTEN_PROXY_BIN="$(command -v codex-universal-proxy)"
export PIRTEN_PROXY_PORT=11436
export PIRTEN_PROXY_PRESET=pirten
export PIRTEN_NODE_BIN="$(command -v node)"
```

## 插件 Options

在「插件 → 已安装 → pirten-codex-bridge → Options」填写 JSON：

```json
{
  "compress_model": "group/your-model-id",
  "compress_models": [],
  "handoff_responses": 80,
  "handoff_tokens": 200000,
  "compress_threshold_chars": 100000
}
```

- `compress_model`：可选，HANDOFF/自动压缩首选模型；不填则跳过自动压缩（直接发送完整历史）。
- `compress_models`：可选，回退列表（数组或逗号分隔字符串）。
- `handoff_responses`：助手+工具轮数阈值，默认 80。
- `handoff_tokens`：上下文 token 阈值，默认 200000。
- `compress_threshold_chars`：新会话历史超过该字符数时触发自动压缩，默认 100000。

## 工作方式

```text
客户端 → Magpie gateway → pirten-codex 插件
                              ↓
                       Codex CLI app-server
                              ↓
                  codex-universal-proxy (127.0.0.1:11436)
                              ↓
                         api.pirten.com
```

- 客户端请求进入 Magpie 后，插件把消息转换成 Codex app-server 协议。
- 工具调用通过 `mcp-server.mjs` 暴露给客户端；客户端执行后回传 tool_result。
- 达到交接阈值时，插件写入/读取 `HANDOFF.md`，并新开 Codex thread 续跑。
- 代理日志：`$PIRTEN_CODEX_HOME/codex-universal-proxy.log`。

## 在其他电脑上使用

可以，但需要满足以下条件：

1. 目标电脑安装 Magpie（桌面版或 Docker 版，需支持 provider 插件和 plugin host）。
2. 安装 Codex CLI 和 `codex-universal-proxy`，并确保路径与默认值一致，或用环境变量覆盖。
3. 安装 Node.js，确保 `node` 在 PATH 中，或设置 `PIRTEN_NODE_BIN` 为绝对路径。
4. 在 `codex-universal-proxy` 中配置好 `pirten` preset（上游 `https://api.pirten.com/v1` 和模型目录）。
5. 在 Magpie 的 `pirten-codex` 供应商中填入自己的 Pirten API Key；如使用压缩模型，把 `compress_model` 改成该电脑 Magpie 里实际存在的模型/路由组 ID。
6. 其他电脑的 Magpie 里需要存在对应模型时，才配置 `compress_model`；不配置则不会自动压缩。

Linux/macOS 兼容性最好。Windows 原生环境需要自行处理路径、TOML 转义和 Node 可执行文件路径；更推荐在 WSL 中运行，或使用与当前环境一致的 Linux 容器。

## 注意事项

- **不要把 API Key 提交到仓库**：密钥应保存在 Magpie 的 `plugin-auth.json` 中，不要写进代码或 Options。
- **Pirten 平台限制**：Pirten 有单会话调用次数、上下文长度和通过率约束；请按官方规则使用，避免短会话刷量或频繁探测。
- **网关脱敏覆盖范围**：Codex CLI 到 `codex-universal-proxy` 是直连，Magpie 网关的脱敏/中间件看不到这一段；如需脱敏，请自行在请求上游前处理。
- **本插件不做官网账号登录**：只使用 API Key；不读取/保存 Pirten 官网 `refresh_token`/`auth_token`。
- **跨平台**：默认路径基于 `$HOME`，可通过环境变量覆盖；Windows 下建议在 WSL/Linux 环境运行，或自行调整路径与 Node 调用方式。

## 许可证

MIT
