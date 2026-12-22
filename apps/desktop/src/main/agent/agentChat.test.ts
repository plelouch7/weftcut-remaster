import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import type { AgentChatTurnEvent } from '../../shared/agent-chat'
import { createAgentChat, ENGINES, parseClaudeLine, parseCodexLine, type Lookup } from './agentChat'

const line = (v: unknown) => JSON.stringify(v)

describe('parseClaudeLine', () => {
  it('reads the session, text, tool calls by WeftCut name, and the result', () => {
    expect(parseClaudeLine(line({ type: 'system', subtype: 'init', session_id: 's1' }))).toEqual([{ kind: 'session', session_id: 's1' }])
    expect(parseClaudeLine(line({ type: 'assistant', message: { content: [
      { type: 'text', text: 'Je coupe.' }, { type: 'tool_use', id: 't1', name: 'mcp__weftcut__split_layer', input: {} }] } })))
      .toEqual([{ kind: 'text', text: 'Je coupe.' }, { kind: 'tool', id: 't1', name: 'split_layer' }])
    expect(parseClaudeLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true }] } })))
      .toEqual([{ kind: 'tool_done', id: 't1', is_error: true }])
    expect(parseClaudeLine(line({ type: 'result', subtype: 'success', is_error: false, result: 'Fait.' })))
      .toEqual([{ kind: 'done', is_error: false, result: 'Fait.' }])
  })

  it('reports a run that did not succeed as an error', () => {
    expect(parseClaudeLine(line({ type: 'result', subtype: 'error_max_turns', is_error: false })))
      .toEqual([{ kind: 'done', is_error: true, result: 'error_max_turns' }])
  })

  it('ignores hook lines, blank text and lines that are not JSON', () => {
    expect(parseClaudeLine(line({ type: 'system', subtype: 'hook_started', session_id: 's1' }))).toEqual([])
    expect(parseClaudeLine(line({ type: 'assistant', message: { content: [{ type: 'text', text: '  ' }] } }))).toEqual([])
    expect(parseClaudeLine('not json')).toEqual([])
  })
})

describe('parseCodexLine', () => {
  it('reads the thread, MCP calls, messages and the end of the turn', () => {
    expect(parseCodexLine(line({ type: 'thread.started', thread_id: 'th1' }))).toEqual([{ kind: 'session', session_id: 'th1' }])
    expect(parseCodexLine(line({ type: 'item.started', item: { id: 'i1', type: 'mcp_tool_call', server: 'weftcut', tool: 'split_layer', status: 'in_progress' } })))
      .toEqual([{ kind: 'tool', id: 'i1', name: 'split_layer' }])
    expect(parseCodexLine(line({ type: 'item.completed', item: { id: 'i1', type: 'mcp_tool_call', tool: 'split_layer', status: 'failed' } })))
      .toEqual([{ kind: 'tool_done', id: 'i1', is_error: true }])
    expect(parseCodexLine(line({ type: 'item.completed', item: { id: 'i2', type: 'agent_message', text: 'Coupé.' } })))
      .toEqual([{ kind: 'text', text: 'Coupé.' }])
    expect(parseCodexLine(line({ type: 'turn.completed', usage: {} }))).toEqual([{ kind: 'done', is_error: false, result: '' }])
    expect(parseCodexLine(line({ type: 'turn.failed', error: { message: 'quota' } }))).toEqual([{ kind: 'done', is_error: true, result: 'quota' }])
  })

  it('does not end the turn on an error line: Codex reports retries there', () => {
    expect(parseCodexLine(line({ type: 'error', message: 'Reconnecting... 1/5' }))).toEqual([])
    expect(parseCodexLine(line({ type: 'item.completed', item: { type: 'reasoning', text: 'thinking' } }))).toEqual([])
  })
})

const lookup = (files: string[], PATH = 'p'): Lookup => ({ env: { PATH }, platform: 'win32', home: 'h', exists: (f) => files.includes(f) })

describe('finding an engine', () => {
  it('takes claude from PATH first, then the native installer folder', () => {
    const onPath = path.join('p', 'claude.exe'), installed = path.join('h', '.local', 'bin', 'claude.exe')
    expect(ENGINES.claude.find(lookup([onPath, installed]))).toEqual({ command: onPath, args: [] })
    expect(ENGINES.claude.find(lookup([installed]))).toEqual({ command: installed, args: [] })
    expect(ENGINES.claude.find(lookup([]))).toBeNull()
  })

  it('runs an npm install of codex through node, without a shell', () => {
    const cmd = path.join('npm', 'codex.cmd'), node = path.join('nodejs', 'node.exe')
    const script = path.join('npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
    const PATH = ['npm', 'nodejs'].join(path.delimiter)
    expect(ENGINES.codex.find(lookup([cmd, node, script], PATH))).toEqual({ command: node, args: [script] })
    expect(ENGINES.codex.find(lookup([cmd, node], PATH))).toBeNull()
  })
})

function fakeProcess() {
  const proc = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), killed: false,
    kill() { proc.killed = true; proc.emit('close', null, 'SIGTERM'); return true },
  })
  return proc
}

function harness() {
  const events: AgentChatTurnEvent[] = []
  const calls: { command: string; args: string[]; cwd: string; proc: ReturnType<typeof fakeProcess> }[] = []
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-'))
  const claude = path.join('p', 'claude.exe'), codex = path.join('p', 'codex.exe')
  const chat = createAgentChat({
    cliPath: path.join('cli', 'weftcut.exe'), workRoot, emit: (e) => events.push(e), lookup: lookup([claude, codex]),
    spawn: ((command: string, args: string[], o: { cwd: string }) => { const proc = fakeProcess(); calls.push({ command, args, cwd: o.cwd, proc }); return proc }) as never,
  })
  return { chat, events, calls, workRoot }
}

describe('createAgentChat', () => {
  it('runs a Claude turn with only the weftcut server and streams its events', async () => {
    const { chat, events, calls, workRoot } = harness()
    chat.send({ engine: 'claude', prompt: 'coupe ici', session_id: null })
    const { args, proc, cwd } = calls[0]
    expect(String(proc.stdin.read())).toBe('coupe ici')
    expect(args).toContain('--strict-mcp-config')
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('mcp__weftcut')
    expect(args).not.toContain('--resume')
    expect(JSON.parse(fs.readFileSync(path.join(workRoot, 'claude', 'mcp.json'), 'utf8')).mcpServers).toHaveProperty('weftcut')
    expect(cwd).toBe(path.join(workRoot, 'claude'))
    // A line split across chunks is read once whole.
    const init = line({ type: 'system', subtype: 'init', session_id: 's1' })
    proc.stdout.write(init.slice(0, 10))
    proc.stdout.write(`${init.slice(10)}\n${line({ type: 'result', subtype: 'success', result: 'Fait.' })}\n`)
    await new Promise((r) => setImmediate(r))
    proc.emit('close', 0, null)
    expect(events).toEqual([{ turn: 1, kind: 'session', session_id: 's1' }, { turn: 1, kind: 'done', is_error: false, result: 'Fait.' }])
  })

  it('runs a Codex turn with the weftcut server and its instructions beside it', () => {
    const { chat, calls, workRoot } = harness()
    chat.send({ engine: 'codex', prompt: 'a', session_id: 'th1' })
    const { args, cwd } = calls[0]
    expect(args.slice(0, 2)).toEqual(['exec', '--json'])
    expect(args).toContain(`mcp_servers.weftcut.command=${JSON.stringify(path.join('cli', 'weftcut.exe'))}`)
    expect(args).toContain('mcp_servers.weftcut.args=["mcp"]')
    expect(args.slice(-3)).toEqual(['resume', 'th1', '-'])
    expect(cwd).toBe(path.join(workRoot, 'codex'))
    expect(fs.readFileSync(path.join(cwd, 'AGENTS.md'), 'utf8')).toMatch(/weftcut MCP tools/)
  })

  it('refuses an unknown engine, a missing one, and a second turn while one runs', () => {
    const { chat, calls } = harness()
    expect(() => chat.send({ engine: 'gpt', prompt: 'a', session_id: null })).toThrow(/engine must be/)
    chat.send({ engine: 'claude', prompt: 'a', session_id: 's1' })
    expect(calls[0].args.slice(-2)).toEqual(['--resume', 's1'])
    expect(() => chat.send({ engine: 'codex', prompt: 'b', session_id: null })).toThrow(/still answering/)
    calls[0].proc.emit('close', 0, null)
    expect(chat.send({ engine: 'claude', prompt: 'b', session_id: 's1' }).turn).toBe(2)
    const none = createAgentChat({ cliPath: 'cli', workRoot: os.tmpdir(), emit: () => {}, lookup: lookup([]) })
    expect(() => none.send({ engine: 'codex', prompt: 'a', session_id: null })).toThrow(/npm install -g @openai\/codex/)
  })

  it('ends a turn that exits without a result as a failure carrying stderr', () => {
    const { chat, events, calls } = harness()
    chat.send({ engine: 'codex', prompt: 'a', session_id: null })
    calls[0].proc.stderr.emit('data', 'Not logged in')
    calls[0].proc.emit('close', 1, null)
    expect(events).toEqual([{ turn: 1, kind: 'done', is_error: true, result: 'Not logged in' }])
  })

  it('stop ends the running turn', () => {
    const { chat, events, calls } = harness()
    chat.send({ engine: 'claude', prompt: 'a', session_id: null })
    chat.stop()
    expect(calls[0].proc.killed).toBe(true)
    expect(events.at(-1)).toMatchObject({ kind: 'done', is_error: true })
  })
})
