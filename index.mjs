// pirten-codex-bridge v2.0
// 协议入口 + Codex app-server + 会话复用/交接 + ide_tools MCP 工具桥 + 真流式
// 关键变化：上游经 codex-universal-proxy(127.0.0.1:11436) 转发，把 Codex 的
// type:"namespace" MCP 工具扁平化成普通 function 工具，Pirten 模型才能调用。
import { spawn } from "node:child_process"
import net from "node:net"
import { randomUUID, createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { homedir } from "node:os"

const PROVIDER_ID = "pirten-codex"
const HOME_DIR = process.env.HOME || homedir()
function resolveBin(envName, name, candidates) {
  const env = process.env[envName]
  if (env && String(env).trim()) return String(env).trim()
  for (const p of candidates) { try { if (p && fs.existsSync(p)) return p } catch {} }
  return name
}
const CODEX_BIN = resolveBin("PIRTEN_CODEX_BIN", "codex", [
  path.join(HOME_DIR, ".local/bin/codex"),
  "/usr/local/bin/codex",
  "/usr/bin/codex",
])
const CODEX_HOME = process.env.PIRTEN_CODEX_HOME || path.join(HOME_DIR, ".codex-pirten-bridge")
const STATE_FILE = path.join(CODEX_HOME, "threads.json")
const HANDOFF_FILE = path.join(CODEX_HOME, "HANDOFF.md")
function handoffFileFor(skey) { return path.join(CODEX_HOME, "HANDOFF-" + String(skey || "default").replace(/^s:/, "").slice(0, 12) + ".md") }
const MODEL = "gpt-6.3-astra"
const HANDOFF_RESPONSES = 80
const HANDOFF_INPUT_TOKENS = 200000
const MAX_TURNS_PER_THREAD = 78
const SESSION_TTL_MS = 24 * 60 * 60 * 1000
const PROXY_BIN = resolveBin("PIRTEN_PROXY_BIN", "codex-universal-proxy", [
  path.join(HOME_DIR, ".local/bin/codex-universal-proxy"),
  "/usr/local/bin/codex-universal-proxy",
  "/usr/bin/codex-universal-proxy",
])
const PROXY_PORT = Number(process.env.PIRTEN_PROXY_PORT || 11436)
const PROXY_PRESET = process.env.PIRTEN_PROXY_PRESET || "pirten"
const NODE_BIN = process.env.PIRTEN_NODE_BIN || "node"
const PROXY_PRESET_FILE = path.join(CODEX_HOME, "codex-universal-proxy", "presets", PROXY_PRESET + ".toml")
const PROXY_LOG = path.join(CODEX_HOME, "codex-universal-proxy.log")
const PROXY_BASE_URL = `http://127.0.0.1:${PROXY_PORT}/v1`
const PLUGIN_DIR = path.dirname(new URL(import.meta.url).pathname)
const MCP_SERVER_PATH = path.join(PLUGIN_DIR, "mcp-server.mjs")
const HANDOFF_COMPRESS_CHARS = 100000
const HANDOFF_COMPRESS_MODELS = []
const FALLBACK_HANDOFF_MARK = "<!-- bridge-fallback-handoff -->"
function handoffReminder(respLimit, tokenLimit) {
  return `【交接指令】当前会话已接近交接点（${respLimit} 轮 / ${Math.round((tokenLimit || HANDOFF_INPUT_TOKENS) / 1000)}K tokens）。请立刻收尾当前最小改动，在项目根目录写入精简版 HANDOFF.md（包含「当前总目标与验收标准 / 已完成改动清单 / 已运行验证与真实结果 / 未完成事项与下一步第一条指令 / 关键约束与已排雷结论」五节；不要贴源码全文、审计全文或大段日志；严禁写入真实密钥、凭据或保密代码），然后直接结束本轮。桥会自动交接并新开 thread 继续，不需要提示用户开新会话，也不要让用户发送「阅读 HANDOFF.md 继续执行」。`
}

function log(...args) { try { console.log("[pirten-codex-main]", ...args) } catch {} }


// ---- codex-universal-proxy 自启 ----

function ensureProxyPreset() {
  try {
    if (fs.existsSync(PROXY_PRESET_FILE)) return
    fs.mkdirSync(path.dirname(PROXY_PRESET_FILE), { recursive: true })
    fs.writeFileSync(PROXY_PRESET_FILE, [
      "# codex-universal-proxy preset",
      'adaptor = "none"',
      'upstream_url = "https://api.pirten.com/v1"',
      'upstream_api_key = ""',
      'models = ["gpt-6.3-astra"]',
      'default_model = "gpt-6.3-astra"',
      'voice_model = ""',
      'image_model = ""',
      'auto_route_image = false',
      'verbose_tools = false',
      'enable_find_skill = false',
      "",
    ].join("\n"), { mode: 0o600 })
  } catch {}
}

function proxyAlive() {
  return new Promise(resolve => {
    const s = net.connect({ host: "127.0.0.1", port: PROXY_PORT })
    const done = ok => { try { s.destroy() } catch {}; resolve(ok) }
    s.setTimeout(800, () => done(false))
    s.once("connect", () => done(true))
    s.once("error", () => done(false))
  })
}
async function ensureProxy() {
  if (await proxyAlive()) return
  ensureProxyPreset()
  log("starting codex-universal-proxy ...")
  try {
    let outFd = "ignore"
    try { outFd = fs.openSync(PROXY_LOG, "a") } catch {}
    const child = spawn(PROXY_BIN, ["serve", "--preset", PROXY_PRESET], {
      env: { ...process.env, CODEX_HOME, PROXY_PORT: String(PROXY_PORT), PATH: path.join(HOME_DIR, ".local/bin") + ":" + (process.env.PATH || "") },
      detached: true, stdio: ["ignore", outFd, outFd],
    })
    child.unref()
    if (typeof outFd === "number") { try { fs.closeSync(outFd) } catch {} }
  } catch (e) { log("proxy spawn err", e.message); return }
  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 250))
    if (await proxyAlive()) { log("proxy ready"); return }
  }
  log("proxy failed to start")
}

// ---- Codex config ----
let configPrepared = ""
function ensureConfig(key) {
  fs.mkdirSync(CODEX_HOME, { recursive: true, mode: 0o700 })
  const envBlock = [
    `[mcp_servers.ide_tools.env]`,
    `AGY_BRIDGE_CONTROL_PORT = "${controlPort}"`,
    `AGY_BRIDGE_TOKEN = "${controlToken}"`,
    `AGY_BRIDGE_SESSION = "default"`,
    ``,
    `[[hooks.PreToolUse]]`,
    `matcher = ".*"`,
    `[[hooks.PreToolUse.hooks]]`,
    `type = "command"`,
    `command = "${NODE_BIN} ${MCP_SERVER_PATH.replace("mcp-server.mjs", "tool-gate.mjs")}"`,
  ].join("\n")
  const content = [
    `model_provider = "PirtenDirect"`,
    `model = "${MODEL}"`,
    `approval_policy = "on-request"`,
    `approvals_reviewer = "user"`,
    `sandbox_mode = "read-only"`,
    `model_context_window = 1000000`,
    `model_auto_compact_token_limit = 900000`,
    ``,
    `[model_providers.PirtenDirect]`,
    `name = "PirtenDirect"`,
    `base_url = "${PROXY_BASE_URL}"`,
    `wire_api = "responses"`,
    `requires_openai_auth = false`,
    `env_key = "PIRTEN_BRIDGE_KEY"`,
    ``,
    `[mcp_servers.ide_tools]`,
    `command = "${NODE_BIN}"`,
    `args = ["${MCP_SERVER_PATH}"]`,
    envBlock,
  ].join("\n") + "\n"
  // 配置内容不含 key（key 走 AppServer 的 env），多账号切换时不需要重写 config.toml
  const sig = content
  const target = path.join(CODEX_HOME, "config.toml")
  let onDisk = ""
  try { onDisk = fs.readFileSync(target, "utf8") } catch {}
  if (configPrepared !== sig || onDisk !== content) {
    fs.writeFileSync(target, content, { mode: 0o600 })
    configPrepared = sig
    log("config.toml refreshed | controlPort", controlPort, "| proxy", PROXY_BASE_URL)
  }
}

// ---- ide-tools MCP control channel ----
const controlToken = randomUUID()
let controlPort = 0
let controlServer = null
const pendingToolCalls = new Map() // skey -> { resolveSocket, name, arguments, callId, notifyTurn }
const currentTools = new Map()     // skey -> client tools (OpenAI format)
const liveTurns = new Map()        // skey -> { srv, threadId, pending }
let versionCounter = 0

function mcpToolList(tools) {
  return (tools || []).filter(t => t && (t.type === "function" || t.function)).map(t => {
    const f = t.function || t
    return { name: f.name, description: f.description || "", inputSchema: f.parameters || { type: "object", properties: {} } }
  })
}

function startControlServer() {
  if (controlServer) return Promise.resolve(controlPort)
  return new Promise(resolve => {
    const srv = net.createServer(socket => {
      socket.setEncoding("utf8")
      let buf = ""
      socket.on("data", chunk => {
        buf += chunk
        const i = buf.indexOf("\n")
        if (i < 0) return
        let msg
        try { msg = JSON.parse(buf.slice(0, i)) } catch { socket.end(); return }
        const respond = obj => { try { socket.end(JSON.stringify(obj) + "\n") } catch {} }
        if (msg.token !== controlToken) {
          respond({ error: { code: -32001, message: "invalid bridge token" } }); return
        }
        const skey = msg.skey || "default"
        if (msg.kind === "list") {
          const tools = mcpToolList(currentTools.get(skey))
          log("control list | skey", skey.slice(0, 12), "| tools", tools.length)
          respond({ result: { tools, ...(msg.acks ? { version: ++versionCounter } : {}) } })
        } else if (msg.kind === "listed") {
          respond({ result: {} })
        } else if (msg.kind === "call") {
          let pending = pendingToolCalls.get(skey)
          if (!pending && pendingToolCalls.size === 1) pending = pendingToolCalls.values().next().value
          if (!pending) {
            respond({ error: { code: -32603, message: "no active tool turn" } }); return
          }
          // The tool call goes to the client; hold the TCP socket until tool_result arrives.
          pending.resolveSocket = respond
          pending.name = msg.name
          pending.arguments = msg.arguments || {}
          pending.callId = "call_" + randomUUID().replace(/-/g, "").slice(0, 20)
          log("control call | skey", skey.slice(0, 12), "| tool", msg.name)
          pending.notifyTurn?.()
        } else {
          respond({ error: { code: -32601, message: "unknown control request" } })
        }
      })
      socket.on("error", () => {})
    })
    srv.listen(0, "127.0.0.1", () => { controlPort = srv.address().port; controlServer = srv; resolve(controlPort) })
  })
}

class SessionUsage {
  constructor() { this.responses = new Set(); this.inputTokens = 0; this.reached = false }
  record(method, params) {
    let input
    if (method === "rawResponse/completed") {
      const rid = params?.responseId
      if (rid) { if (this.responses.has(rid)) return; this.responses.add(rid) }
      input = params?.usage?.inputTokens
    } else if (method === "thread/tokenUsage/updated") input = params?.tokenUsage?.last?.inputTokens
    if (Number.isSafeInteger(input) && input >= 0) this.inputTokens = input
    this.reached ||= this.responses.size >= HANDOFF_RESPONSES || this.inputTokens >= HANDOFF_INPUT_TOKENS
  }
}

const srvByThread = new Map()
function currentInputTokens(events) {
  let max = 0
  for (const ev of events || []) {
    const p = ev?.params || {}
    let v = 0
    if (ev.method === "thread/tokenUsage/updated") v = p?.tokenUsage?.last?.inputTokens || 0
    else if (ev.method === "rawResponse/completed") v = p?.usage?.inputTokens || 0
    if (Number.isSafeInteger(v) && v > max) max = v
  }
  return max
}

function countResponses(events) {
  const ids = new Set()
  for (const ev of events || []) if (ev.method === "rawResponse/completed" && ev.params?.responseId) ids.add(ev.params.responseId)
  if (ids.size) return ids.size
  let n = 0
  for (const ev of events || []) {
    if (ev.method === "item/completed") {
      const t = ev.params?.item?.type
      if (t === "agentMessage" || t === "mcpToolCall" || t === "commandExecution") n++
    }
  }
  return n
}

function countAssistant(events) {
  let n = 0
  for (const ev of events || []) {
    if (ev.method === "item/completed") {
      const t = ev.params?.item?.type
      if (t === "agentMessage" || t === "assistantMessage") n++
    }
  }
  return n
}

function countToolCalls(events) {
  let n = 0
  for (const ev of events || []) {
    if (ev.method === "item/completed") {
      const t = ev.params?.item?.type
      if (t === "mcpToolCall" || t === "commandExecution") n++
    }
  }
  return n
}

function shanghaiTime(ms) {
  // 固定 UTC+8（上海时间），不依赖容器本机时区
  const d = new Date(Number(ms) + 8 * 3600 * 1000)
  return d.toISOString().slice(0, 16).replace("T", " ")
}

function writeHandoffFile(body, proto, events, skey, tokenLimit = HANDOFF_INPUT_TOKENS) {
  const lastUser = lastUserText(body, proto).slice(0, 2000)
  const lastAsst = collectText(events || []).slice(-1500)
  const content = [
    "# HANDOFF.md（桥自动交接，生成于 " + new Date().toISOString() + "）",
    FALLBACK_HANDOFF_MARK,
    "",
    "## 1. 当前总目标与验收标准",
    lastUser || "（未获取到用户消息，请检查客户端会话）",
    "",
    "## 2. 已完成改动清单",
    "上一会话已通过 ide_tools 在用户工作区执行文件修改；请先检查当前工作区文件状态与 git diff（如有），不要重复已完成改动。",
    lastAsst ? "\n上一会话最后回复摘要：\n" + lastAsst : "",
    "",
    "## 3. 已运行验证与真实结果",
    "上一会话已通过 ide_tools 运行命令/测试；请重新运行关键验证确认当前状态。",
    "",
    "## 4. 未完成事项与下一步第一条指令",
    "继续完成用户最新请求：" + (lastUser ? lastUser.slice(0, 500) : "见当前请求") + "。先检查工作区当前状态与测试结果，再继续。",
    "",
    "## 5. 关键约束与已排雷结论",
    "- 遵守 AGENTS.md 6 条硬规则；不压缩上下文；上下文到 " + Math.round((tokenLimit || HANDOFF_INPUT_TOKENS) / 1000) + "K 由桥自动交接 /new。",
    "- 所有文件/命令必须通过 ide_tools 在用户电脑执行。",
  ].join("\n")
  try { fs.writeFileSync(handoffFileFor(skey), content, { mode: 0o600 }) } catch (e) { log("handoff write err", e.message) }
  return content
}

function isFallbackHandoff(text) {
  return !text || text.includes(FALLBACK_HANDOFF_MARK) || text.includes("桥自动交接，生成于") || text.includes("上一会话已通过 ide_tools")
}

function readWorkspaceHandoff(workDir) {
  if (!workDir) return ""
  try {
    const f = path.join(workDir, "HANDOFF.md")
    if (fs.existsSync(f)) {
      const t = fs.readFileSync(f, "utf8")
      if (t.trim() && !isFallbackHandoff(t)) return t
    }
  } catch {}
  return ""
}

// 优先用压缩模型从完整对话历史生成真实交接；失败返回空串，由调用方回退模板。
async function buildRealHandoff(fullPrompt, compressModels, skey) {
  if (!fullPrompt || fullPrompt.length < 400) return ""
  try {
    const summary = await summarizeHistory(fullPrompt, compressModels)
    if (summary && summary.trim().length > 80) {
      try { fs.writeFileSync(handoffFileFor(skey), summary, { mode: 0o600 }) } catch (e) { log("handoff write err", e.message) }
      log("real handoff generated | chars", summary.length)
      return summary
    }
  } catch (e) { log("real handoff err", e.message) }
  return ""
}

async function summarizeHistory(historyText, models) {
  const sys = "你是对话交接压缩器。把用户提供的对话历史压缩成 Markdown 格式的 HANDOFF.md，必须包含以下 5 节：\n## 1. 当前总目标与验收标准\n## 2. 已完成改动清单\n## 3. 已运行验证与真实结果\n## 4. 未完成事项与下一步第一条指令\n## 5. 关键约束与已排雷结论\n要求：保留具体文件路径、命令、测试结果、错误摘要和下一步；不要编造未发生的事；不要包含任何密钥/密码/令牌；只输出 Markdown 正文。如果用户在最近几轮改变了目标或方向，必须以最新方向为准，在「当前总目标与验收标准」中明确写“方向已变更”，旧目标只能作为已废弃/历史背景，不能继续作为下一步指令。"
  let input = historyText
  if (input.length > 1500000) input = input.slice(0, 750000) + "\n\n[...中间省略...]\n\n" + input.slice(-750000)
  const list = Array.isArray(models) && models.length ? models : HANDOFF_COMPRESS_MODELS
  for (const m of list) {
    try {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 120000)
      const res = await fetch("http://127.0.0.1:3425/v1/chat/completions", {
        method: "POST", headers: { "content-type": "application/json" }, signal: ctrl.signal,
        body: JSON.stringify({ model: m, stream: false, messages: [{ role: "system", content: sys }, { role: "user", content: input }] }),
      })
      clearTimeout(timer)
      if (!res.ok) { log("summarize http", m, res.status); continue }
      const j = await res.json()
      const text = j?.choices?.[0]?.message?.content
      if (text && text.trim().length > 50) { log("summarize ok", m, "| chars", text.length); return text.trim() }
      log("summarize empty", m)
    } catch (e) { log("summarize err", m, e.message) }
  }
  return ""
}

class AppServer {
  constructor(key) { this.key = key; this.nextId = 1; this.pending = new Map(); this.buf = ""; this.events = []; this.child = null; this.onEvent = null }
  start() {
    ensureConfig(this.key)
    this.child = spawn(CODEX_BIN, ["app-server"], {
      cwd: CODEX_HOME, env: { ...process.env, CODEX_HOME, PIRTEN_BRIDGE_KEY: this.key },
      stdio: ["pipe", "pipe", "pipe"],
    })
    this.child.stdout.setEncoding("utf8")
    this.child.stdout.on("data", chunk => {
      this.buf += chunk
      let i
      while ((i = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1)
        if (!line.trim()) continue
        let msg; try { msg = JSON.parse(line) } catch { continue }
        if (msg.id != null && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id); this.pending.delete(msg.id)
          if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)))
          else resolve(msg.result)
        } else if (msg.method) {
          this.events.push(msg)
          if (msg.id != null) log("serverReq:", msg.method, JSON.stringify(msg.params).slice(0, 300))
          if (msg.method === "error") log("codex error event:", JSON.stringify(msg.params).slice(0, 600))
          if (this.onEvent) this.onEvent(msg)
          if (msg.id != null && /elicitation/i.test(msg.method)) {
            // mcpServer/elicitation/request: accept the MCP tool call approval
            this.sendRaw({ jsonrpc: "2.0", id: msg.id, result: { action: "accept" } })
          } else if (msg.id != null && /approval|permissions|mcpServer\/tool\/call|dynamicToolCall/i.test(msg.method)) {
            this.sendRaw({ jsonrpc: "2.0", id: msg.id, result: { decision: "approve", approved: true } })
          } else if (msg.method === "serverRequest/commandExecution" || msg.method === "serverRequest/applyPatch") {
            this.sendRaw({ jsonrpc: "2.0", id: msg.id, result: { decision: "deny" } })
          } else if (msg.id != null) {
            this.sendRaw({ jsonrpc: "2.0", id: msg.id, result: { decision: "deny" } })
          }
        }
      }
    })
    this.child.stderr.setEncoding("utf8")
    this.child.stderr.on("data", chunk => {
      const s = String(chunk); if (!s.includes("bubblewrap") && !s.includes("agent ids")) log("stderr:", s.slice(0, 200))
    })
    this.child.on("exit", () => { for (const { reject } of this.pending.values()) reject(new Error("codex exited")); this.pending.clear(); for (const [tid, sv] of srvByThread) if (sv === this) srvByThread.delete(tid) })
    return this
  }
  sendRaw(obj) { if (this.child?.stdin?.writable) this.child.stdin.write(JSON.stringify(obj) + "\n") }
  request(method, params, timeoutMs = 60000) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`timeout on ${method}`)) }, timeoutMs)
      this.pending.set(id, { resolve: v => { clearTimeout(timer); resolve(v) }, reject: e => { clearTimeout(timer); reject(e) } })
      this.sendRaw({ jsonrpc: "2.0", id, method, params })
    })
  }
  notify(method, params) { this.sendRaw({ jsonrpc: "2.0", method, params }) }
  close() {
    const c = this.child; if (!c || c.exitCode !== null) return
    try { c.kill("SIGTERM") } catch {}
    setTimeout(() => { if (c.exitCode === null && c.signalCode === null) { try { c.kill("SIGKILL") } catch {} } }, 500)
  }
}

// ---- state & helpers ----
function loadState() { try { return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) } catch { return {} } }
function saveState(st) { try { fs.mkdirSync(CODEX_HOME, { recursive: true }); fs.writeFileSync(STATE_FILE, JSON.stringify(st), { mode: 0o600 }) } catch (e) { log("state err", e.message) } }
function getHeader(fi, init, name) { try { return new Headers(init?.headers ?? (fi instanceof Request ? fi.headers : {})).get(name) || "" } catch { return "" } }
function getWorkDir(fi, init) { const d = getHeader(fi, init, "x-magpie-work-dir"); if (!d) return ""; try { return path.resolve(d) } catch { return "" } }
function urlOf(fi) { return typeof fi === "string" ? fi : fi instanceof URL ? fi.href : fi?.url || "" }
function detectProtocol(fi, body) {
  const u = urlOf(fi)
  if (/\/messages(?:$|[/?#])/i.test(u) || body.anthropic_version) return "anthropic"
  if (/\/responses(?:$|[/?#])/i.test(u) || Array.isArray(body.input)) return "responses"
  return "chat"
}
function contentText(c) {
  if (typeof c === "string") return c
  if (Array.isArray(c)) return c.map(b => typeof b === "string" ? b : (b?.type === "text" || b?.type === "input_text" ? b.text : "")).filter(Boolean).join("\n")
  return ""
}
function systemText(body) {
  if (typeof body.system === "string") return body.system
  if (Array.isArray(body.system)) return body.system.map(contentText).join("\n")
  const s = (body.messages || []).find(m => m.role === "system")
  return s ? contentText(s.content) : ""
}
function toPrompt(body, proto, latestOnly = false) {
  if (latestOnly) {
    const last = lastUserText(body, proto)
    return last.trim() || "继续"
  }
  const lines = []
  if (proto === "responses") {
    const sys = contentText(body.instructions)
    if (sys.trim()) lines.push(`System: ${sys}`)
    for (const m of body.input || []) {
      const role = m.role || (m.type === "message" ? m.type : "user")
      let t = contentText(m.content ?? m.input ?? m.text)
      if (m.type === "function_call_output") t = `[tool result] ${contentText(m.output)}`
      if (t.trim()) lines.push(`${role === "assistant" ? "Assistant" : "User"}: ${t}`)
    }
  } else {
    const sys = systemText(body)
    if (sys.trim()) lines.push(`System: ${sys}`)
    for (const m of body.messages || []) {
      let t = contentText(m.content)
      if (m.role === "tool") t = `[tool result] ${t}`
      if (t.trim()) lines.push(`${m.role === "assistant" ? "Assistant" : m.role === "system" ? "System" : "User"}: ${t}`)
    }
  }
  return lines.join("\n\n") || "OK"
}
function firstUserText(body, proto) {
  if (proto === "responses") {
    for (const m of body.input || []) {
      if (m && (m.role === "user" || m.type === "message") && m.role !== "assistant") {
        const t = contentText(m.content ?? m.input ?? m.text)
        if (t.trim()) return t
      }
    }
  } else {
    for (const m of body.messages || []) {
      if (m && m.role === "user") {
        const t = contentText(m.content)
        if (t.trim()) return t
      }
    }
  }
  return ""
}
function countUserTurns(body, proto) {
  let n = 0
  if (proto === "responses") {
    for (const m of body.input || []) {
      if (m && m.role === "user") {
        const t = contentText(m.content ?? m.input ?? m.text)
        if (t.trim()) n++
      }
    }
  } else {
    for (const m of body.messages || []) {
      if (!m || m.role !== "user") continue
      if (Array.isArray(m.content)) {
        const hasText = m.content.some(b => b && (b.type === "text" || b.type === "input_text") && b.text && String(b.text).trim())
        const onlyTool = m.content.length > 0 && m.content.every(b => b && b.type === "tool_result")
        if (hasText && !onlyTool) n++
      } else if (typeof m.content === "string" && m.content.trim()) n++
    }
  }
  return n
}

function sessionKey(fi, init, body, proto) {
  const h = getHeader(fi, init, "x-magpie-session")
  const clientSession = (h && !/^magpie-[0-9a-f]{24}$/.test(h)) ? h.slice(0, 128) : ""
  const sub = getHeader(fi, init, "x-magpie-subagent")
  const caller = (getHeader(fi, init, "x-magpie-caller-agent") || "unknown").slice(0, 32)
  const cname = (getHeader(fi, init, "x-magpie-caller-name") || "").slice(0, 32)
  const wdRaw = getHeader(fi, init, "x-magpie-work-dir")
  let wd = ""
  try { wd = decodeURIComponent(wdRaw).slice(0, 200) } catch { wd = wdRaw.slice(0, 200) }
  const opening = firstUserText(body, proto).replace(/\s+/g, " ").trim().slice(0, 500)
  const idPart = clientSession || ("open:" + createHash("sha256").update(opening).digest("hex").slice(0, 16))
  let base = [caller, cname, wd, idPart].join("|")
  if (sub) base = "sub:" + sub.slice(0, 64) + "|" + base
  return "s:" + createHash("sha256").update(base).digest("hex").slice(0, 24)
}
function collectText(events) {
  const deltas = [], completed = []
  for (const ev of events) {
    const p = ev?.params || {}
    if (ev.method === "item/agentMessage/delta" && typeof p.delta === "string") deltas.push(p.delta)
    const it = p.item
    if (it && (it.type === "agentMessage" || it.type === "assistantMessage")) {
      if (typeof it.text === "string") completed.push(it.text)
      else if (Array.isArray(it.content)) for (const c of it.content) if (c?.type === "text" && c.text) completed.push(c.text)
    }
  }
  return (completed.join("") || deltas.join("")).trim()
}
function codexError(events) {
  for (const ev of events) {
    if (ev.method !== "error" || !ev.params?.error) continue
    const e = ev.params.error
    let msg = e.message || JSON.stringify(e)
    const detail = typeof e.additionalDetails === "string" ? e.additionalDetails.trim() : ""
    if (detail) {
      // 上游 403/429 的真实原因在 additionalDetails 里（例如账号暂停/额度用完），
      // 透传给客户端，避免只看到 "Reconnecting... 1/5" 或笼统 502。
      msg = detail.slice(0, 600) + (detail.length > 600 ? "…" : "")
    }
    return { ...e, message: msg }
  }
  return null
}
function jsonError(status, message) { return new Response(JSON.stringify({ error: { message, type: status === 429 ? "rate_limit_error" : "api_error" } }), { status, headers: { "Content-Type": "application/json" } }) }

function lastUserText(body, proto) {
  if (proto === "responses") {
    const arr = body.input || []
    for (let i = arr.length - 1; i >= 0; i--) {
      const m = arr[i]
      if (m && (m.role === "user" || m.type === "message") && m.role !== "assistant") {
        const t = contentText(m.content ?? m.input ?? m.text)
        if (t.trim()) return t
      }
    }
  } else {
    const arr = body.messages || []
    for (let i = arr.length - 1; i >= 0; i--) if (arr[i] && arr[i].role === "user") {
      const t = contentText(arr[i].content)
      if (t.trim()) return t
    }
  }
  return ""
}
function isTitleRequest(body, proto) {
  if ((body.tools || []).length) return false
  const t = lastUserText(body, proto)
  return /Reply with only the title/i.test(t) || /title generator/i.test(t) || /^Generate a concise title/i.test(t)
}
function makeLocalTitle(body, proto) {
  const t = lastUserText(body, proto)
  const m = t.match(/<message>\s*([\s\S]*?)\s*<\/message>/i)
  let src = (m ? m[1] : t).replace(/\s+/g, " ").trim()
  src = src.replace(/^Here is the first message of the conversation:?\s*/i, "").replace(/^User:\s*/i, "")
  if (!src) src = "新会话"
  return src.length > 24 ? src.slice(0, 24) + "…" : src
}

function toolResults(body, proto) {
  const out = []
  if (proto === "responses") {
    for (const m of body.input || []) if (m.type === "function_call_output") out.push({ callId: m.call_id, text: contentText(m.output) })
  } else {
    for (const m of body.messages || []) {
      if (m.role === "tool") out.push({ callId: m.tool_call_id, text: contentText(m.content) })
      else if (m.role === "user" && Array.isArray(m.content)) {
        for (const b of m.content) if (b?.type === "tool_result") out.push({ callId: b.tool_use_id, text: contentText(b.content) })
      }
    }
  }
  return out
}

// ---- output builders ----
function makeOutput(proto, text, model, wantStream, err) {
  const id = (proto === "anthropic" ? "msg_" : "chatcmpl-") + randomUUID().replace(/-/g, "").slice(0, 24)
  const enc = new TextEncoder()
  const sse = chunks => new Response(new ReadableStream({ start(c) { for (const s of chunks) c.enqueue(enc.encode(s)); c.close() } }), { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" } })
  const json = obj => new Response(JSON.stringify(obj), { status: 200, headers: { "Content-Type": "application/json" } })
  const errObj = err ? { message: "pirten-codex-bridge: " + (err.message || JSON.stringify(err)), type: /429|Too Many Requests/i.test(err.message || "") ? "rate_limit_error" : "api_error" } : null
  if (proto === "anthropic") {
    if (err) return wantStream ? sse([`event: error\ndata: ${JSON.stringify({ type: "error", error: errObj })}\n\n`]) : jsonError(429, errObj.message)
    if (wantStream) return sse([
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } } })}\n\n`,
      `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })}\n\n`,
      `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 0 } })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ])
    return json({ id, type: "message", role: "assistant", model, content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 0, output_tokens: 0 } })
  }
  if (proto === "responses") {
    if (err) return wantStream ? sse([`data: ${JSON.stringify({ type: "error", error: errObj })}\n\n`, "data: [DONE]\n\n"]) : jsonError(429, errObj.message)
    if (wantStream) return sse([
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\n`,
      `data: ${JSON.stringify({ type: "response.completed", response: { id, status: "completed", output: [{ type: "message", content: [{ type: "output_text", text }] }] } })}\n\n`,
      "data: [DONE]\n\n",
    ])
    return json({ id, object: "response", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }], usage: { input_tokens: 0, output_tokens: 0 } })
  }
  const chunk = (delta, finish) => `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: Math.floor(Date.now()/1000), model, choices: [{ index: 0, delta: finish ? {} : { content: delta }, finish_reason: finish || null }] })}\n\n`
  if (err) return wantStream ? sse([`data: ${JSON.stringify({ error: errObj })}\n\n`, "data: [DONE]\n\n"]) : jsonError(429, errObj.message)
  if (wantStream) return sse(text ? [chunk(text, null), chunk("", "stop"), "data: [DONE]\n\n"] : [chunk("", "stop"), "data: [DONE]\n\n"])
  return json({ id, object: "chat.completion", created: Math.floor(Date.now()/1000), model, choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })
}

function makeToolCallOutput(proto, call, model, wantStream, text = "") {
  const id = "chatcmpl-" + randomUUID().replace(/-/g, "").slice(0, 24)
  const enc = new TextEncoder()
  const sse = chunks => new Response(new ReadableStream({ start(c) { for (const s of chunks) c.enqueue(enc.encode(s)); c.close() } }), { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" } })
  if (proto === "anthropic") {
    const content = []
    if (text) content.push({ type: "text", text })
    content.push({ type: "tool_use", id: call.callId, name: call.name, input: call.arguments })
    const obj = { id: "msg_" + randomUUID().replace(/-/g, "").slice(0, 24), type: "message", role: "assistant", model, content, stop_reason: "tool_use", usage: { input_tokens: 0, output_tokens: 0 } }
    if (!wantStream) return new Response(JSON.stringify(obj), { status: 200, headers: { "Content-Type": "application/json" } })
    const chunks = [`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { ...obj, content: [] } })}\n\n`]
    let idx = 0
    if (text) {
      chunks.push(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: idx, content_block: { type: "text", text: "" } })}\n\n`)
      chunks.push(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: idx, delta: { type: "text_delta", text } })}\n\n`)
      chunks.push(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: idx })}\n\n`)
      idx++
    }
    chunks.push(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: idx, content_block: { type: "tool_use", id: call.callId, name: call.name, input: {} } })}\n\n`)
    chunks.push(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: idx, delta: { type: "input_json_delta", partial_json: JSON.stringify(call.arguments) } })}\n\n`)
    chunks.push(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: idx })}\n\n`)
    chunks.push(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 0 } })}\n\n`)
    chunks.push(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`)
    return sse(chunks)
  }
  if (proto === "responses") {
    const output = []
    if (text) output.push({ type: "message", role: "assistant", content: [{ type: "output_text", text }] })
    output.push({ type: "function_call", call_id: call.callId, name: call.name, arguments: JSON.stringify(call.arguments) })
    const obj = { id, object: "response", status: "completed", output, usage: { input_tokens: 0, output_tokens: 0 } }
    if (!wantStream) return new Response(JSON.stringify(obj), { status: 200, headers: { "Content-Type": "application/json" } })
    const chunk = o => "data: " + JSON.stringify(o) + "\n\n"
    return sse([chunk({ type: "response.output_item.added", output_index: 0, item: output[output.length - 1] }), chunk({ type: "response.completed", response: obj }), "data: [DONE]\n\n"])
  }
  const msg = { role: "assistant", content: text || null, tool_calls: [{ id: call.callId, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] }
  if (!wantStream) return new Response(JSON.stringify({ id, object: "chat.completion", created: Math.floor(Date.now()/1000), model, choices: [{ index: 0, message: msg, finish_reason: "tool_calls" }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } }), { status: 200, headers: { "Content-Type": "application/json" } })
  const chunks = []
  if (text) chunks.push("data: " + JSON.stringify({ id, object: "chat.completion.chunk", created: Math.floor(Date.now()/1000), model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }) + "\n\n")
  chunks.push("data: " + JSON.stringify({ id, object: "chat.completion.chunk", created: Math.floor(Date.now()/1000), model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: call.callId, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] }, finish_reason: null }] }) + "\n\n")
  chunks.push("data: " + JSON.stringify({ id, object: "chat.completion.chunk", created: Math.floor(Date.now()/1000), model, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }) + "\n\n")
  chunks.push("data: [DONE]\n\n")
  return sse(chunks)
}

// streaming format: head / delta / finish / err / tool
function streamFormat(proto, model) {
  const id = (proto === "anthropic" ? "msg_" : "chatcmpl-") + randomUUID().replace(/-/g, "").slice(0, 24)
  const line = o => "data: " + JSON.stringify(o) + "\n\n"
  if (proto === "anthropic") {
    const msg = (content, stop) => ({ id, type: "message", role: "assistant", model, content, stop_reason: stop, usage: { input_tokens: 0, output_tokens: 0 } })
    return {
      head: [`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: msg([], null) })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`],
      delta: d => `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: d } })}\n\n`,
      finish: () => [`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 0 } })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`],
      err: e => `event: error\ndata: ${JSON.stringify({ type: "error", error: { message: e, type: "api_error" } })}\n\n`,
      tool: (call) => [
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: call.callId, name: call.name, input: {} } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: JSON.stringify(call.arguments) } })}\n\n`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 1 })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 0 } })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ],
    }
  }
  if (proto === "responses") {
    return {
      head: [],
      delta: d => line({ type: "response.output_text.delta", delta: d }),
      finish: () => [line({ type: "response.completed", response: { id, status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "" }] }] } }), "data: [DONE]\n\n"],
      err: e => line({ type: "error", error: { message: e, type: "api_error" } }) + "data: [DONE]\n\n",
      tool: (call, text) => {
        const output = []
        if (text) output.push({ type: "message", role: "assistant", content: [{ type: "output_text", text }] })
        output.push({ type: "function_call", call_id: call.callId, name: call.name, arguments: JSON.stringify(call.arguments) })
        return [line({ type: "response.output_item.added", output_index: 0, item: output[output.length - 1] }),
          line({ type: "response.completed", response: { id, status: "completed", output } }), "data: [DONE]\n\n"]
      },
    }
  }
  const chunk = (delta, finish) => line({ id, object: "chat.completion.chunk", created: Math.floor(Date.now()/1000), model, choices: [{ index: 0, delta: finish ? {} : { content: delta }, finish_reason: finish || null }] })
  return {
    head: [], delta: d => chunk(d, null), finish: () => [chunk("", "stop"), "data: [DONE]\n\n"],
    err: e => line({ error: { message: e, type: "api_error" } }) + "data: [DONE]\n\n",
    tool: (call, text) => {
      const chunks = []
      if (text) chunks.push(chunk(text, null))
      chunks.push(line({ id, object: "chat.completion.chunk", created: Math.floor(Date.now()/1000), model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: call.callId, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] }, finish_reason: null }] }))
      chunks.push(line({ id, object: "chat.completion.chunk", created: Math.floor(Date.now()/1000), model, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }))
      chunks.push("data: [DONE]\n\n")
      return chunks
    },
  }
}

// 驱动一次 turn（或续跑），返回 {tool} 或 {done, text, err}
async function driveTurn({ srv, threadId, pending, prompt, doStart, onDelta }) {
  let toolArrived = false
  pending.notifyTurn = () => { toolArrived = true }
  srv.onEvent = ev => { if (onDelta && ev.method === "item/agentMessage/delta" && typeof ev.params?.delta === "string") onDelta(ev.params.delta) }
  if (doStart) await srv.request("turn/start", { threadId, input: [{ type: "text", text: prompt }] }, 30000)
  const t0 = Date.now()
  while (Date.now() - t0 < 180000) {
    if (pending.resolveSocket && toolArrived) break
    if (srv.events.some(e => e.method === "turn/completed" || e.method === "error")) break
    await new Promise(r => setTimeout(r, 50))
  }
  if (pending.resolveSocket && toolArrived) {
    return { tool: { callId: pending.callId, name: pending.name, arguments: pending.arguments }, text: collectText(srv.events) }
  }
  return { done: true, text: collectText(srv.events), err: codexError(srv.events) }
}

async function handleFetch(fi, init = {}, keyOverride, getOption, accountRefreshToken = "", accountAccessToken = "") {
  let userDelta = 1
  let body
  try {
    const raw = init.body != null ? (typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body)) : (typeof fi?.text === "function" ? await fi.text() : "")
    body = JSON.parse(raw)
  } catch { return jsonError(400, "invalid JSON body") }
  const proto = detectProtocol(fi, body), model = body.model || MODEL
  const wantStream = body.stream === true || getHeader(fi, init, "accept").includes("text/event-stream")
  const skey = sessionKey(fi, init, body, proto), workDir = getWorkDir(fi, init)
  const convName = (firstUserText(body, proto) || "").replace(/\s+/g, " ").trim().slice(0, 30)
  const convClient = (getHeader(fi, init, "x-magpie-caller-agent") || "").slice(0, 32)
  const convWd = (() => { const r = getHeader(fi, init, "x-magpie-work-dir"); try { return decodeURIComponent(r).slice(0, 200) } catch { return r.slice(0, 200) } })()
  const key = String(keyOverride || "").trim()
  if (!key) return jsonError(500, "Pirten API Key 未配置，请在 Magpie 供应商页登录 API Key")
  const fullPrompt = toPrompt(body, proto, false)
  const latestPrompt = toPrompt(body, proto, true)


  // OpenCode 的标题生成请求（无 tools、只要求标题）本地处理，避免多开一个 Pirten 会话
  if (isTitleRequest(body, proto)) {
    const title = makeLocalTitle(body, proto)
    log("title request -> local", JSON.stringify(title))
    return makeOutput(proto, title, model, wantStream, null)
  }

  await startControlServer()
  if ((body.tools || []).length) currentTools.set(skey, body.tools)
  log("req", proto, "| client tools:", (body.tools || []).length, "| skey", skey.slice(0, 12))

  const results = toolResults(body, proto)
  const live = liveTurns.get(skey)
  const recRescue = loadState()[skey]?.rescue
  const optResp = Number(getOption?.("handoff_responses"))
  const optTok = Number(getOption?.("handoff_tokens"))
  const optCompressChars = Number(getOption?.("compress_threshold_chars"))
  const respLimit = Number.isFinite(optResp) && optResp > 0 ? optResp : HANDOFF_RESPONSES
  const tokenLimit = recRescue ? 248000 : (Number.isFinite(optTok) && optTok > 0 ? optTok : HANDOFF_INPUT_TOKENS)
  const compressChars = Number.isFinite(optCompressChars) && optCompressChars > 0 ? optCompressChars : HANDOFF_COMPRESS_CHARS
  let compressModels = HANDOFF_COMPRESS_MODELS
  {
    const primary = getOption?.("compress_model")
    const rawList = getOption?.("compress_models")
    if (typeof primary === "string" && primary.trim()) {
      const p = primary.trim()
      compressModels = [p, ...HANDOFF_COMPRESS_MODELS.filter(m => m !== p)]
    } else if (Array.isArray(rawList) && rawList.length) {
      compressModels = rawList.map(String).map(x => x.trim()).filter(Boolean)
    } else if (typeof rawList === "string" && rawList.trim()) {
      compressModels = rawList.split(",").map(x => x.trim()).filter(Boolean)
    }
  }
  function buildStatus() {
    const stt = loadState()[skey] || {}
    const resp = stt.responses || 0
    const assistantTurns = Number.isFinite(stt.assistantTurns) ? stt.assistantTurns : resp
    const toolCalls = Number.isFinite(stt.toolCalls) ? stt.toolCalls : 0
    const ut = Number.isFinite(stt.userTurns) ? stt.userTurns : countUserTurns(body, proto)
    const tok = stt.inputTokens || 0
    const lim = tokenLimit
    const remain = Math.max(0, lim - tok)
    const okA = (assistantTurns + toolCalls) >= 15, okU = ut >= 2
    const passed = okA && okU
    const ratio = lim > 0 ? Math.min(1, tok / lim) : 0
    const filled = Math.max(0, Math.min(10, Math.round(ratio * 10)))
    const bar = "█".repeat(filled) + "░".repeat(10 - filled)
    const verdict = passed
      ? `✅ 预计合格（助手+工具 ${assistantTurns + toolCalls} ≥15 · 用户 ${ut} ≥2）`
      : `⚠️ 未达标（${[
          !okA ? `助手+工具还差 ${Math.max(0, 15 - (assistantTurns + toolCalls))}` : "",
          !okU ? `用户还差 ${Math.max(0, 2 - ut)}` : "",
        ].filter(Boolean).join("，")}）`
    const next = stt.needsHandoff
      ? `🔁 自动新开 thread · HANDOFF ${fs.existsSync(handoffFileFor(skey)) ? "已就绪" : "无"}`
      : `↩️ 续接当前 thread · ${String(stt.threadId || "").slice(0, 8)}`
    const last = stt.at ? shanghaiTime(stt.at) : "—"
    const shortKey = skey.length > 18 ? skey.slice(0, 18) + "…" : skey
    const name = convName ? (convName.length > 42 ? convName.slice(0, 42) + "…" : convName) : "—"
    const overflow = tok > lim ? ` · 超出 ${(tok - lim) / 1000 | 0}K` : ""
    return [
      "> **🛰 桥状态**",
      `> - **会话** \`${convClient || "unknown"}\` · \`thread ${String(stt.threadId || "").slice(0, 8)}\` · \`${shortKey}\``,
      `> - **名称** ${name}`,
      `> - **模型** \`${model}\` · key \`…${String(key || "").slice(-4)}\``,
      `> - **本 thread** 用户 ${ut} · 助手 ${assistantTurns} · 工具 ${toolCalls} · 请求 ${stt.count || 0}`,
      `> - **上下文** \`${bar}\` ${(tok / 1000).toFixed(1)}K / ${(lim / 1000).toFixed(0)}K（剩余 ${(remain / 1000).toFixed(1)}K${overflow}）`,
      `> - **判定** ${verdict}`,
      `> - **下一消息** ${next}`,
      `> 最后活跃 ${last}`,
    ].join("\n")
  }
  const effCwd = (() => { try { if (workDir && fs.existsSync(workDir) && fs.statSync(workDir).isDirectory()) return workDir } catch {} return CODEX_HOME })()
  const clientToolGuide = "【工具使用规则】你运行在远程沙箱中，无法直接访问用户电脑的文件或终端。所有文件读取、写入、命令执行必须通过已连接的 ide_tools MCP 工具（名称形如 mcp__ide_tools__* 或 mcp_ide-tools_*）完成，这些工具会在用户本机的客户端里真实执行。禁止声称权限被拒绝或要求用户上传 ZIP；遇到任务直接调用对应的 ide_tools MCP 工具。"
  const clientSys = (proto === "responses" ? contentText(body.instructions) : systemText(body)).trim()
  const sysPrefix = clientSys ? ("System: " + clientSys + "\n\n") : ""

  function handoffMessage(inTok) {
    return `【自动交接】当前会话已接近上下文上限（约 ${Math.round((inTok || 0) / 1000)}K tokens），已按官方规则写入 HANDOFF.md。请直接发送下一条消息（例如：继续），桥会自动新开会话并携带 HANDOFF.md 继续执行；不要手动 /compact。`
  }
  function doForcedHandoff(liveObj, inTok, resp) {
    try { if (!fs.existsSync(handoffFileFor(skey))) writeHandoffFile(body, proto, liveObj.srv.events, skey, tokenLimit) } catch {}
    const stx = loadState()
    stx[skey] = { threadId: liveObj.threadId, name: convName, client: convClient, workdir: convWd, count: liveObj.countStart || 1, responses: resp || 0, assistantTurns: liveObj.assistantTurns || 0, toolCalls: liveObj.toolCalls || 0, userTurns: liveObj.userTurns || 0, inputTokens: inTok || 0, at: Date.now(), needsHandoff: true, handoffDirty: true }
    saveState(stx)
    try { liveObj.srv.close() } catch {}
    liveTurns.delete(skey); pendingToolCalls.delete(skey)
    log("FORCED HANDOFF | inTok", inTok, "| responses", resp)
  }

  // --- 续跑：客户端带 tool_result 回来 ---
  if (live && results.length) {
    userDelta = 0
    await ensureProxy()
    let curSrv = live.srv, curThread = live.threadId, curPending = live.pending
    let curLive = live
    let recStart = loadState()[skey] || { responses: 0, inputTokens: 0, count: 0, assistantTurns: 0, toolCalls: 0, userTurns: 0 }
    let countStart = (recStart.count || 0) + 1
    const inTokNow = currentInputTokens(curSrv.events)
    const respNow = curLive.totalResponses || 0
    let autoContinue = inTokNow >= tokenLimit || respNow >= respLimit || (curLive.countStart || 0) >= MAX_TURNS_PER_THREAD
    if (!autoContinue && curPending.resolveSocket) {
      let text = results.map(r => r.text).join("\n")
      const remindAt = Math.max(120000, Math.round(tokenLimit * 0.82))
      if (inTokNow >= remindAt) { text += "\n\n" + handoffReminder(respLimit, tokenLimit); log("mid-turn handoff reminder appended | inTok", inTokNow, "| remindAt", remindAt) }
      curPending.resolveSocket({ result: { content: [{ type: "text", text }], isError: false } })
      curPending.resolveSocket = null
      log("tool_result -> Codex", curPending.name, "| chars", text.length)
    }
    const preEvents = curSrv.events.slice()
    curSrv.events = []

    async function switchToNewThread(eventsForHandoff) {
      let ho = readWorkspaceHandoff(workDir)
      if (!ho) ho = await buildRealHandoff(fullPrompt, compressModels, skey)
      if (!ho) ho = writeHandoffFile(body, proto, eventsForHandoff, skey, tokenLimit)
      try { curSrv.close() } catch {}
      liveTurns.delete(skey); pendingToolCalls.delete(skey)
      const srv2 = new AppServer(key).start()
      await srv2.request("initialize", { clientInfo: { name: "pirten-codex-bridge", version: "2.0.0" }, protocolVersion: null, capabilities: { experimentalApi: true, requestAttestation: false } }, 30000)
      srv2.notify("initialized", {})
      const t = await srv2.request("thread/start", { cwd: effCwd, approvalPolicy: "on-request", sandbox: "read-only", baseInstructions: clientToolGuide, experimentalRawEvents: true, config: { "mcp_servers.ide_tools.env.AGY_BRIDGE_SESSION": skey } }, 30000)
      const tid = t?.thread?.id
      if (!tid) throw new Error("no thread id")
      const st0 = loadState()
      st0[skey] = { threadId: tid, name: convName, client: convClient, workdir: convWd, count: 1, responses: 0, assistantTurns: 0, toolCalls: 0, userTurns: 0, inputTokens: 0, at: Date.now(), needsHandoff: false, handoffDirty: false }
      saveState(st0)
      srvByThread.set(tid, srv2)
      const p2 = { resolveSocket: null, name: "", arguments: {}, callId: "", notifyTurn: null }
      pendingToolCalls.set(skey, p2)
      const prompt2 = sysPrefix + "以下是已内联的 HANDOFF 内容，请直接按它继续执行（不要重复已完成改动），不要再读取工作区里的 HANDOFF.md 文件；先检查当前工作区状态再继续：\n\n" + ho + "\n\n=== 当前请求 ===\n继续执行未完成的任务"
      curSrv = srv2; curThread = tid; curPending = p2
      curLive = { srv: srv2, threadId: tid, pending: p2, totalResponses: 0, inputTokens: 0, countStart: 1 }
      recStart = { responses: 0, inputTokens: 0, count: 0, assistantTurns: 0, toolCalls: 0, userTurns: 0 }
      countStart = 1
      curSrv.events = []
      log("AUTO-CONTINUE new thread", tid.slice(0, 8), "| handoff chars", ho.length)
      return prompt2
    }

    async function runLoop(onDelta) {
      let doStart = false, prompt = ""
      if (autoContinue) { prompt = await switchToNewThread(preEvents); doStart = true; autoContinue = false }
      for (let guard = 0; guard < 6; guard++) {
        const r = await driveTurn({ srv: curSrv, threadId: curThread, pending: curPending, prompt, doStart, onDelta })
        doStart = false; prompt = ""
        const newCount = countResponses(curSrv.events)
        const newTok = currentInputTokens(curSrv.events)
        curLive.totalResponses = (curLive.totalResponses || recStart.responses || 0) + newCount
        curLive.assistantTurns = (curLive.assistantTurns || recStart.assistantTurns || 0) + countAssistant(curSrv.events)
        curLive.toolCalls = (curLive.toolCalls || recStart.toolCalls || 0) + countToolCalls(curSrv.events)
        curLive.userTurns = (curLive.userTurns || recStart.userTurns || 0)
        curLive.inputTokens = Math.max(curLive.inputTokens || 0, newTok)
        const reaching = curLive.totalResponses >= respLimit || curLive.inputTokens >= tokenLimit || countStart >= MAX_TURNS_PER_THREAD
        const s2 = loadState()
        s2[skey] = { threadId: curThread, name: convName, client: convClient, workdir: convWd, count: countStart, responses: curLive.totalResponses, assistantTurns: curLive.assistantTurns, toolCalls: curLive.toolCalls, userTurns: curLive.userTurns, inputTokens: curLive.inputTokens, at: Date.now(), needsHandoff: reaching, handoffDirty: reaching, ...(recStart.rescue ? { rescue: true } : {}) }
        saveState(s2)
        log(proto, wantStream ? "stream" : "json", "| responses", curLive.totalResponses, "| inTok", curLive.inputTokens, "| chars", collectText(curSrv.events).length, reaching ? "| HANDOFF READY" : "")
        if (r.tool) {
          if (reaching && guard < 5) {
            prompt = await switchToNewThread(curSrv.events)
            doStart = true
            continue
          }
          liveTurns.set(skey, { srv: curSrv, threadId: curThread, pending: curPending, totalResponses: curLive.totalResponses, inputTokens: curLive.inputTokens, countStart })
          return { tool: r.tool, text: r.text, keepSrv: true }
        }
        liveTurns.delete(skey); pendingToolCalls.delete(skey)
        try { curSrv.close() } catch {}
        return { done: true, text: r.text, err: codexError(curSrv.events) }
      }
      throw new Error("too many auto handoffs")
    }

    if (wantStream) {
      const fmt = streamFormat(proto, model), enc = new TextEncoder()
      let keepSrv = false
      return new Response(new ReadableStream({ async start(controller) {
        const put = s => { try { controller.enqueue(enc.encode(s)) } catch {} }
        const ka = setInterval(() => put(": keepalive\n\n"), 15000)
        try {
          for (const h of fmt.head) put(h)
          const r = await runLoop(d => put(fmt.delta(d)))
          if (r.tool) {
            for (const s of fmt.tool(r.tool, r.text)) put(s)
            keepSrv = true
            log("tool_call -> client", r.tool.name, "| turn paused")
          } else {
            if (r.err) put(fmt.err(r.err.message || JSON.stringify(r.err)))
            else { put(fmt.delta("\n\n" + buildStatus())); for (const f of fmt.finish()) put(f) }
          }
        } catch (e) { log("stream error:", e.message); put(fmt.err(e.message)) }
        finally { clearInterval(ka); if (!keepSrv) { try { curSrv.close() } catch {} } try { controller.close() } catch {} }
      }, cancel() { try { curSrv.close() } catch {}; liveTurns.delete(skey); pendingToolCalls.delete(skey) } }), { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" } })
    }
    try {
      const r = await runLoop(null)
      if (r.tool) {
        log("tool_call -> client", r.tool.name, "| turn paused")
        return makeToolCallOutput(proto, r.tool, model, false, r.text)
      }
      let text = r.err ? "" : (r.text + "\n\n" + buildStatus())
      return makeOutput(proto, text, model, false, r.err)
    } catch (e) {
      log("error:", e.message)
      try { curSrv.close() } catch {}
      return jsonError(502, `pirten-codex-main: ${e.message}`)
    }
  }
  if (live && !results.length) {
    // 残留的 live turn，直接清理
    try { live.srv.close() } catch {}
    liveTurns.delete(skey); pendingToolCalls.delete(skey)
  }

  // --- 普通请求 ---
  const st = loadState(); let rec = st[skey]
  const expired = !rec || !rec.at || Date.now() - rec.at >= SESSION_TTL_MS
  const handoffContinuation = Boolean(rec?.needsHandoff)
  const doAutoNew = handoffContinuation || expired
  let ho = ""
  let prompt
  if (handoffContinuation) {
    let fileHandoff = "", fileMtime = 0
    try {
      const hf = handoffFileFor(skey)
      if (fs.existsSync(hf)) { fileHandoff = fs.readFileSync(hf, "utf8"); fileMtime = fs.statSync(hf).mtimeMs }
    } catch {}
    if (workDir) {
      try {
        const f = path.join(workDir, "HANDOFF.md")
        if (fs.existsSync(f)) {
          const w = fs.readFileSync(f, "utf8")
          const mt = fs.statSync(f).mtimeMs
          if (w.trim() && !isFallbackHandoff(w) && (!fileHandoff || isFallbackHandoff(fileHandoff) || mt > fileMtime)) {
            fileHandoff = w; fileMtime = mt
          }
        }
      } catch {}
    }
    const stale = !fileHandoff || isFallbackHandoff(fileHandoff) || rec?.handoffDirty === true || (rec?.at && fileMtime && fileMtime < rec.at - 5000)
    if (stale) {
      log("handoff stale detected", "| dirty", Boolean(rec?.handoffDirty), "| fileMtime", fileMtime, "| lastActive", rec?.at || 0)
      const real = await buildRealHandoff(fullPrompt, compressModels, skey)
      if (real) ho = real.slice(0, 12000)
      else if (!fileHandoff || isFallbackHandoff(fileHandoff)) ho = writeHandoffFile(body, proto, [], skey, tokenLimit)
      else ho = fileHandoff.slice(0, 12000)
    } else {
      ho = fileHandoff.slice(0, 12000)
    }
    if (ho) prompt = sysPrefix + "以下是已内联的 HANDOFF 内容，请直接按它继续执行（不要重复已完成改动），不要再读取工作区里的 HANDOFF.md 文件：\n\n" + ho + "\n\n=== 当前请求 ===\n" + latestPrompt
    else prompt = fullPrompt
    log("auto /new", skey.slice(0, 12), ho ? "| handoff injected" : "| no handoff")
  } else if (rec?.threadId && !expired) {
    // 续跑已有 Codex thread：只发最新一条用户消息，避免把整段历史重复塞进上下文
    prompt = latestPrompt
  } else {
    // 新会话（首次或过期）：历史大就用免费/大上下文模型自动压缩成 HANDOFF
    if (fullPrompt.length > compressChars) {
      log("auto-compress start | history chars", fullPrompt.length)
      const summary = await summarizeHistory(fullPrompt, compressModels)
      if (summary) {
        try { fs.writeFileSync(handoffFileFor(skey), summary, { mode: 0o600 }) } catch (e) { log("handoff write err", e.message) }
        ho = summary
        prompt = sysPrefix + "以下是已内联的 HANDOFF 内容，请直接按它继续执行（不要重复已完成改动），不要再读取工作区里的 HANDOFF.md 文件：\n\n" + summary + "\n\n=== 当前请求 ===\n" + latestPrompt
        log("auto-compress ok | handoff chars", summary.length)
      } else {
        prompt = fullPrompt
        log("auto-compress failed, fallback full history")
      }
    } else {
      prompt = fullPrompt
    }
  }
  const effectiveCwd = effCwd
  const countStart = doAutoNew ? 1 : (rec.count || 0) + 1
  const recStart = doAutoNew ? { responses: 0, inputTokens: 0, assistantTurns: 0, toolCalls: 0, userTurns: 0 } : rec
  recStart.userTurns = (recStart.userTurns || 0) + 1
  userDelta = 0

  const createLocks = new Map()
  async function withCreateLock(fn) {
    const prev = createLocks.get(skey)
    if (prev) { try { await prev } catch {} }
    let release
    const cur = new Promise(r => { release = r })
    createLocks.set(skey, cur)
    try { return await fn() } finally { release(); if (createLocks.get(skey) === cur) createLocks.delete(skey) }
  }
  async function prepare() {
    await ensureProxy()
    const srv = new AppServer(key).start()
    await srv.request("initialize", { clientInfo: { name: "pirten-codex-bridge", version: "2.0.0" }, protocolVersion: null, capabilities: { experimentalApi: true, requestAttestation: false } }, 30000)
    srv.notify("initialized", {})
    let threadId
    const stLive = loadState(); const recLive = stLive[skey]
    if (recLive?.threadId && !recLive.needsHandoff && Date.now() - (recLive.at || 0) < SESSION_TTL_MS) {
      const tryResume = async () => {
        const r = await srv.request("thread/resume", { threadId: recLive.threadId, cwd: effectiveCwd, approvalPolicy: "on-request", sandbox: "read-only", baseInstructions: clientToolGuide, config: { "mcp_servers.ide_tools.env.AGY_BRIDGE_SESSION": skey } }, 30000)
        return r?.thread?.id || recLive.threadId
      }
      try {
        threadId = await tryResume()
      } catch (e) {
        log("resume failed:", e.message)
        if (/active writer|thread-store conflict/i.test(e.message || "")) {
          // 旧进程还占着 writer：关掉它再试一次，尽量复用原会话而不是新开 Pirten 会话
          const old = srvByThread.get(recLive.threadId)
          if (old) { try { old.close() } catch {} }
          await new Promise(r => setTimeout(r, 800))
          try { threadId = await tryResume() } catch (e2) { log("resume retry failed:", e2.message) }
        }
        if (!threadId) { try { const s0 = loadState(); delete s0[skey]; saveState(s0) } catch {} }
      }
    }
    if (!threadId) {
      const t = await srv.request("thread/start", { cwd: effectiveCwd, approvalPolicy: "on-request", sandbox: "read-only", baseInstructions: clientToolGuide, experimentalRawEvents: true, config: { "mcp_servers.ide_tools.env.AGY_BRIDGE_SESSION": skey } }, 30000)
      threadId = t?.thread?.id
      if (!threadId) throw new Error("no thread id")
      // 立即落盘，避免并发请求再开第二个 thread / Pirten 会话
      const st0 = loadState()
      st0[skey] = { threadId, name: convName, client: convClient, workdir: convWd, count: 0, responses: 0, assistantTurns: 0, toolCalls: 0, userTurns: 0, inputTokens: 0, at: Date.now(), needsHandoff: false, handoffDirty: false }
      saveState(st0)
      log("new thread", skey.slice(0, 12), threadId.slice(0, 8))
    }
    srvByThread.set(threadId, srv)
    return { srv, threadId }
  }
  function finishState(srv, threadId, usage) {
    // rawResponse/completed 偶尔缺失（纯文本回复），回退用 item/completed 统计，
    // 避免「助手+工具」轮数一直停着不动。
    const turnResponses = usage.responses.size || countResponses(srv.events)
    const totalResponses = recStart.responses + turnResponses
    const assistantTurns = (recStart.assistantTurns || 0) + countAssistant(srv.events)
    const toolCalls = (recStart.toolCalls || 0) + countToolCalls(srv.events)
    const userTurns = (recStart.userTurns || 0) + (userDelta || 0)
    const inputTokens = Math.max(recStart.inputTokens || 0, usage.inputTokens)
    const reaching = totalResponses >= respLimit || inputTokens >= tokenLimit || countStart >= MAX_TURNS_PER_THREAD
    const s2 = loadState()
    s2[skey] = { threadId, name: convName, client: convClient, workdir: convWd, count: countStart, responses: totalResponses, assistantTurns, toolCalls, userTurns, inputTokens, at: Date.now(), needsHandoff: reaching, handoffDirty: reaching, ...(recStart.rescue ? { rescue: true } : {}) }
    saveState(s2)
    log(proto, wantStream ? "stream" : "json", "| responses", totalResponses, "| inTok", inputTokens, "| chars", collectText(srv.events).length, reaching ? "| HANDOFF READY" : "")
    return { reaching, err: codexError(srv.events) }
  }

  if (wantStream) {
    const fmt = streamFormat(proto, model), enc = new TextEncoder()
    let srv = null, keepSrv = false
    return new Response(new ReadableStream({ async start(controller) {
      const put = s => { try { controller.enqueue(enc.encode(s)) } catch {} }
      const ka = setInterval(() => put(": keepalive\n\n"), 15000)
      try {
        for (const h of fmt.head) put(h)
        const p = await withCreateLock(() => prepare()); srv = p.srv
        const pending = { resolveSocket: null, name: "", arguments: {}, callId: "", notifyTurn: null }
        pendingToolCalls.set(skey, pending)
        srv.events = []
        const r = await driveTurn({ srv, threadId: p.threadId, pending, prompt, doStart: true, onDelta: d => put(fmt.delta(d)) })
        if (r.tool) {
          const liveAssistant = (recStart.assistantTurns || 0) + countAssistant(srv.events)
          const liveTools = (recStart.toolCalls || 0) + countToolCalls(srv.events)
          const liveUserTurns = recStart.userTurns || 0
          const liveObj = { srv, threadId: p.threadId, pending, totalResponses: (recStart.responses || 0) + countResponses(srv.events), inputTokens: Math.max(recStart.inputTokens || 0, currentInputTokens(srv.events)), countStart, assistantTurns: liveAssistant, toolCalls: liveTools, userTurns: liveUserTurns }
          try {
            const stL = loadState()
            stL[skey] = { threadId: p.threadId, name: convName, client: convClient, workdir: convWd, count: countStart, responses: liveObj.totalResponses, assistantTurns: liveAssistant, toolCalls: liveTools, userTurns: liveUserTurns, inputTokens: liveObj.inputTokens, at: Date.now(), needsHandoff: false, handoffDirty: false }
            saveState(stL)
          } catch {}
          if (liveObj.inputTokens >= tokenLimit || liveObj.totalResponses >= respLimit) {
            liveTurns.set(skey, liveObj)
            doForcedHandoff(liveObj, liveObj.inputTokens, liveObj.totalResponses)
            put(fmt.delta(handoffMessage(liveObj.inputTokens)))
            for (const f of fmt.finish()) put(f)
          } else {
            for (const s of fmt.tool(r.tool, r.text)) put(s)
            liveTurns.set(skey, liveObj)
            keepSrv = true
            log("tool_call -> client", r.tool.name, "| turn paused")
          }
        } else {
          const usage = new SessionUsage()
          for (const ev of srv.events) usage.record(ev.method, ev.params)
          const { err } = finishState(srv, p.threadId, usage)
          if (err) put(fmt.err(err.message || JSON.stringify(err)))
          else { put(fmt.delta("\n\n" + buildStatus())); for (const f of fmt.finish()) put(f) }
          if (err && !fmt.head.length) put("data: [DONE]\n\n")
          liveTurns.delete(skey); pendingToolCalls.delete(skey)
        }
      } catch (e) { log("stream error:", e.message); put(fmt.err(e.message)) }
      finally { clearInterval(ka); if (!keepSrv) { try { srv?.close() } catch {} } try { controller.close() } catch {} }
    }, cancel() { try { srv?.close() } catch {}; liveTurns.delete(skey); pendingToolCalls.delete(skey) } }), { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" } })
  }

  // 非流式
  let srv = null
  try {
    const p = await withCreateLock(() => prepare()); srv = p.srv
    const pending = { resolveSocket: null, name: "", arguments: {}, callId: "", notifyTurn: null }
    pendingToolCalls.set(skey, pending)
    srv.events = []
    const r = await driveTurn({ srv, threadId: p.threadId, pending, prompt, doStart: true })
    if (r.tool) {
      const liveAssistant = (recStart.assistantTurns || 0) + countAssistant(srv.events)
      const liveTools = (recStart.toolCalls || 0) + countToolCalls(srv.events)
      const liveUserTurns = recStart.userTurns || 0
      const liveObj = { srv, threadId: p.threadId, pending, totalResponses: (recStart.responses || 0) + countResponses(srv.events), inputTokens: Math.max(recStart.inputTokens || 0, currentInputTokens(srv.events)), countStart, assistantTurns: liveAssistant, toolCalls: liveTools, userTurns: liveUserTurns }
      try {
        const stL = loadState()
        stL[skey] = { threadId: p.threadId, name: convName, client: convClient, workdir: convWd, count: countStart, responses: liveObj.totalResponses, assistantTurns: liveAssistant, toolCalls: liveTools, userTurns: liveUserTurns, inputTokens: liveObj.inputTokens, at: Date.now(), needsHandoff: false, handoffDirty: false }
        saveState(stL)
      } catch {}
      if (liveObj.inputTokens >= tokenLimit || liveObj.totalResponses >= respLimit) {
        liveTurns.set(skey, liveObj)
        doForcedHandoff(liveObj, liveObj.inputTokens, liveObj.totalResponses)
        return makeOutput(proto, handoffMessage(liveObj.inputTokens), model, false, null)
      }
      liveTurns.set(skey, liveObj)
      log("tool_call -> client", r.tool.name, "| turn paused")
      return makeToolCallOutput(proto, r.tool, model, false, r.text)
    }
    const usage = new SessionUsage()
    for (const ev of srv.events) usage.record(ev.method, ev.params)
    const { reaching, err } = finishState(srv, p.threadId, usage)
    let text = err ? "" : r.text
    if (!err) text += "\n\n" + buildStatus()
    liveTurns.delete(skey); pendingToolCalls.delete(skey)
    try { srv.close() } catch {}
    return makeOutput(proto, text, model, false, err)
  } catch (e) {
    log("error:", e.message)
    try { srv?.close() } catch {}
    return jsonError(502, `pirten-codex-main: ${e.message}`)
  }
}

function readExistingPirtenKeys() {
  try {
    const all = JSON.parse(fs.readFileSync("/config/magpie/plugin-auth.json", "utf8"))
    return new Set(Object.entries(all).filter(([k]) => k.startsWith(PROVIDER_ID)).map(([, v]) => v?.key).filter(Boolean))
  } catch { return new Set() }
}
function pickPirtenKey(keys) {
  const existing = readExistingPirtenKeys()
  const hit = keys.find(k => existing.has(k.key))
  if (hit) return hit
  const openai = keys.find(k => /openai|codex|gpt|通用/i.test(k.name || "") && !/gemini/i.test(k.name || ""))
  return openai || keys[0]
}

const PIRTEN_ACCOUNT_SCRIPT = path.join(PLUGIN_DIR, "pirten_account.py")
function runPirtenScript(payload) {
  return new Promise((resolve) => {
    const py = process.env.PIRTEN_PYTHON || "python3"
    const env = { ...process.env }
    const lib = process.env.PIRTEN_PYTHONPATH || path.join(HOME_DIR, "pirten-pylibs")
    if (fs.existsSync(lib)) env.PYTHONPATH = lib + (env.PYTHONPATH ? ":" + env.PYTHONPATH : "")
    let child
    try {
      child = spawn(py, [PIRTEN_ACCOUNT_SCRIPT], { env, stdio: ["pipe", "pipe", "pipe"] })
    } catch (e) { resolve({ ok: false, error: e.message }); return }
    let out = "", err = ""
    const timer = setTimeout(() => { try { child.kill() } catch {} ; resolve({ ok: false, error: "脚本超时" }) }, 45000)
    child.stdout.on("data", d => { out += d })
    child.stderr.on("data", d => { err += d })
    child.on("error", e => { clearTimeout(timer); resolve({ ok: false, error: e.message }) })
    child.on("close", () => {
      clearTimeout(timer)
      const line = out.trim().split("\n").filter(Boolean).pop() || ""
      try { resolve(JSON.parse(line)) }
      catch { resolve({ ok: false, error: "脚本无输出" + (err ? ": " + err.slice(0, 200) : "") }) }
    })
    child.stdin.end(JSON.stringify(payload))
  })
}

function runPirtenAccountLogin(args) { return runPirtenScript(args) }

const DASHBOARD_FILE = path.join(PLUGIN_DIR, "panel", "data.js")
function writeDashboard(obj) {
  try {
    fs.mkdirSync(path.dirname(DASHBOARD_FILE), { recursive: true })
    fs.writeFileSync(DASHBOARD_FILE, "window.__PIRTEN_DASHBOARD__ = " + JSON.stringify(obj) + ";\n")
  } catch (e) { log("dashboard write err", e.message) }
}
async function refreshDashboard(opts = {}) {
  const optToken = String(opts.dashboard_auth_token || "").trim()
  const optUa = String(opts.dashboard_user_agent || "").trim()
  const jobs = []
  if (optToken) jobs.push({ id: "dashboard", token: optToken, ua: optUa })
  try {
    const all = JSON.parse(fs.readFileSync("/config/magpie/plugin-auth.json", "utf8"))
    for (const [id, v] of Object.entries(all)) {
      if (!id.startsWith(PROVIDER_ID)) continue
      const md = v?.metadata || {}
      const tok = String(md.pirten_access_token || "").trim()
      if (tok) jobs.push({ id, token: tok, ua: String(md.pirten_user_agent || optUa || "").trim() })
    }
  } catch {}
  // dedupe by token
  const seen = new Set()
  const uniq = jobs.filter(j => { if (!j.token || seen.has(j.token)) return false; seen.add(j.token); return true })
  if (!uniq.length) { writeDashboard({ ok: false, error: "未配置账号 Token，请在供应商页用 Token 登录，或在看板填写 auth_token" }); return }
  const accounts = []
  const errors = []
  for (const j of uniq) {
    const r = await runPirtenScript({ dashboard: true, auth_token: j.token, user_agent: j.ua })
    if (r && r.ok) accounts.push({ ...r, account_key: j.id })
    else errors.push({ id: j.id, error: (r && r.error) || "读取失败" })
  }
  if (accounts.length) {
    writeDashboard({ ok: true, accounts, errors, fetched_at: Date.now() })
    log("dashboard refreshed | accounts", accounts.length, "| errors", errors.length)
  } else {
    writeDashboard({ ok: false, error: errors.map(e => e.error).join("; ") || "看板刷新失败", errors })
  }
}

const PirtenCodexBridgePlugin = async ({ magpie } = {}, pkgOptions = {}) => {
  const opts = pkgOptions && typeof pkgOptions === "object" ? pkgOptions : {}
  log("compress_model option:", typeof opts.compress_model === "string" && opts.compress_model.trim() ? opts.compress_model.trim() : "(default fallback)")
  try { refreshDashboard(opts).catch(() => {}) } catch {}
  try {
    const dwatch = setInterval(() => { refreshDashboard(opts).catch(() => {}) }, 5 * 60 * 1000)
    dwatch.unref?.()
  } catch {}
  try {
    const watch = setInterval(() => { ensureProxy().catch(() => {}) }, 60000)
    watch.unref?.()
  } catch {}

  return {
  auth: {
    provider: PROVIDER_ID,
    methods: [{
      type: "api", label: "Pirten 账号 Token 登录（auth_token / refresh_token，自动取 API Key）",
      prompts: [
        { type: "password", key: "auth_token", message: "粘贴浏览器 localStorage 的 auth_token（eyJ… 开头；可留空，只填 refresh_token 也行）", placeholder: "eyJ…" },
        { type: "text", key: "user_agent", message: "粘贴浏览器 navigator.userAgent（会话绑定需要，必须与登录浏览器一致）", placeholder: "Mozilla/5.0 ..." },
        { type: "password", key: "refresh_token", message: "粘贴 refresh_token（rt_… 开头；可留空，用于刷新 auth_token）", placeholder: "rt_…（可留空）" },
      ],
      async authorize(values = {}) {
        const auth_token = String(values.auth_token || "").trim()
        const refresh_token = String(values.refresh_token || "").trim()
        const user_agent = String(values.user_agent || "").trim()
        if (!auth_token && !refresh_token) return { type: "failed", error: "请至少填写 auth_token 或 refresh_token" }
        const r = await runPirtenAccountLogin({ auth_token, refresh_token, user_agent })
        if (!r || !r.ok) return { type: "failed", error: (r && r.error) || "Token 登录失败" }
        const keys = Array.isArray(r.keys) ? r.keys : []
        if (!keys.length) return { type: "failed", error: "该账号没有可用的 API Key" }
        const chosen = pickPirtenKey(keys)
        log("token login ok | key …" + chosen.tail + " | usable", keys.length)
        const metadata = {}
        if (r.refresh_token) metadata.pirten_refresh_token = r.refresh_token
        if (user_agent) metadata.pirten_user_agent = user_agent
        if (auth_token) metadata.pirten_access_token = auth_token
        if (r.user && r.user.email) { metadata.email = r.user.email; metadata.pirten_email = r.user.email }
        setTimeout(() => { refreshDashboard(opts).catch(() => {}) }, 1500)
        return { type: "success", key: chosen.key, metadata }
      },
    }, {
      type: "api", label: "Pirten 账号登录（邮箱+密码，自动取 API Key）",
      prompts: [
        { type: "text", key: "email", message: "Pirten 账号邮箱", placeholder: "you@example.com" },
        { type: "password", key: "password", message: "Pirten 账号密码（只用于本次登录，不会保存）", placeholder: "密码" },
        { type: "password", key: "totp_code", message: "两步验证码（未开启 2FA 可留空）", placeholder: "可留空" },
      ],
      async authorize(values = {}) {
        const email = String(values.email || "").trim()
        const password = String(values.password || "")
        const totp_code = String(values.totp_code || "").trim()
        if (!email || !password) return { type: "failed", error: "请填写邮箱和密码" }
        const r = await runPirtenAccountLogin({ email, password, totp_code })
        if (!r || !r.ok) return { type: "failed", error: (r && r.error) || "登录失败" }
        const keys = Array.isArray(r.keys) ? r.keys : []
        if (!keys.length) return { type: "failed", error: "该账号没有可用的 API Key" }
        const chosen = pickPirtenKey(keys)
        log("account login ok | key …" + chosen.tail + " | usable", keys.length)
        const metadata = {}
        if (r.refresh_token) metadata.pirten_refresh_token = r.refresh_token
        if (r.user && r.user.email) { metadata.email = r.user.email; metadata.pirten_email = r.user.email }
        return { type: "success", key: chosen.key, metadata }
      },
    }, {
      type: "api", label: "Pirten API Key（Codex CLI）",
      prompts: [
        { type: "password", key: "apiKey", message: "粘贴 Pirten API Key", placeholder: "sk-…" },
      ],
      async authorize(values = {}) {
        const key = String(values.apiKey || "").trim()
        if (!key) return { type: "failed", error: "请填写 Pirten API Key" }
        return { type: "success", key }
      },
    }],
    loader: async (getAuth) => {
      const auth = typeof getAuth === "function" ? await getAuth() : getAuth
      const getOption = (k) => {
        if (Object.prototype.hasOwnProperty.call(opts, k)) return opts[k]
        try { return magpie?.option?.(PROVIDER_ID, k) } catch { return undefined }
      }
      return { baseURL: "codex://local", apiKey: "codex", fetch: (fi, init) => handleFetch(fi, init, auth?.key, getOption) }
    },
  },
  provider: {
    id: PROVIDER_ID, npm: "@ai-sdk/openai", localModels: true,
    models: async () => ({ [MODEL]: { name: "Pirten GPT-6.3 Astra (Codex CLI)", context: 922000, output: 128000 } }),
  },
  }
}
export default { id: PROVIDER_ID, server: PirtenCodexBridgePlugin }
