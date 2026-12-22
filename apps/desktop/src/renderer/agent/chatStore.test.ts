import { beforeEach, describe, expect, it } from 'vitest'
import { receiveAgentChatEvent, setAgentChatEngine, useAgentChat } from './chatStore'

beforeEach(() => useAgentChat.setState({ messages: [], engine: 'claude', sessionId: null, running: true, finished: 0, draft: '' }))

describe('receiveAgentChatEvent', () => {
  it('builds the conversation and keeps the session for the next turn', () => {
    receiveAgentChatEvent({ turn: 1, kind: 'session', session_id: 's1' })
    receiveAgentChatEvent({ turn: 1, kind: 'tool', id: 't1', name: 'split_layer' })
    receiveAgentChatEvent({ turn: 1, kind: 'tool_done', id: 't1', is_error: false })
    receiveAgentChatEvent({ turn: 1, kind: 'text', text: 'Coupé.' })
    receiveAgentChatEvent({ turn: 1, kind: 'done', is_error: false, result: 'Coupé.' })
    const s = useAgentChat.getState()
    expect(s.sessionId).toBe('s1')
    expect(s.running).toBe(false)
    expect(s.messages.map(m => m.role === 'tool' ? `tool:${m.state}` : `${m.role}:${m.text}`)).toEqual(['tool:done', 'agent:Coupé.'])
  })

  it('shows a failed turn and drops what an ended turn sends after', () => {
    receiveAgentChatEvent({ turn: 1, kind: 'done', is_error: true, result: 'Not logged in' })
    receiveAgentChatEvent({ turn: 1, kind: 'text', text: 'late' })
    const s = useAgentChat.getState()
    expect(s.running).toBe(false)
    expect(s.messages).toMatchObject([{ role: 'error', text: 'Not logged in' }])
  })
})

describe('setAgentChatEngine', () => {
  it('starts a new session for the other engine, and waits while a turn runs', () => {
    useAgentChat.setState({ sessionId: 's1' })
    setAgentChatEngine('codex')
    expect(useAgentChat.getState()).toMatchObject({ engine: 'claude', sessionId: 's1' })
    useAgentChat.setState({ running: false })
    setAgentChatEngine('codex')
    expect(useAgentChat.getState()).toMatchObject({ engine: 'codex', sessionId: null })
  })
})
