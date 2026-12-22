// The Agent panel's Chat tab: each message runs one headless agent turn —
// Claude Code (`claude -p`) or OpenAI Codex (`codex exec`) — connected to this
// app's `weftcut` binary over MCP, so the agent edits the open project like any
// other MCP client and its calls land in the Activity tab. A turn resumes the
// previous one's session of the same engine.
//
// Electron-free (paths ride in as arguments): `electron` cannot load under the
// unit runner.
import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { SERVER_NAME, stdioEntry } from '../../shared/agentHosts'
import { AGENT_CHAT_ENGINES, type AgentChatEngine, type AgentChatEvent, type AgentChatTurnEvent } from '../../shared/agent-chat'

const INSTRUCTIONS = [
  'You are the editing assistant inside WeftCut, the video editor the user has open; they watch your edits land live.',
  `Edit the open project only through the ${SERVER_NAME} MCP tools, following their server instructions. Do not run shell commands or edit files.`,
  'When the user says "here", "this", "the selection" or "this part", read project://playhead first (read_project view "playhead" if resources are unavailable): it holds the composition, playhead, marked range and selected layers.',
  'Answer in the user\'s language, briefly: say what you changed.',
].join(' ')

/** What to run: an executable and the arguments that come before the turn's. */
export interface Launch { command: string; args: string[] }

export interface Lookup {
  env: NodeJS.ProcessEnv
  platform: NodeJS.Platform
  home: string
  exists: (file: string) => boolean
}

/// The first of `names` in a PATH directory, then in the native installers'
/// `~/.local/bin`.
function onPath(names: string[], { env, home, exists }: Lookup): string | null {
  const dirs = [...(env.PATH ?? env.Path ?? '').split(path.delimiter), path.join(home, '.local', 'bin')]
  for (const dir of dirs) {
    if (!dir) continue
    for (const name of names) {
      const candidate = path.join(dir, name)
      if (exists(candidate)) return candidate
    }
  }
  return null
}

const TOOL_PREFIX = `mcp__${SERVER_NAME}__`

/** One stream-json line of `claude -p --output-format stream-json`. */
export function parseClaudeLine(line: string): AgentChatEvent[] {
  let msg: any
  try { msg = JSON.parse(line) } catch { return [] }
  if (msg === null || typeof msg !== 'object') return []
  if (msg.type === 'system' && msg.subtype === 'init' && typeof msg.session_id === 'string')
    return [{ kind: 'session', session_id: msg.session_id }]
  const content: unknown[] = Array.isArray(msg.message?.content) ? msg.message.content : []
  if (msg.type === 'assistant') {
    return content.flatMap((c: any): AgentChatEvent[] =>
      c?.type === 'text' && typeof c.text === 'string' && c.text.trim() ? [{ kind: 'text', text: c.text }]
        : c?.type === 'tool_use' ? [{ kind: 'tool', id: String(c.id), name: String(c.name).replace(TOOL_PREFIX, '') }] : [])
  }
  if (msg.type === 'user') {
    return content.flatMap((c: any): AgentChatEvent[] =>
      c?.type === 'tool_result' ? [{ kind: 'tool_done', id: String(c.tool_use_id), is_error: c.is_error === true }] : [])
  }
  if (msg.type === 'result') {
    const isError = msg.is_error === true || msg.subtype !== 'success'
    const result = typeof msg.result === 'string' ? msg.result : Array.isArray(msg.errors) ? msg.errors.join('\n') : String(msg.subtype ?? '')
    return [{ kind: 'done', is_error: isError, result }]
  }
  return []
}

/** One JSONL line of `codex exec --json`. Its `error` lines are not ends: Codex
 *  also reports retries there; a turn ends on `turn.completed` / `turn.failed`
 *  or when the process exits. */
export function parseCodexLine(line: string): AgentChatEvent[] {
  let msg: any
  try { msg = JSON.parse(line) } catch { return [] }
  if (msg === null || typeof msg !== 'object') return []
  const item = msg.item
  switch (msg.type) {
    case 'thread.started': return typeof msg.thread_id === 'string' ? [{ kind: 'session', session_id: msg.thread_id }] : []
    case 'item.started': return item?.type === 'mcp_tool_call' ? [{ kind: 'tool', id: String(item.id), name: String(item.tool) }] : []
    case 'item.completed':
      if (item?.type === 'agent_message' && typeof item.text === 'string' && item.text.trim()) return [{ kind: 'text', text: item.text }]
      if (item?.type === 'mcp_tool_call') return [{ kind: 'tool_done', id: String(item.id), is_error: item.status === 'failed' || item.error != null }]
      return []
    case 'turn.completed': return [{ kind: 'done', is_error: false, result: '' }]
    case 'turn.failed': return [{ kind: 'done', is_error: true, result: String(msg.error?.message ?? 'Codex failed') }]
  }
  return []
}

interface Engine {
  find: (lookup: Lookup) => Launch | null
  missing: string
  args: (opts: { cliPath: string; workDir: string; session: string | null }) => string[]
  parse: (line: string) => AgentChatEvent[]
}

/** A TOML string: a JSON string is one, escapes included. */
const toml = (s: string) => JSON.stringify(s)

export const ENGINES: Record<AgentChatEngine, Engine> = {
  claude: {
    // An npm install's `claude.cmd` is not taken: it needs a shell, and the
    // instructions would then pass through cmd.exe quoting.
    find: (l) => { const exe = onPath([l.platform === 'win32' ? 'claude.exe' : 'claude'], l); return exe ? { command: exe, args: [] } : null },
    missing: 'Claude Code was not found. Install it (https://claude.com/claude-code), then sign in once with `claude` in a terminal.',
    args: ({ cliPath, workDir, session }) => {
      const config = path.join(workDir, 'mcp.json')
      fs.writeFileSync(config, JSON.stringify({ mcpServers: { [SERVER_NAME]: stdioEntry(cliPath) } }))
      return ['-p', '--output-format', 'stream-json', '--verbose',
        '--mcp-config', config, '--strict-mcp-config',
        // Not the user's own Claude Code settings: their hooks, plugins and
        // output styles are for coding sessions, not this panel.
        '--setting-sources', 'project,local',
        // Only WeftCut's tools: no shell, no file edits, no web.
        '--tools', '', '--allowedTools', `mcp__${SERVER_NAME}`,
        '--append-system-prompt', INSTRUCTIONS,
        ...(session ? ['--resume', session] : [])]
    },
    parse: parseClaudeLine,
  },
  codex: {
    find: (l) => {
      if (l.platform !== 'win32') { const exe = onPath(['codex'], l); return exe ? { command: exe, args: [] } : null }
      const exe = onPath(['codex.exe'], l)
      if (exe) return { command: exe, args: [] }
      // The npm install's `codex.cmd` runs this script with node; running it
      // the same way here needs no shell.
      const cmd = onPath(['codex.cmd'], l)
      const node = onPath(['node.exe'], l)
      const script = cmd && path.join(path.dirname(cmd), 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
      return script && node && l.exists(script) ? { command: node, args: [script] } : null
    },
    missing: 'Codex was not found. Install it with `npm install -g @openai/codex`, then sign in once with `codex login` in a terminal.',
    args: ({ cliPath, workDir, session }) => {
      // Codex reads its instructions from AGENTS.md in the directory it runs in.
      fs.writeFileSync(path.join(workDir, 'AGENTS.md'), `${INSTRUCTIONS}\n`)
      const entry = stdioEntry(cliPath)
      return ['exec', '--json', '--skip-git-repo-check',
        // A read-only sandbox for its own shell; the MCP server is WeftCut's.
        '--sandbox', 'read-only', '-c', 'approval_policy="never"',
        '-c', `mcp_servers.${SERVER_NAME}.command=${toml(entry.command)}`,
        '-c', `mcp_servers.${SERVER_NAME}.args=[${entry.args.map(toml).join(',')}]`,
        ...(session ? ['resume', session] : []), '-']
    },
    parse: parseCodexLine,
  },
}

export interface AgentChat {
  /** Start a turn; refused while one runs. */
  send(args: { engine: unknown; prompt: unknown; session_id: unknown }): { turn: number }
  /** Stop the running turn, if any. */
  stop(): void
}

export function createAgentChat(opts: {
  /// The `weftcut` binary (`installCli`); null when this build has none.
  cliPath: string | null
  /// Each engine runs in its own folder below: both key resumable sessions by
  /// directory, and Codex reads its instructions from there.
  workRoot: string
  emit: (event: AgentChatTurnEvent) => void
  lookup?: Lookup
  spawn?: typeof nodeSpawn
}): AgentChat {
  const spawn = opts.spawn ?? nodeSpawn
  const lookup = opts.lookup ?? { env: process.env, platform: process.platform, home: os.homedir(), exists: fs.existsSync }
  let turn = 0
  let child: ChildProcessWithoutNullStreams | null = null

  return {
    send({ engine: name, prompt, session_id }) {
      if (!(AGENT_CHAT_ENGINES as readonly unknown[]).includes(name)) throw new Error(`engine must be one of ${AGENT_CHAT_ENGINES.join(', ')}`)
      if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('The message is empty')
      if (session_id !== null && typeof session_id !== 'string') throw new Error('session_id must be a string or null')
      if (child) throw new Error('The assistant is still answering; stop it or wait')
      if (!opts.cliPath) throw new Error('This build has no weftcut binary for the assistant to connect through (npm run build:cli)')
      const engine = ENGINES[name as AgentChatEngine]
      const launch = engine.find(lookup)
      if (!launch) throw new Error(engine.missing)
      const workDir = path.join(opts.workRoot, name as string)
      fs.mkdirSync(workDir, { recursive: true })
      const args = [...launch.args, ...engine.args({ cliPath: opts.cliPath, workDir, session: session_id })]
      const id = ++turn
      const proc = spawn(launch.command, args, { cwd: workDir, windowsHide: true, stdio: 'pipe' })
      child = proc
      let ended = false
      let stderr = ''
      let pending = ''
      const emit = (e: AgentChatEvent) => { if (e.kind === 'done') ended = true; opts.emit({ ...e, turn: id }) }
      proc.stdout.setEncoding('utf8')
      proc.stdout.on('data', (chunk: string) => {
        pending += chunk
        const lines = pending.split('\n')
        pending = lines.pop() ?? ''
        for (const line of lines) if (line.trim() && !ended) engine.parse(line).forEach(emit)
      })
      proc.stderr.setEncoding('utf8')
      proc.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-2000) })
      const finish = (why: string) => {
        if (child === proc) child = null
        if (pending.trim() && !ended) engine.parse(pending).forEach(emit)
        pending = ''
        if (!ended) emit({ kind: 'done', is_error: true, result: stderr.trim() || why })
      }
      proc.on('error', (e) => finish(e.message))
      proc.on('close', (code, signal) => finish(signal ? `Stopped (${signal})` : `The assistant exited with code ${code}`))
      // The prompt goes on stdin: an argument would cross the Windows command
      // line's quoting and length limit.
      proc.stdin.on('error', () => {})
      proc.stdin.end(prompt)
      return { turn: id }
    },
    stop() {
      child?.kill()
    },
  }
}
