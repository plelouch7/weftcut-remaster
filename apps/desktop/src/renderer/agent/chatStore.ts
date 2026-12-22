import { create } from 'zustand'
import { listen } from '@/bridge/events'
import { invoke } from '@/bridge/ipc'
import { AGENT_CHAT_EVENT, AGENT_CHAT_SEND, AGENT_CHAT_STOP, type AgentChatEngine, type AgentChatTurnEvent } from '../../shared/agent-chat'

export type ChatMessage =
  | { id: string; role: 'user' | 'error'; text: string }
  | { id: string; role: 'agent'; engine: AgentChatEngine; text: string }
  | { id: string; role: 'tool'; name: string; state: 'running' | 'done' | 'error' }

interface ChatState {
  messages: ChatMessage[]
  /** Who answers the next message. */
  engine: AgentChatEngine
  /** The engine's session the next message resumes; null starts a new one. */
  sessionId: string | null
  running: boolean
  /** The last turn that ended: events of it or an earlier one are stale. */
  finished: number
  draft: string
}

/** Runtime-only, like the rest of the Agent panel: gone when the app quits. */
export const useAgentChat = create<ChatState>(() => ({ messages: [], engine: 'claude', sessionId: null, running: false, finished: 0, draft: '' }))

let nextId = 0
const id = () => `m${++nextId}`

/** Fold one main-process event into the conversation. Keyed by turn rather
 *  than by the send's answer: a turn that fails to start can end before
 *  that answer arrives. */
export function receiveAgentChatEvent(e: AgentChatTurnEvent): void {
  useAgentChat.setState((s) => {
    if (e.turn <= s.finished) return s
    switch (e.kind) {
      case 'session': return { sessionId: e.session_id }
      case 'text': return { messages: [...s.messages, { id: id(), role: 'agent', engine: s.engine, text: e.text }] }
      case 'tool': return { messages: [...s.messages, { id: e.id, role: 'tool', name: e.name, state: 'running' }] }
      case 'tool_done': return { messages: s.messages.map((m) => m.role === 'tool' && m.id === e.id ? { ...m, state: e.is_error ? 'error' : 'done' } : m) }
      case 'done': return { running: false, finished: e.turn, messages: e.is_error ? [...s.messages, { id: id(), role: 'error', text: e.result }] : s.messages }
    }
  })
}

let listening: Promise<unknown> | null = null
/** Subscribe once, for the app's life: a turn keeps streaming while the tab is hidden. */
function listenAgentChat(): void {
  listening ??= listen<AgentChatTurnEvent>(AGENT_CHAT_EVENT, (e) => receiveAgentChatEvent(e.payload))
}

export async function sendAgentChat(): Promise<void> {
  const { draft, engine, sessionId, running } = useAgentChat.getState()
  const prompt = draft.trim()
  if (!prompt || running) return
  listenAgentChat()
  useAgentChat.setState((s) => ({ draft: '', running: true, messages: [...s.messages, { id: id(), role: 'user', text: prompt }] }))
  try {
    await invoke(AGENT_CHAT_SEND, { engine, prompt, session_id: sessionId })
  } catch (error) {
    useAgentChat.setState((s) => ({ running: false, messages: [...s.messages, { id: id(), role: 'error', text: error instanceof Error ? error.message : String(error) }] }))
  }
}

export function stopAgentChat(): void {
  void invoke(AGENT_CHAT_STOP)
}

/** Start over: the next message opens a new session. */
export function newAgentChat(): void {
  if (useAgentChat.getState().running) return
  useAgentChat.setState({ messages: [], sessionId: null })
}

/** Change who answers. A session belongs to its engine, so the next message
 *  starts a new one; the conversation so far stays on screen. */
export function setAgentChatEngine(engine: AgentChatEngine): void {
  const s = useAgentChat.getState()
  if (s.running || s.engine === engine) return
  useAgentChat.setState({ engine, sessionId: null })
}
