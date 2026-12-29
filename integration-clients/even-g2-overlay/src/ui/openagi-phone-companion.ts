import { checkServers } from '../openagi/server-discovery'
import type { LiveCue } from '../openagi/live-cues'
import type { SpeechModel } from '../openagi/live-speech'
import type { HomeMode } from '../openagi/store'
import type { LifelogHomeState } from './openagi-glasses-renderer'
import type { InboxItem, InboxOperation, ProactiveSettings, SupervisorWalkthrough } from '../openagi/proactive'
import { PhoneExperience, experienceStyles } from './phone-experience'
import { parseConnectionCard } from '../openagi/connection-card'
import type { G2Capabilities, G2History } from '../openagi/experience-client'

export type PhoneInteraction = 'idle' | 'recording' | 'review' | 'working' | 'unavailable'

export interface OpenAGIPhoneActions {
  pair(code: string, origin: string): void
  toggleTranscript?(): void
  configureLiveCues?(enabled: boolean): void
  ask(): void
  newConversation(): void
  unlink(): void
  connectAgent(origin: string, token: string): void
  readLifelog?(query: string, offset: number): void
  selectAnswer?(index: number): void
  cancel?(): void
  previousPage?(): void
  nextPage?(): void
  recentAnswer?(): void
  exit?(): void
  configureSpeech?(model: SpeechModel, transport: 'relay' | 'direct'): void
  toggleDisplay?(): void
  sendDraft?(): void
  discardDraft?(): void
  rerecordDraft?(): void
  configureAutoSend?(enabled: boolean): void
  configureProactive?(settings: Partial<ProactiveSettings>): void
  refreshInbox?(): void
  openInbox?(): void
  inboxAction?(op: InboxOperation, id?: string, extra?: Record<string, unknown>): void
  // A supervisor question answered with one of its fixed choices.
  answerQuestion?(id: string, answer: string): Promise<{ ok: boolean; detail: string }>
  actCard?(id: string, cardOp: 'primary' | 'defer' | 'fix_ci'): Promise<{ ok: boolean; detail: string }>
  startSupervisorWalkthrough?(): void
  supervisorWalkthroughAction?(operation: 'next' | 'back' | 'skip' | 'pause' | 'resume'): void
  markMoment?(): void
  configureHomeMode?(mode: HomeMode): void
  recordingConsent?(consent: boolean): void
  deleteMemory?(): void
  configureInterface?(style: 'focused' | 'classic'): void
  pauseLifelog?(): void
  resumeLifelog?(): void
  resumeRequest?(): void
  dismissRequest?(): void
  readHistory?(continuation?: string, offset?: number, query?: string): void
  continueHistory?(continuation: string): void
}

export class OpenAGIPhoneCompanion {
  private status: HTMLElement
  private detail: HTMLElement
  private pairSection: HTMLElement
  private actionsSection: HTMLElement
  private sendOnStop = true
  private lifelogNext: number | null = null
  private lifelogOffset = 0
  private lifelogQuery = ''
  private experience: PhoneExperience
  private interactionState: PhoneInteraction = 'unavailable'
  private requestInProgress = false
  private historyContinuation: string | undefined
  private historyNext: number | null = null
  private currentHomeMode: HomeMode = 'talk'
  private currentLifelog: LifelogHomeState = 'off'

  constructor(actions: OpenAGIPhoneActions, allowedOrigins: string[]) {
    const root = document.querySelector<HTMLDivElement>('#app')
    if (!root) throw new Error('Missing app root')
    root.innerHTML = `
      <main class="shell">
        <header><div class="brand">Agents</div><div class="eyebrow">Even G2</div></header>
        <label class="interface-switch">Interface<select id="interface-style"><option value="focused">Focused · new</option><option value="classic">Classic</option></select></label>
        <section class="card" role="status" aria-live="polite"><h1 id="status">Starting…</h1><p id="detail">Connecting to your agent.</p></section>
        <section id="pair" class="pair">
          <h2>Connect your OpenAGI main</h2>
          <p>Paste the connection card from <strong>Connect glasses</strong> (<code>/g2/connect</code>) on your computer. That is the fastest way to pair.</p>
          <label for="connection-card">Connection card</label><textarea id="connection-card" autocomplete="off" placeholder="Paste your connection card"></textarea><button id="read-connection-card">Review connection</button><p id="card-status" role="status"></p>
          <details><summary>Manual setup (address, code, or token)</summary>
            <ol class="setup-steps"><li><strong>Install your main.</strong> Open <a href="https://github.com/Spshulem/openAGI#readme" target="_blank" rel="noopener noreferrer">the computer setup guide</a> on your Mac or server, then finish model setup.</li><li><strong>Connect your phone.</strong> Use the same Wi-Fi, or turn on Tailscale on both devices and HTTPS Serve on your main.</li><li><strong>Pair once.</strong> Check your main address below and enter the six-digit code from Connect glasses.</li></ol>
            <p>You can preview the layout below without a microphone or agent connection.</p><button id="preview-interface">Preview interface · no recording</button>
            <label for="agent-origin">Main server URL</label>
            <input id="agent-origin" type="url" autocomplete="off" placeholder="https://your-main.example.com" value="${escapeHtml(allowedOrigins[0] ?? '')}">
            <button id="find-server">Find / check my main</button><p id="server-status" role="status">Checks saved or entered HTTPS addresses without credentials. Even Hub does not expose nearby Wi-Fi or Tailscale peer browsing; paste your main’s address or connection card.</p><div id="server-results"></div>
            <p>Use the machine that hosts your main, not another node. G2 will connect as a node. Choose ONE method below.</p>
            <h2>Option 1: Pair with a code</h2>
            <label for="pair-code">Pairing code</label>
            <div class="pair-row"><input id="pair-code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="000000"><button id="pair-button">Pair G2</button></div>
            <p>Generate this code on your main in OpenAGI → Nodes. No bearer token is needed for this option.</p>
            <details><summary>Option 2: Use an existing scoped token</summary>
            <label for="agent-token">Scoped bearer token</label>
            <input id="agent-token" type="password" autocomplete="off" placeholder="Paste token">
            <button id="agent-connect">Add agent</button>
            <p>No pairing code is needed for this option. Use a G2-scoped token from your main, never its owner token. Connection details stay in this app's local phone storage.</p></details>
          </details>
        </section>
        <section id="actions" class="actions" hidden>
          <nav class="page-nav" aria-label="Agent pages"><button data-page-link="listen" aria-pressed="true">Listen</button><button id="read-lifelog" data-page-link="lifelog">Lifelog</button><button data-page-link="inbox">Inbox</button><button data-page-link="recent">Recent</button></nav>
          <button data-action="ask">Ask agent</button><button data-action="newConversation">New conversation</button>
          <button id="cancel-request" hidden>Cancel request</button>
          <section id="pending-question" class="ambient" hidden><h2>Saved question</h2><p id="pending-detail">Check the same request without starting it twice.</p><button id="resume-request">Check / send saved question</button><button id="dismiss-request">Clear after checking History</button></section>
          <section id="draft-review" class="ambient" hidden><h2>Review question · not sent</h2><p id="draft-text"></p><button id="send-draft">Send question</button><button id="rerecord-draft">Re-record</button><button id="discard-draft">Discard</button></section>
          <section id="cue-panel" class="ambient" data-page="listen"><h2>Live cues</h2><button id="toggle-transcript" aria-pressed="false">Show transcript on glasses</button><label><input id="live-cues-enabled" type="checkbox"> Offer brief answers and context while I listen</label><p>Requires consented lifelog. Uses your main model and read-only connected data, at most 20 checks per hour. Suggested tasks need confirmation. Transcript visibility does not change recording.</p><p id="cue-status" role="status">Live cues off.</p><div id="live-cues"></div></section>
          <button id="last-answer">Last answer</button>
          <button id="previous-page">Previous page</button><button id="next-page">Next page</button>
          <button id="blank-display">Quiet display (clock only)</button>
          <section class="ambient" data-page="inbox"><h2>Inbox</h2><details><summary>Notification and retention settings</summary>
            <label><input type="checkbox" id="proactive-enabled"> Show updates from my main</label>
            <div id="proactive-categories">${['approvals', 'tasks', 'discoveries', 'email', 'calendar'].map(c => `<label><input type="checkbox" value="${c}" checked> ${c}</label>`).join('')}</div>
            <p>Email/calendar require connected sources feeding OpenAGI. Alerts never approve actions. Foreground delivery only.</p>
            <label>Quiet hours start (0–23)<input id="quiet-start" type="number" min="0" max="23" value="22"></label>
            <label>Quiet hours end (0–23)<input id="quiet-end" type="number" min="0" max="23" value="8"></label>
            <label>Maximum interruptions/hour<input id="alert-limit" type="number" min="0" max="10" value="3"></label>
            <label>Transcript retention<select id="memory-retention"><option value="1">1 day</option><option value="7">7 days</option><option value="30">30 days</option></select></label>
            <button id="save-proactive">Save inbox & retention settings</button></details><button id="refresh-inbox">Refresh inbox</button><button id="open-inbox">Read inbox on glasses</button>
            <section id="lifelog-panel" hidden><h2>Saved conversations on main</h2><label>Search this G2’s history<input id="lifelog-query" maxlength="200" type="search"></label><button id="lifelog-search">Search / refresh</button><p id="lifelog-status" role="status"></p><div id="lifelog-moments"></div><button id="lifelog-previous" hidden>Previous conversations</button><button id="lifelog-next" hidden>Older conversations</button><button id="lifelog-close">Close history</button></section>
            <details><summary>Advanced owner controls · main sign-in required</summary><p>This G2 pairing can read its own history here. Owner sign-in is still required for analysis models, speaker edits, screen context and other devices. Your owner token is never put in a link.</p><a id="main-inbox" target="_blank" rel="noopener noreferrer" hidden>Main owner inbox</a><a id="main-lifelog" target="_blank" rel="noopener noreferrer" hidden>Owner lifelog settings</a></details><div id="proactive-items"></div>
          </section>
          <details id="supervisor-walkthrough" class="ambient" data-page="inbox"><summary>Needs You walkthrough</summary><p id="supervisor-walkthrough-status">Start a shared walkthrough of the live Supervisor cards. The current card is identified on main before any action.</p><div class="walkthrough-controls"><button id="start-supervisor-walkthrough">Start / refresh</button><button data-walkthrough="back">Back</button><button data-walkthrough="next">Next</button><button data-walkthrough="skip">Skip</button><button data-walkthrough="pause">Pause</button><button data-walkthrough="resume">Resume</button></div></details>
          <section id="mode-picker" class="ambient"><h2>Glasses mode</h2>
            <div class="mode-options" role="radiogroup" aria-label="Glasses mode">
              <label><input type="radio" name="home-mode" value="unified"> <span><strong>Unified · recommended</strong> · one glance deck with Talk, Supervisor pings, Needs You, and optional Lifelog &amp; Live Cues.</span></label>
              <label><input type="radio" name="home-mode" value="talk"> <span><strong>Talk</strong> · tap the glasses to talk to your agent, tap again to send. Microphone off otherwise.</span></label>
              <label><input type="radio" name="home-mode" value="lifelog"> <span><strong>Lifelog</strong> · always listening while Agents is open on the glasses; keeps your conversations on your main. Tap still talks to the agent.</span></label>
              <label><input type="radio" name="home-mode" value="supervisor"> <span><strong>Supervisor</strong> · answer the supervisor's questions with one tap, see thread status, and talk to the supervisor. Pings for new questions.</span></label>
            </div>
          </section>
          <section id="lifelog-card" class="ambient lifelog-only" data-page="listen"><h2>Lifelog</h2>
            <label><input id="recording-consent" type="checkbox"> I have consent to record and keep conversations, including from other participants. Asked once; stays on until I uncheck it.</label>
            <p id="memory-status">Check the consent box once. Lifelog then listens whenever Agents is open on the glasses.</p>
            <p id="save-status" role="status">No text saved this session yet.</p>
            <button id="pause-lifelog">Pause listening</button><button id="mark-moment">Mark moment</button>
            <details><summary>Privacy and retention</summary><p>Final text is batched to your main, not raw audio. Speakers are unverified. Suggestions need your confirmation. The microphone stops when Agents leaves the glasses and starts again when you return. Consent stays on until you uncheck it, switch away from Lifelog, or delete memory. Reconfirm with participants when they change. Unsent text is not replayed.</p>
            <button id="delete-memory">Stop memory & delete retained transcripts</button>
            </details>
          </section>
          <details class="ambient" data-page="listen"><summary>Talk, speech and activity settings</summary><h2>Talk controls</h2>
            <label><input id="auto-send" type="checkbox" checked> Send automatically when I stop talking</label>
            <p>Turn off to review the transcript and confirm Send first. Tap the glasses to start talking and tap again to stop; a press-and-hold works like a tap. In Supervisor, press and hold on the home screen to talk to the supervisor, and let go to send.</p>
            <h2>Speech recognition</h2><label for="speech-model">Speech model (not the agent's reasoning model)</label>
            <select id="speech-model"><option value="openai-buffered">OpenAI · buffered recording</option><option value="nova-3">Deepgram Nova 3 · live</option><option value="nova-2">Deepgram Nova 2 · live</option></select>
            <label for="speech-transport">Live speech connection</label>
            <select id="speech-transport"><option value="relay">Through OpenAGI main · standard key</option><option value="direct">Direct to Deepgram · Member key required</option></select>
            <p>Through main works with a regular Deepgram speech key. Audio is forwarded live, not saved or uploaded as a whole recording. Direct mode skips that network hop but needs permission to create temporary tokens. Neither mode stores your permanent Deepgram key on the phone.</p>
            <details><summary>Live transcript · optional phone preview</summary><p id="live-transcript">Waiting for speech.</p><p id="speech-timing">Select Deepgram for live words, or OpenAI for transcription after recording.</p></details><h2>Activity</h2><ol id="activity-log"></ol></details>
          <section class="ambient" data-page="recent"><h2>Recent answers</h2><p>Select an answer to resume its conversation. Stored on this phone; disconnect clears history.</p><div id="recent-answers"></div><p id="answer-preview"></p></section>
          <section class="ambient" data-page="recent"><div id="history-controls"><h2>Conversations on main</h2><label>Search recent conversation previews<input type="search" id="history-query" maxlength="200"></label><button id="refresh-history">Search / refresh</button><button id="older-history" hidden>Older</button><button id="continue-history" hidden>Continue this conversation</button><p id="history-status" role="status"></p></div><div id="main-history"></div></section>
          <p id="connection-readiness" role="status">Connection has not been checked.</p>
          <button class="secondary" data-action="unlink">Disconnect agent</button>
          <button class="secondary" id="exit-agents">Exit Agents (keep pairing)</button>
        </section>
        <footer>Tap: talk or open ping · Hold: talk with context · Swipe up: Needs You · Swipe down: status &amp; controls · Double-tap: exit</footer>
      </main>`
    this.status = required(root.querySelector('#status'))
    this.detail = required(root.querySelector('#detail'))
    this.pairSection = required(root.querySelector('#pair'))
    this.actionsSection = required(root.querySelector('#actions'))
    const historyPanel = required(root.querySelector('#lifelog-panel')); historyPanel.dataset.page = 'lifelog'; historyPanel.className = 'ambient'; this.actionsSection.append(historyPanel)
    const showPage = (page: string): void => {
      for (const panel of root.querySelectorAll<HTMLElement>('[data-page]')) panel.hidden = panel.dataset.page !== page
      for (const button of root.querySelectorAll<HTMLElement>('[data-page-link]')) button.setAttribute('aria-pressed', String(button.dataset.pageLink === page))
    }
    this.experience = new PhoneExperience(root, showPage)
    root.querySelector('#interface-style')?.addEventListener('change', () => actions.configureInterface?.(requiredSelect(root, '#interface-style').value === 'classic' ? 'classic' : 'focused'))
    root.querySelector('#read-connection-card')?.addEventListener('click', () => {
      const status = root.querySelector<HTMLElement>('#card-status')!
      try {
        const card = parseConnectionCard(root.querySelector<HTMLTextAreaElement>('#connection-card')!.value)
        if (allowedOrigins.length && !allowedOrigins.includes(card.origin)) throw new Error('This installed package does not allow that main URL.')
        root.querySelector<HTMLInputElement>('#agent-origin')!.value = card.origin
        root.querySelector<HTMLInputElement>('#pair-code')!.value = card.code
        status.textContent = `Ready to connect to ${card.origin}. Check this is your main, then tap Pair G2 below.`
      } catch (error) { status.textContent = error instanceof Error ? error.message : 'Invalid connection card.' }
    })
    root.querySelector('#preview-interface')?.addEventListener('click', () => {
      this.actionsSection.hidden = false; this.interaction('unavailable')
      this.set('Interface preview', 'No microphone, pairing, or model is active. Connect above when you are ready.')
    })
    root.querySelector('#toggle-transcript')?.addEventListener('click', () => actions.toggleTranscript?.())
    root.querySelector('#live-cues-enabled')?.addEventListener('change', () => actions.configureLiveCues?.(root.querySelector<HTMLInputElement>('#live-cues-enabled')!.checked))
    root.querySelector('#find-server')?.addEventListener('click', () => { void this.findServers(allowedOrigins) })
    root.querySelector('#pause-lifelog')?.addEventListener('click', () => { if (this.currentLifelog === 'listening' || this.currentLifelog === 'starting') actions.pauseLifelog?.(); else actions.resumeLifelog?.() })
    root.querySelector('#start-supervisor-walkthrough')?.addEventListener('click', () => actions.startSupervisorWalkthrough?.())
    root.querySelectorAll<HTMLButtonElement>('[data-walkthrough]').forEach(button => button.addEventListener('click', () => actions.supervisorWalkthroughAction?.(button.dataset.walkthrough as 'next' | 'back' | 'skip' | 'pause' | 'resume')))
    root.querySelector('#resume-request')?.addEventListener('click', () => actions.resumeRequest?.())
    root.querySelector('#dismiss-request')?.addEventListener('click', () => { if (window.confirm('Have you checked History? Clearing this local reminder does not cancel main work or undo completed actions.')) actions.dismissRequest?.() })
    root.querySelector('#refresh-history')?.addEventListener('click', () => { this.historyContinuation = undefined; actions.readHistory?.(undefined, 0, root.querySelector<HTMLInputElement>('#history-query')!.value) })
    root.querySelector('#older-history')?.addEventListener('click', () => { if (this.historyNext !== null) actions.readHistory?.(this.historyContinuation, this.historyNext, root.querySelector<HTMLInputElement>('#history-query')!.value) })
    root.querySelector('#continue-history')?.addEventListener('click', () => { if (this.historyContinuation) { actions.continueHistory?.(this.historyContinuation); showPage(root.dataset.experience === 'focused' ? 'talk' : 'recent') } })
    root.querySelector('#main-history')?.addEventListener('click', event => {
      const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('[data-continuation]') : null
      if (button?.dataset.continuation) { this.historyContinuation = button.dataset.continuation; actions.readHistory?.(this.historyContinuation) }
    })
    for (const button of root.querySelectorAll<HTMLElement>('[data-page-link]')) button.addEventListener('click', () => showPage(button.dataset.pageLink!))
    showPage('listen')
    root.querySelector('#mark-moment')?.addEventListener('click', () => actions.markMoment?.())
    for (const radio of root.querySelectorAll<HTMLInputElement>('input[name="home-mode"]')) radio.addEventListener('change', () => { if (radio.checked) actions.configureHomeMode?.(radio.value as HomeMode) })
    const input = root.querySelector<HTMLInputElement>('#pair-code')
    const agentOrigin = root.querySelector<HTMLInputElement>('#agent-origin')
    const agentToken = root.querySelector<HTMLInputElement>('#agent-token')
    const readHistory = (offset = 0, submit = false): void => {
      if (submit) this.lifelogQuery = root.querySelector<HTMLInputElement>('#lifelog-query')?.value ?? ''
      this.lifelogOffset = offset
      showPage('lifelog')
      actions.readLifelog?.(this.lifelogQuery, offset)
    }
    root.querySelector('#read-lifelog')?.addEventListener('click', () => readHistory(0, true))
    root.querySelector('#lifelog-search')?.addEventListener('click', () => readHistory(0, true))
    root.querySelector('#lifelog-next')?.addEventListener('click', () => { if (this.lifelogNext !== null) readHistory(this.lifelogNext) })
    root.querySelector('#lifelog-previous')?.addEventListener('click', () => readHistory(Math.max(0, this.lifelogOffset - 25)))
    root.querySelector('#lifelog-close')?.addEventListener('click', () => showPage(root.dataset.experience === 'focused' ? 'history' : 'listen'))
    root.querySelector('#pair-button')?.addEventListener('click', () => actions.pair(input?.value.trim() ?? '', agentOrigin?.value.trim() ?? ''))
    root.querySelector('#agent-connect')?.addEventListener('click', () => {
      actions.connectAgent(agentOrigin?.value ?? '', agentToken?.value ?? '')
    })
    for (const name of ['ask', 'newConversation', 'unlink'] as const) root.querySelector(`[data-action="${name}"]`)?.addEventListener('click', () => actions[name]())
    root.querySelector('#cancel-request')?.addEventListener('click', () => actions.cancel?.())
    root.querySelector('#send-draft')?.addEventListener('click', () => actions.sendDraft?.())
    root.querySelector('#rerecord-draft')?.addEventListener('click', () => actions.rerecordDraft?.())
    root.querySelector('#discard-draft')?.addEventListener('click', () => actions.discardDraft?.())
    root.querySelector('#auto-send')?.addEventListener('change', event => actions.configureAutoSend?.((event.target as HTMLInputElement).checked))
    root.querySelector('#save-proactive')?.addEventListener('click', () => actions.configureProactive?.({
      enabled: root.querySelector<HTMLInputElement>('#proactive-enabled')?.checked === true,
      categories: [...root.querySelectorAll<HTMLInputElement>('#proactive-categories input:checked')].map(i => i.value),
      quietStart: Number(root.querySelector<HTMLInputElement>('#quiet-start')?.value), quietEnd: Number(root.querySelector<HTMLInputElement>('#quiet-end')?.value),
      maxPerHour: Number(root.querySelector<HTMLInputElement>('#alert-limit')?.value), retentionDays: Number(requiredSelect(root, '#memory-retention').value),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    }))
    root.querySelector('#refresh-inbox')?.addEventListener('click', () => actions.refreshInbox?.())
    root.querySelector('#open-inbox')?.addEventListener('click', () => actions.openInbox?.())
    root.querySelector('#recording-consent')?.addEventListener('change', () => actions.recordingConsent?.(root.querySelector<HTMLInputElement>('#recording-consent')?.checked === true))
    root.querySelector('#delete-memory')?.addEventListener('click', () => { if (window.confirm('Stop memory and delete transcripts and suggestions on main? Recording consent turns off. Previously accepted tasks remain.')) actions.deleteMemory?.() })
    root.querySelector('#proactive-items')?.addEventListener('click', event => {
      const cardButton = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('button[data-card-op]') : null
      if (cardButton?.dataset.id && cardButton.dataset.cardOp) {
        const card = cardButton.closest('details'), status = card?.querySelector<HTMLElement>('.answer-status')
        const buttons = card ? [...card.querySelectorAll<HTMLButtonElement>('button')] : []
        buttons.forEach(b => { b.disabled = true })
        if (status) status.textContent = 'Running…'
        const op = cardButton.dataset.cardOp as 'primary' | 'defer' | 'fix_ci'
        void actions.actCard?.(cardButton.dataset.id, op).then(result => {
          if (status) status.textContent = result.ok ? `Done: ${result.detail || cardButton.textContent || op}` : `Halted: ${result.detail || 'Check PR or session state.'}`
          if (!result.ok) buttons.forEach(b => { b.disabled = false })
        })
        return
      }
      const answerButton = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('button[data-answer]') : null
      if (answerButton?.dataset.id && answerButton.dataset.answer !== undefined) {
        const card = answerButton.closest('details'), status = card?.querySelector<HTMLElement>('.answer-status')
        const buttons = card ? [...card.querySelectorAll<HTMLButtonElement>('button')] : []
        buttons.forEach(b => { b.disabled = true })
        if (status) status.textContent = 'Sending…'
        void actions.answerQuestion?.(answerButton.dataset.id, answerButton.dataset.answer).then(result => {
          if (status) status.textContent = result.ok ? `Sent: ${answerButton.dataset.answer}.` : `Not sent. ${result.detail || 'The question stays open.'}`
          if (!result.ok) buttons.forEach(b => { b.disabled = false })
        })
        return
      }
      const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('button[data-inbox-op]') : null
      const op = button?.dataset.inboxOp as InboxOperation | undefined
      if (!op || !button?.dataset.id) return
      const item = this.currentInbox.find(i => i.id === button.dataset.id); if (!item) return
      let extra: Record<string, unknown> | undefined
      if (op === 'accept-task' && item.reminder) {
        const local = window.prompt(`When should OpenAGI remind you? Enter YYYY-MM-DD HH:MM in your phone timezone (${Intl.DateTimeFormat().resolvedOptions().timeZone}). Suggested date: ${item.suggestedDate ?? 'choose a date'} (${item.timeZone ?? 'main timezone'}).`, item.suggestedDate ? `${item.suggestedDate} ` : '')
        if (!local || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(local)) return
        const date = new Date(local.replace(' ', 'T')); if (!Number.isFinite(date.getTime()) || date.getTime() <= Date.now()) { window.alert('Choose a valid future date and time.'); return }
        if (!window.confirm(`Create this reminder on main?\n${item.title}\n${date.toLocaleString()}\nDue alerts follow your notification settings. Speaker is unverified.`)) return
        extra = { dueAt: date.toISOString() }
      } else if (op === 'accept-task' && !window.confirm(`Add this as YOUR task? Speaker and due date are unverified.\n\n${item.title}`)) return
      if (op === 'complete-task') {
        if (!window.confirm(`Complete this task in OpenAGI?\n\n${item.title}\n\nThis does not update an external source.`)) return
        extra = { taskId: item.taskId, title: item.title, dueDate: item.dueDate }
      }
      if (extra) actions.inboxAction?.(op, item.id, extra); else actions.inboxAction?.(op, item.id)
    })
    root.querySelector('#previous-page')?.addEventListener('click', () => actions.previousPage?.())
    root.querySelector('#next-page')?.addEventListener('click', () => actions.nextPage?.())
    root.querySelector('#last-answer')?.addEventListener('click', () => actions.recentAnswer?.())
    root.querySelector('#exit-agents')?.addEventListener('click', () => actions.exit?.())
    root.querySelector('#blank-display')?.addEventListener('click', () => actions.toggleDisplay?.())
    const configureSpeech = (): void => actions.configureSpeech?.(requiredSelect(root, '#speech-model').value as SpeechModel, requiredSelect(root, '#speech-transport').value as 'relay' | 'direct')
    root.querySelector('#speech-model')?.addEventListener('change', configureSpeech)
    root.querySelector('#speech-transport')?.addEventListener('change', configureSpeech)
    root.querySelector('#recent-answers')?.addEventListener('click', event => {
      const target = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('button[data-answer]') : null
      if (target?.dataset.answer !== undefined) { actions.selectAnswer?.(Number(target.dataset.answer)); showPage(root.dataset.experience === 'focused' ? 'talk' : 'recent') }
    })
    injectStyles()
    this.interfaceStyle('focused')
    this.lifelogState('off')
  }
  set(status: string, detail: string): void {
    this.status.textContent = status; this.detail.textContent = detail
  }
  interfaceStyle(style: 'focused' | 'classic'): void { this.experience.set(style); requiredSelect(document.querySelector('#app')!, '#interface-style').value = style; this.homeMode(this.currentHomeMode) }
  interaction(state: PhoneInteraction): void {
    this.interactionState = state
    const ask = this.actionsSection.querySelector<HTMLButtonElement>('[data-action="ask"]')
    if (ask) {
      ask.textContent = state === 'recording' ? (this.sendOnStop ? 'Stop & send' : 'Stop & review') : state === 'review' ? 'Send question' : state === 'working' ? 'Working…' : 'Talk'
      ask.disabled = this.requestInProgress || state === 'working' || state === 'unavailable'
    }
  }
  pendingQuestion(text: string | null): void {
    this.actionsSection.querySelector<HTMLElement>('#pending-question')!.hidden = text === null
    this.actionsSection.querySelector<HTMLElement>('#pending-detail')!.textContent = text ?? ''
  }
  readiness(capabilities: G2Capabilities | null, problem?: string): void {
    const element = this.actionsSection.querySelector<HTMLElement>('#connection-readiness')!
    element.textContent = problem ?? (!capabilities ? 'Classic main · update OpenAGI for reconnectable questions and main history.'
      : `${capabilities.mainRole === 'main' ? 'Connected to main' : 'Connected to a node — use your main instead'} · saved request recovery ready\nSpeech: ${capabilities.speech.liveTranscriptionConfigured ? 'live speech configured' : capabilities.speech.transcriptionConfigured ? 'buffered speech configured' : 'configure speech on main'}\nComputer and coding actions require connected hosts and approval on main.`)
  }
  mainHistory(page: G2History, continuation?: string): void {
    this.historyContinuation = continuation; this.historyNext = page.nextOffset ?? null
    const root = this.actionsSection.querySelector<HTMLElement>('#main-history')!; root.replaceChildren()
    for (const item of page.conversations ?? []) { const b = document.createElement('button'); b.dataset.continuation = item.continuation; b.textContent = `${item.title}\n${item.preview}`; root.append(b) }
    for (const message of page.messages ?? []) { const p = document.createElement('p'); const label = document.createElement('strong'); label.textContent = message.role === 'user' ? 'You: ' : 'OpenAGI: '; p.append(label, document.createTextNode(message.text)); root.append(p) }
    this.actionsSection.querySelector<HTMLElement>('#older-history')!.hidden = this.historyNext === null
    this.actionsSection.querySelector<HTMLElement>('#continue-history')!.hidden = !continuation
    this.historyStatus(page.archivedOnMain ? 'Earlier archived messages remain on main.' : root.childElementCount ? 'Saved on your main · only this G2’s conversations' : 'No conversations found on main.')
  }
  historyStatus(text: string): void { this.actionsSection.querySelector<HTMLElement>('#history-status')!.textContent = text }
  paired(value: boolean): void { this.pairSection.hidden = value; this.actionsSection.hidden = !value; if (!value) { this.lifelogStatus(''); this.actionsSection.querySelector('#live-cues')?.replaceChildren() } }
  savedServer(origin: string | null): void { if (origin) this.pairSection.querySelector<HTMLInputElement>('#agent-origin')!.value = origin }
  private async findServers(allowed: string[]): Promise<void> {
    const button = this.pairSection.querySelector<HTMLButtonElement>('#find-server')!, status = this.pairSection.querySelector<HTMLElement>('#server-status')!, root = this.pairSection.querySelector<HTMLElement>('#server-results')!
    const input = this.pairSection.querySelector<HTMLInputElement>('#agent-origin')!
    button.disabled = true; root.replaceChildren(); status.textContent = 'Checking your main…'
    try {
      const addresses = input.value.trim() ? [input.value.trim()] : allowed
      if (!addresses.length) { status.textContent = 'Paste your computer’s HTTPS / Tailscale address or connection card first. In Even Hub, the app cannot browse nearby computers.'; return }
      const servers = await checkServers(addresses)
      status.textContent = servers.length ? 'Choose your main, then enter its one-time pairing code.' : 'No main responded. Keep OpenAGI running; check HTTPS Serve and that both devices use the same Wi-Fi or Tailscale network.'
      for (const server of servers) {
        const choose = document.createElement('button'); choose.textContent = `${server.name} · OpenAGI responding`
        choose.onclick = () => { input.value = server.origin; this.pairSection.querySelector<HTMLInputElement>('#pair-code')!.focus(); status.textContent = 'Main selected. Enter the code from Connect glasses on that computer.' }
        root.append(choose)
      }
    } catch (error) { status.textContent = error instanceof Error ? error.message : 'Check your main’s HTTPS address.' }
    finally { button.disabled = false }
  }
  transcriptVisible(visible: boolean): void { const b = this.actionsSection.querySelector<HTMLButtonElement>('#toggle-transcript')!; b.textContent = visible ? 'Hide transcript on glasses' : 'Show transcript on glasses'; b.setAttribute('aria-pressed', String(visible)) }
  liveCuesEnabled(enabled: boolean): void { this.actionsSection.querySelector<HTMLInputElement>('#live-cues-enabled')!.checked = enabled; this.cueStatus(enabled ? 'Start consented lifelog for live cues.' : 'Live cues off.') }
  cueStatus(text: string): void { this.actionsSection.querySelector<HTMLElement>('#cue-status')!.textContent = text }
  cue(cue: LiveCue): void {
    const root = this.actionsSection.querySelector<HTMLElement>('#live-cues')!, card = document.createElement('details'), title = document.createElement('summary'), brief = document.createElement('p'), detail = document.createElement('p')
    title.textContent = `${cue.kind === 'task' ? 'Suggested task · ' : ''}${cue.title}`; brief.textContent = cue.brief; detail.textContent = cue.detail
    card.append(title, brief, detail); root.prepend(card)
    while (root.childElementCount > 30) root.lastElementChild?.remove()
  }
  lifelogStatus(message: string): void {
    const status = this.actionsSection.querySelector('#lifelog-status'); if (status) status.textContent = message
    this.actionsSection.querySelector('#lifelog-moments')?.replaceChildren()
  }
  lifelog(data: { moments?: { id: string; at: number; title: string; beats?: { kind: string; at: number }[]; segments: { text: string; speakerKey?: string }[] }[]; labels?: Record<string, string>; total?: number; nextOffset?: number | null }): void {
    const rows = data.moments ?? []
    this.lifelogStatus(rows.length ? `${data.total ?? rows.length} conversations · saved on your main, not this phone` : 'No saved conversations yet. Choose Lifelog mode, give consent once, then allow about 30 seconds for final text to save.')
    const root = this.actionsSection.querySelector('#lifelog-moments'); if (!root) return
    for (const moment of rows) {
      const card = document.createElement('details'), title = document.createElement('summary')
      title.textContent = `${new Date(moment.at).toLocaleString()} · ${moment.title}`; card.append(title)
      for (const beat of moment.beats ?? []) if (beat.kind === 'highlight') { const p = document.createElement('p'); p.textContent = `★ Marked moment · ${new Date(beat.at).toLocaleTimeString()}`; card.append(p) }
      for (const segment of moment.segments) {
        const p = document.createElement('p'); const speaker = segment.speakerKey ? data.labels?.[segment.speakerKey] : null
        p.textContent = `${speaker ? `${speaker}: ` : ''}${segment.text}`; card.append(p)
      }
      root.append(card)
    }
    this.lifelogNext = data.nextOffset ?? null
    const next = this.actionsSection.querySelector<HTMLButtonElement>('#lifelog-next'); if (next) next.hidden = this.lifelogNext === null
    const previous = this.actionsSection.querySelector<HTMLButtonElement>('#lifelog-previous'); if (previous) previous.hidden = this.lifelogOffset === 0
  }
  mainInbox(origin: string): void {
    const a = this.actionsSection.querySelector<HTMLAnchorElement>('#main-inbox')
    if (a?.href && new URL(a.href).origin !== new URL(origin).origin) this.lifelogStatus('')
    try { const url = new URL('/g2/proactive', origin); if (url.protocol !== 'https:') return; if (a) { a.href = url.href; a.hidden = false } } catch { /* not configured */ }
  }
  proactiveSettings(settings: ProactiveSettings): void {
    const inbox = this.actionsSection.querySelector<HTMLAnchorElement>('#main-inbox')
    const lifelog = this.actionsSection.querySelector<HTMLAnchorElement>('#main-lifelog')
    if (inbox?.href && !inbox.hidden && lifelog) { lifelog.href = new URL('/g2/lifelog', inbox.href).href; lifelog.hidden = false }
    const enabled = this.actionsSection.querySelector<HTMLInputElement>('#proactive-enabled'); if (enabled) enabled.checked = settings.enabled
    for (const i of this.actionsSection.querySelectorAll<HTMLInputElement>('#proactive-categories input')) i.checked = settings.categories.includes(i.value)
    for (const [selector, value] of [['#quiet-start', settings.quietStart], ['#quiet-end', settings.quietEnd], ['#alert-limit', settings.maxPerHour], ['#memory-retention', settings.retentionDays]] as const) {
      const i = this.actionsSection.querySelector<HTMLInputElement | HTMLSelectElement>(selector); if (i) i.value = String(value)
    }
  }
  memoryStatus(_active: boolean, detail: string): void {
    const p = this.actionsSection.querySelector('#memory-status'); if (p) p.textContent = detail
  }
  saveStatus(text: string): void { const p = this.actionsSection.querySelector('#save-status'); if (p) p.textContent = text }
  // Lifelog controls show only in Lifelog; the consent box is remembered.
  homeMode(mode: HomeMode): void {
    this.currentHomeMode = mode
    const root = document.querySelector<HTMLElement>('#app'); if (root) root.dataset.homeMode = mode
    for (const radio of this.actionsSection.querySelectorAll<HTMLInputElement>('input[name="home-mode"]')) radio.checked = radio.value === mode
  }
  supervisorWalkthrough(state: SupervisorWalkthrough | null): void {
    const panel = this.actionsSection.querySelector<HTMLElement>('#supervisor-walkthrough')
    if (!panel) return
    const status = panel.querySelector<HTMLElement>('#supervisor-walkthrough-status')
    if (!state?.active || !state.current) {
      if (status) status.textContent = 'Start a shared walkthrough of the live Supervisor cards. The current card is identified on main before any action.'
      return
    }
    if (status) status.textContent = `${state.paused ? 'Paused' : 'Live'} · ${state.current.title} · ${state.total ? `${Math.max(1, state.items.findIndex(item => item.id === state.currentId) + 1)}/${state.total}` : '0 items'}\n${state.current.summary}`
  }
  recordingConsent(consent: boolean): void { const input = this.actionsSection.querySelector<HTMLInputElement>('#recording-consent'); if (input) input.checked = consent }
  lifelogState(state: LifelogHomeState, detail = ''): void {
    this.currentLifelog = state
    const pause = this.actionsSection.querySelector<HTMLButtonElement>('#pause-lifelog')
    if (pause) { pause.textContent = state === 'listening' || state === 'starting' ? 'Pause listening' : 'Resume listening'; pause.disabled = state === 'consent' || state === 'off' }
    const mark = this.actionsSection.querySelector<HTMLButtonElement>('#mark-moment'); if (mark) mark.disabled = state !== 'listening'
    const status = state === 'listening' ? 'Listening. Final text is saved on your main.' : state === 'paused' ? 'Paused by you. Microphone off; consent stays on.'
      : state === 'consent' ? 'Check the consent box once. Lifelog then listens whenever Agents is open on the glasses.' : state === 'starting' ? 'Starting…' : detail
    if (status) this.memoryStatus(state === 'listening', status)
  }
  private currentInbox: InboxItem[] = []
  inbox(items: InboxItem[]): void {
    this.currentInbox = items
    const root = this.actionsSection.querySelector('#proactive-items'); if (!root) return
    root.replaceChildren()
    for (const item of items) {
      const card = document.createElement('details'); card.className = 'ambient'
      const title = document.createElement('summary'); title.textContent = item.title
      card.append(title)
      if (item.safety || item.sameDecisionGroup?.count || item.prRef) {
        const meta = document.createElement('div'); meta.className = 'inbox-meta'
        if (item.safety) {
          const b = document.createElement('span'); b.className = `inbox-badge ${item.safety}`
          b.textContent = item.safety === 'hard_red_line' ? 'Needs confirm' : '1-tap safe'
          meta.append(b)
        }
        if (item.sameDecisionGroup?.count && item.sameDecisionGroup.count > 1) {
          const g = document.createElement('span'); g.className = 'inbox-badge'
          g.textContent = `Applies to ${item.sameDecisionGroup.count} threads`
          meta.append(g)
        }
        if (item.prRef) {
          const p = document.createElement('span'); p.className = 'inbox-badge'
          p.textContent = item.ciState ? `${item.prRef} · ${item.ciState}` : item.prRef
          meta.append(p)
        }
        card.append(meta)
      }
      const addField = (label: string, value?: string | null): void => {
        if (!value || !value.trim()) return
        const p = document.createElement('p'); p.className = 'inbox-field'
        const strong = document.createElement('strong'); strong.textContent = `${label}: `
        p.append(strong, document.createTextNode(value)); card.append(p)
      }
      const hasStructured = Boolean(item.goal || item.evidence || item.decision || item.recommendation)
      if (hasStructured) {
        addField('Goal', item.goal)
        addField('Where it stands', item.evidence)
        addField('Decision', item.decision)
        addField('Recommended', item.recommendation)
      } else {
        const summary = document.createElement('p'); summary.textContent = item.pmBrief && item.pmBrief !== item.summary ? `${item.pmBrief}\n${item.summary}` : item.summary
        card.append(summary)
      }
      const hasCardAct = Boolean(item.supervisor && item.cardId && item.primaryLabel)
      if (hasCardAct) {
        const isMergeCard = item.cardKind === 'merge_ready' || item.cardKind === 'pr_ready'
        const primaryIsFix = /fix ci|rebase/i.test(item.primaryLabel ?? '')
        const b = document.createElement('button'); b.textContent = isMergeCard && !primaryIsFix && item.prRef ? `${item.primaryLabel} (${item.prRef})` : item.primaryLabel!; b.className = 'answer'; b.dataset.cardOp = 'primary'; b.dataset.id = item.id; card.append(b)
        if (['failing', 'failure', 'error'].includes((item.ciState ?? '').toLowerCase()) && !primaryIsFix) {
          const fix = document.createElement('button'); fix.textContent = 'Have agent fix CI'; fix.className = 'answer'; fix.dataset.cardOp = 'fix_ci'; fix.dataset.id = item.id; card.append(fix)
        }
      }
      // Supervisor questions answer here: one button per fixed choice.
      const answers = item.supervisor ? (item.options ?? []).filter(o => o && o !== 'dismiss' && (!hasCardAct || o.toLowerCase() !== (item.primaryLabel ?? '').toLowerCase())) : []
      for (const option of answers) {
        const b = document.createElement('button'); b.textContent = option; b.className = 'answer'; b.dataset.answer = option; b.dataset.id = item.id; card.append(b)
      }
      if (hasCardAct || answers.length) { const status = document.createElement('p'); status.className = 'answer-status'; card.append(status) }
      for (const [op, text] of [['dismiss', 'Dismiss alert'], ['snooze', 'Snooze 1 hour'], ...(item.action === 'accept-task' ? [['accept-task', item.reminder ? 'Review reminder date & time' : 'Review and add user task']] : []), ...(item.action === 'complete-task' ? [['complete-task', 'Complete task on main']] : [])]) {
        const b = document.createElement('button'); b.textContent = text; b.dataset.inboxOp = op; b.dataset.id = item.id; card.append(b)
      }
      if (!hasCardAct && !answers.length && !['accept-task', 'complete-task'].includes(item.action)) { const p = document.createElement('p'); p.textContent = 'Review details and approve any actions on your main.'; card.append(p) }
      root.append(card)
    }
  }
  autoSend(enabled: boolean): void {
    this.sendOnStop = enabled
    const input = this.actionsSection.querySelector<HTMLInputElement>('#auto-send')
    if (input) input.checked = enabled
    this.interaction(this.interactionState)
  }
  draft(text: string | null, recovery?: 'speech' | 'delivery'): void {
    const panel = this.actionsSection.querySelector<HTMLElement>('#draft-review')
    if (panel) panel.hidden = text === null
    const title = panel?.querySelector('h2')
    if (title) title.textContent = recovery === 'delivery' ? 'Delivery uncertain · sending again may repeat actions' : recovery === 'speech' ? 'Recovered text · may be incomplete · not sent' : 'Review question · not sent'
    const send = panel?.querySelector('#send-draft')
    if (send) send.textContent = recovery === 'delivery' ? 'Send again (may repeat actions)' : 'Send question'
    const preview = this.actionsSection.querySelector('#draft-text')
    if (preview) preview.textContent = text ?? ''
  }
  requestActive(active: boolean): void {
    this.requestInProgress = active
    const cancel = this.actionsSection.querySelector<HTMLButtonElement>('#cancel-request')
    if (cancel) cancel.hidden = !active
    for (const selector of ['[data-action="ask"]', '[data-action="newConversation"]', '[data-action="unlink"]', '#last-answer', '#send-draft', '#rerecord-draft', '#discard-draft']) {
      const input = this.actionsSection.querySelector<HTMLButtonElement | HTMLInputElement>(selector)
      if (input) input.disabled = active
    }
    this.interaction(this.interactionState)
  }
  transcript(text: string): void { const node = this.actionsSection.querySelector('#live-transcript'); if (node) node.textContent = text }
  speechModel(model: SpeechModel): void { const select = this.actionsSection.querySelector<HTMLSelectElement>('#speech-model'); if (select) select.value = model }
  speechTransport(transport: 'relay' | 'direct'): void { const select = this.actionsSection.querySelector<HTMLSelectElement>('#speech-transport'); if (select) select.value = transport }
  speechTiming(text: string): void { const node = this.actionsSection.querySelector('#speech-timing'); if (node) node.textContent = text }
  displaySleeping(sleeping: boolean): void {
    const button = this.actionsSection.querySelector('#blank-display')
    if (button) button.textContent = sleeping ? 'Show display (or tap or swipe on the glasses)' : 'Quiet display (clock only)'
  }
  activity(text: string): void {
    const list = this.actionsSection.querySelector('#activity-log')
    if (!list) return
    const item = document.createElement('li'); item.textContent = `${new Date().toLocaleTimeString()} · ${text}`
    list.prepend(item)
    while (list.children.length > 12) list.lastChild?.remove()
  }
  history(entries: { question: string; at: string; thread?: 'agent' | 'supervisor' }[]): void {
    const root = this.actionsSection.querySelector('#recent-answers')
    if (!root) return
    root.replaceChildren()
    entries.map((entry, index) => ({ ...entry, index })).reverse().forEach(entry => {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'recent-answer'
      button.dataset.answer = String(entry.index)
      const timestamp = document.createElement('time')
      const date = new Date(entry.at)
      if (!Number.isNaN(date.getTime())) {
        timestamp.dateTime = date.toISOString()
        timestamp.textContent = `${date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} · ${date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`
      } else timestamp.textContent = 'Saved answer'
      const question = document.createElement('span')
      question.className = 'recent-question'
      question.textContent = entry.question
      const action = document.createElement('span')
      action.className = 'recent-resume'
      // Supervisor replies open to read; only agent answers resume a chat.
      action.textContent = entry.thread === 'supervisor' ? 'Supervisor · read answer →' : 'Resume conversation →'
      button.append(timestamp, question, action)
      root.append(button)
    })
  }
  preview(text: string): void { const root = this.actionsSection.querySelector('#answer-preview'); if (root) root.textContent = text }
}

function requiredSelect(root: HTMLElement, selector: string): HTMLSelectElement { const select = root.querySelector<HTMLSelectElement>(selector); if (!select) throw new Error('Missing speech selector'); return select }
function required(element: Element | null): HTMLElement { if (!(element instanceof HTMLElement)) throw new Error('Missing phone UI element'); return element }
function escapeHtml(value: string): string { return value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character] ?? character) }
function injectStyles(): void {
  const style = document.createElement('style')
  style.textContent = `
    [hidden]{display:none!important}
    .page-nav{grid-column:1/-1;display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px;position:sticky;top:0;z-index:2;background:#0d1110;padding:8px 0}.page-nav button{padding:10px 3px;font-size:13px;background:#17241d;color:#e5eee8;border-color:#3b5043}.page-nav button[aria-pressed="true"]{background:#54f59c;color:#07120c}#live-cues,#proactive-items,#lifelog-moments,#recent-answers{max-height:55vh;overflow-y:auto;overscroll-behavior:contain;display:grid;gap:12px}details:not([open])>:not(summary){display:none}summary{cursor:pointer;line-height:1.5}details[open]>summary{margin-bottom:12px}details button{margin:6px 0}#proactive-items:empty::before{content:'No inbox items yet.'}
    :root{color-scheme:dark;font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#0d1110;color:#f5f7f5}*{box-sizing:border-box}
    body{margin:0;min-height:100vh;background:radial-gradient(circle at top,#17352a,#0d1110 48%)}.shell{width:min(620px,100%);margin:0 auto;padding:28px 20px;display:grid;gap:20px}
    header{display:flex;align-items:end;justify-content:space-between}.brand{font-size:24px;font-weight:760}.eyebrow{color:#72f5ac;text-transform:uppercase;letter-spacing:.15em;font-size:11px}
    .card,.pair{background:rgba(28,34,31,.94);border:1px solid #30443a;border-radius:18px;padding:24px}.card{min-height:140px}h1{font-size:24px;margin:0 0 12px}h2{font-size:18px;margin:0 0 14px}p,footer,label{color:#aab7b0;line-height:1.5}.divider{text-align:center;color:#718078;border-top:1px solid #30443a;margin:22px 0;padding-top:18px}
    .pair{display:grid;gap:10px}.pair-row{display:grid;grid-template-columns:1fr auto;gap:10px}input,select{min-width:0;border:1px solid #41564b;background:#111814;color:#fff;border-radius:12px;padding:14px;font:inherit}#pair-code{font-size:20px;letter-spacing:.2em}
    .actions{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.ambient{grid-column:1/-1;min-width:0;display:grid;gap:14px;background:rgba(28,34,31,.94);border:1px solid #30443a;border-radius:18px;padding:20px}.ambient h2{margin:0}.ambient input[type="checkbox"]{width:auto}.ambient p{font-size:13px;margin:0;overflow-wrap:anywhere}button{appearance:none;min-height:48px;border:1px solid #54f59c;background:#54f59c;color:#07120c;border-radius:12px;padding:14px;font:inherit;font-weight:650;line-height:1.4;overflow-wrap:anywhere}
    .actions>button:not([data-action="ask"]){background:#17241d;border-color:#3b5043;color:#e5eee8}
    button:focus-visible,input:focus-visible,select:focus-visible{outline:2px solid #92ffc0;outline-offset:3px}button:disabled{opacity:.5;cursor:not-allowed}
    #recent-answers{display:grid;gap:12px;min-width:0}#recent-answers:empty{display:none}
    button.recent-answer{display:grid;gap:8px;width:100%;min-width:0;padding:16px;text-align:left;background:#121b16;border:1px solid #364d3e;color:#f0f5f1;font-size:15px;font-weight:500}
    .recent-answer time{font-size:12px;font-weight:400;color:#a4b6aa;line-height:1.4}.recent-question{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow:hidden;overflow-wrap:anywhere;line-height:1.5;font-weight:600}.recent-resume{font-size:12px;font-weight:500;color:#8bd6a8}
    @media(hover:hover){button.recent-answer:hover{background:#1b2b21;border-color:#6d967b}}button.recent-answer:active{background:#243b2c;border-color:#8bd6a8}
    #answer-preview:not(:empty){border-top:1px solid #364d3e;padding-top:18px;margin-top:4px;font-size:14px;line-height:1.65;white-space:pre-wrap}#answer-preview:empty{display:none}
    @media(max-width:360px){.shell{padding:20px 14px}.ambient{padding:16px}button{padding:12px;font-size:14px}}
    [data-home-mode]:not([data-home-mode="lifelog"]):not([data-home-mode="unified"]) .lifelog-only{display:none!important}
    #mode-picker{grid-column:1/-1}.mode-options{display:grid;gap:10px}.mode-options label{display:flex;gap:12px;align-items:flex-start;padding:12px;border:1px solid #30443a;border-radius:12px;cursor:pointer}.mode-options label:has(input:checked){border-color:#54f59c;background:#17241d}.mode-options input{margin-top:4px;width:20px;height:20px;flex-shrink:0}
    button.secondary{grid-column:1/-1;background:transparent;color:#dde5e0;border-color:#41564b}footer{font-size:12px;text-align:center;padding:10px 24px}code{word-break:break-all;color:#d9eee2}`
  style.textContent += experienceStyles
  document.head.appendChild(style)
}
