// Codex PreToolUse hook: deny built-in tools, allow MCP tools (ide_tools).
import fs from "node:fs"
let raw = ""
try { raw = fs.readFileSync(0, "utf8") } catch {}
let input = {}
try { input = JSON.parse(raw || "{}") } catch {}
const name = String(input.tool_name ?? input.tool ?? input.payload?.tool_name ?? "")
// Built-in Codex tools to deny explicitly
const builtin = /^(read_file|view_file|exec_command|write_stdin|apply_patch|update_plan|functions\.|shell|container_exec|search|list_dir|grep_files|read|write|edit|bash)/i
const isMcp = /mcp|ide[_-]tools/i.test(name)
const allow = isMcp && !builtin.test(name)
const out = allow
  ? { decision: "allow" }
  : { decision: "deny", reason: "远程沙箱仅允许 ide_tools MCP 工具；请使用 mcp__ide_tools__* 在用户本机执行" }
process.stdout.write(JSON.stringify(out) + "\n")
