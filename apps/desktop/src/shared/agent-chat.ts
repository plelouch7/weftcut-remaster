/** The Agent panel's Chat tab: one headless agent turn at a time, run by the
 *  engine the user picks (`main/agent/agentChat.ts`). */
export const AGENT_CHAT_SEND = 'agent_chat_send'
export const AGENT_CHAT_STOP = 'agent_chat_stop'
/** Main → renderer, one per `AgentChatEvent`, as `{ turn, ...event }`. */
export const AGENT_CHAT_EVENT = 'agent_chat:event'

/** Claude Code (`claude`) or OpenAI Codex (`codex`, GPT models). */
export const AGENT_CHAT_ENGINES = ['claude', 'codex'] as const
export type AgentChatEngine = (typeof AGENT_CHAT_ENGINES)[number]
export const AGENT_CHAT_ENGINE_NAMES: Record<AgentChatEngine, string> = { claude: 'Claude', codex: 'Codex' }

export type AgentChatEvent =
  /** The engine's session the turn runs in; the next turn resumes it. */
  | { kind: 'session'; session_id: string }
  | { kind: 'text'; text: string }
  /** `name` is the WeftCut tool's own name, without any client prefix. */
  | { kind: 'tool'; id: string; name: string }
  | { kind: 'tool_done'; id: string; is_error: boolean }
  /** The turn ended: the last answer, or why it failed. */
  | { kind: 'done'; is_error: boolean; result: string }

export type AgentChatTurnEvent = AgentChatEvent & { turn: number }
