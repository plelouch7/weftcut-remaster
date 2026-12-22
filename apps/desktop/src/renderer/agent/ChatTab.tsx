import { useLayoutEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertCircle, Check, Loader2, Plus, Square } from 'lucide-react'
import { isSubmitKey, submitKeyLabel } from '../shortcuts/match'
import { AppIcon } from '@/components/AppIcon'
import { AGENT_CHAT_ENGINES, AGENT_CHAT_ENGINE_NAMES } from '../../shared/agent-chat'
import { newAgentChat, sendAgentChat, setAgentChatEngine, stopAgentChat, useAgentChat, type ChatMessage } from './chatStore'

/** Focus the Chat tab's message box once it is on screen. */
export function focusAgentChatInput(): void {
  requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('[data-testid="agent-chat-input"]')?.focus())
}

/** The Agent panel's Chat tab: a conversation with Claude Code or Codex, which
 *  edit the open project through the weftcut MCP tools (`main/agent/agentChat.ts`). */
export function ChatTab() {
  const { t } = useTranslation()
  const messages = useAgentChat(s => s.messages)
  const engine = useAgentChat(s => s.engine)
  const running = useAgentChat(s => s.running)
  const draft = useAgentChat(s => s.draft)
  const list = useRef<HTMLOListElement>(null)
  useLayoutEffect(() => { const el = list.current; if (el) el.scrollTop = el.scrollHeight }, [messages, running])
  const name = AGENT_CHAT_ENGINE_NAMES[engine]
  const row = (m: ChatMessage) => {
    if (m.role === 'tool') {
      const Icon = m.state === 'running' ? Loader2 : m.state === 'error' ? AlertCircle : Check
      return <li key={m.id} className={`agent-chat-tool state-${m.state}`}>
        <AppIcon icon={Icon} size="label" className={m.state === 'running' ? 'agent-spin' : ''} aria-hidden />
        <span>{t(`agent_panel.tools.${m.name}`, { defaultValue: m.name.replaceAll('_', ' ') })}</span></li>
    }
    return <li key={m.id} className="agent-tack-message" data-author={m.role === 'user' ? 'user' : 'agent'} data-error={m.role === 'error' || undefined}>
      {m.role !== 'user' && <div className="agent-tack-message-head"><span className="agent-tack-message-author">{m.role === 'agent' ? AGENT_CHAT_ENGINE_NAMES[m.engine] : t('agent_chat.error')}</span></div>}
      <div className="agent-tack-message-body"><p>{m.text}</p></div></li>
  }
  return <div className="agent-tacks agent-chat" role="tabpanel" aria-label={t('agent_panel.tab_chat')}>
    <div className="agent-activity-toolbar">
      <div className="agent-chat-engines" role="radiogroup" aria-label={t('agent_chat.engine')}>
        {AGENT_CHAT_ENGINES.map(id => <button type="button" role="radio" key={id} aria-checked={engine === id} disabled={running}
          title={t(`agent_chat.engine_${id}_hint`)} onClick={() => setAgentChatEngine(id)}>{AGENT_CHAT_ENGINE_NAMES[id]}</button>)}
      </div>
      <button type="button" disabled={running || messages.length === 0} title={t('agent_chat.new_hint')} onClick={newAgentChat}>
        <AppIcon icon={Plus} size="label" aria-hidden />{t('agent_chat.new')}</button>
    </div>
    <ol className="agent-activity-list agent-tack-thread agent-chat-thread" ref={list}>
      {messages.length === 0 && <li className="agent-empty"><p>{t('agent_chat.empty', { name })}</p><p className="agent-empty-subtitle">{t('agent_chat.empty_hint')}</p></li>}
      {messages.map(row)}
      {running && <li className="agent-chat-tool state-running"><AppIcon icon={Loader2} size="label" className="agent-spin" aria-hidden /><span>{t('agent_chat.working', { name })}</span></li>}
    </ol>
    <div className="agent-tack-reply">
      <textarea className="app-input" data-testid="agent-chat-input" rows={3} value={draft} placeholder={t('agent_chat.placeholder', { name, keys: submitKeyLabel() })}
        onChange={e => useAgentChat.setState({ draft: e.target.value })}
        onKeyDown={e => { if (isSubmitKey(e.nativeEvent)) { e.preventDefault(); void sendAgentChat() } }} />
      <div className="agent-tack-reply-actions">
        {running
          ? <button type="button" className="agent-tack-reply-send" onClick={stopAgentChat}><AppIcon icon={Square} size="label" aria-hidden />{t('agent_chat.stop')}</button>
          : <button type="button" className="agent-tack-reply-send" disabled={!draft.trim()} onClick={() => void sendAgentChat()}>{t('agent_chat.send')}</button>}
      </div>
    </div>
  </div>
}
