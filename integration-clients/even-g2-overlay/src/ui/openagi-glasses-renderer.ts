import type { AgentsDisplaySurface, G2DisplayFrame, G2DisplayPhase } from '../openagi/display-controller'

export type LifelogHomeState = 'off' | 'consent' | 'starting' | 'listening' | 'paused' | 'waiting'

export interface GlanceHomeFrame {
  supervisorCount: number
  lead?: string | null
  lifelogActive?: boolean
  lifelogState?: LifelogHomeState
  cueTitle?: string | null
  cueBrief?: string | null
  pingLabel?: string | null
  pingTitle?: string | null
  pingBrief?: string | null
}

export interface NeedsYouCardFrame {
  header?: string | null
  title: string
  body: string
  recommendation?: string | null
  prStories?: string[]
  sameDecisionCount?: number
  freshness?: string | null
  index: number
  total: number
  prRef?: string | null
  actionLabel: string
  confirmRequired?: boolean
}

export class OpenAGIGlassesRenderer {
  private sleeping = false
  private sendOnStop = true
  private pendingInbox = 0
  private who = 'Agent'
  private supLead: string | null = null
  private supCard: string | null = null
  private flashTimer: ReturnType<typeof setTimeout> | undefined
  private stopHint(): string { return this.sendOnStop ? 'Tap: stop and send' : 'Tap: stop and review' }
  private inboxLine(): string { return this.pendingInbox ? `Swipe up: Inbox (${this.pendingInbox})\n` : '' }
  private showTranscript = false
  private liveWords = ''
  transcriptVisible(visible: boolean): void { this.showTranscript = visible }
  liveTranscript(text: string): void { this.liveWords = text }
  passive(retaining: boolean): void {
    void retaining
    this.show(this.showTranscript ? tail(this.liveWords || 'Waiting for speech…', 260) : ' ', false, 'listening')
  }
  inboxCount(count: number): void { this.pendingInbox = count }
  autoSend(enabled: boolean): void { this.sendOnStop = enabled }
  /** Who answers in this mode: the agent, or the supervisor. */
  speaker(name: string): void { this.who = name }
  /** Concise PM card brief shown on Supervisor home and in the Supervisor deck. */
  supervisorLead(brief: string | null): void { this.supLead = brief }
  supervisorCard(brief: string | null): void { this.supCard = brief }
  private latestFrame: G2DisplayFrame = { header: ' ', body: '', footer: ' ', immediate: false }
  constructor(private readonly surface: AgentsDisplaySurface) {}
  requestExit(): Promise<boolean> { return this.surface.requestExit() }
  private emit(frame: G2DisplayFrame): void {
    if (this.surface.showFrame) {
      this.surface.showFrame(frame)
      return
    }
    const combined = [frame.header?.trim(), frame.body, frame.footer?.trim()].filter(Boolean).join('\n\n')
    const out = frame.body === ' ' && !frame.header?.trim() && !frame.footer?.trim() ? ' ' : combined
    if (frame.phase !== undefined) this.surface.show(out, Boolean(frame.immediate), frame.phase)
    else this.surface.show(out, Boolean(frame.immediate))
  }
  private show(text: string, reset: boolean, phase?: boolean | G2DisplayPhase): void {
    clearTimeout(this.flashTimer); this.flashTimer = undefined
    this.latestFrame = phase !== undefined
      ? { header: ' ', body: text, footer: ' ', immediate: reset, phase }
      : { header: ' ', body: text, footer: ' ', immediate: reset }
    if (!this.sleeping) this.emit(this.latestFrame)
  }
  private showFrame(header: string, body: string, footer: string, immediate: boolean, phase?: boolean | G2DisplayPhase): void {
    clearTimeout(this.flashTimer); this.flashTimer = undefined
    this.latestFrame = phase !== undefined
      ? { header, body, footer, immediate, phase }
      : { header, body, footer, immediate }
    if (!this.sleeping) this.emit(this.latestFrame)
  }
  sleep(value: boolean): void {
    this.sleeping = value
    // Quiet display: a blank page with only the still clock. The native page
    // and its gestures stay; this is not hardware power-off.
    if (value) this.emit({ header: ' ', body: ' ', footer: ' ', immediate: false, phase: 'idle' })
    else this.emit(this.latestFrame)
  }
  /** A short notice for an ignored gesture; the previous screen comes back. */
  flash(title: string, detail: string, ms = 2500): void {
    const previous = this.latestFrame
    this.showFrame(title.slice(0, 48), tail(detail, 200), ' ', true)
    const shown = this.latestFrame
    this.flashTimer = setTimeout(() => {
      this.flashTimer = undefined
      if (this.latestFrame !== shown) return
      this.latestFrame = previous
      if (!this.sleeping) this.emit(previous)
    }, ms)
  }
  transcript(text: string): void {
    this.liveWords = text
    this.showFrame(this.who, this.showTranscript ? tail(text, 240) : 'Listening…', this.stopHint(), false, 'listening')
  }
  cue(title: string, brief: string): void {
    this.showFrame(`CUE · ${title.slice(0, 38)}`, brief.slice(0, 200), 'Tap: expand · Hold: ask · ↓ Dismiss', false, 'listening')
  }
  cueDetail(text: string, page: number, total: number): void {
    const isLast = page + 1 >= total
    this.showFrame(`CUE · ${page + 1}/${total}`, text, `${isLast ? 'Tap: follow up' : 'Tap: next'} · Hold: ask · 2x: back`, true, 'listening')
  }
  // Only the small status word changes while a cue is checked.
  checkingCue(): void { this.show(this.showTranscript ? tail(this.liveWords || ' ', 260) : ' ', false, 'checking') }
  unpaired(): void {
    this.showFrame('OpenAGI', '1. Install OpenAGI on your computer.\n2. Open Agents setup on your phone.\n3. Check your server and enter its code.', 'Double-tap: exit', true)
  }
  pairing(): void {
    this.showFrame('Agents', 'Pair OpenAGI or add an agent URL + token on the phone screen.', 'Finish on phone', true)
  }
  glanceHome(frame: GlanceHomeFrame): void {
    if (frame.pingTitle) {
      this.showFrame(
        (frame.pingLabel || 'SUPERVISOR PING').slice(0, 44),
        `${frame.pingTitle.slice(0, 100)}${frame.pingBrief ? `\n${frame.pingBrief.slice(0, 130)}` : ''}`,
        'Tap: open card · Hold: talk · ↓ Dismiss',
        true,
        frame.lifelogActive ? 'listening' : 'idle',
      )
      return
    }
    if (frame.cueTitle && frame.cueBrief) {
      this.showFrame(
        `CUE · ${frame.cueTitle.slice(0, 38)}`,
        frame.cueBrief.slice(0, 200),
        'Tap: expand · Hold: ask · ↓ Dismiss',
        false,
        frame.lifelogActive ? 'listening' : 'idle',
      )
      return
    }
    const header = frame.supervisorCount > 0
      ? `OPENAGI · ${frame.supervisorCount} waiting`
      : frame.lifelogActive ? 'OPENAGI · LIFELOG' : 'OPENAGI'
    const phase: G2DisplayPhase = frame.lifelogState === 'paused' ? 'paused'
      : frame.lifelogState === 'waiting' ? 'interrupted'
        : frame.lifelogActive ? 'listening' : 'idle'
    const body = frame.lead
      ? frame.lead.slice(0, 220)
      : frame.lifelogState === 'listening'
        ? (this.showTranscript ? tail(this.liveWords || 'Waiting for speech…', 220) : ' ')
        : frame.supervisorCount > 0
          ? `${frame.supervisorCount} item${frame.supervisorCount === 1 ? '' : 's'} waiting for you.`
          : 'Ready. Tap or hold to talk.'
    const inboxHint = frame.supervisorCount > 0 ? `↑ Needs You (${frame.supervisorCount})` : this.pendingInbox ? `↑ Inbox (${this.pendingInbox})` : '↑ Inbox'
    const footer = `Tap: talk · ${inboxHint} · ↓ Controls`
    this.showFrame(header, body, footer, true, phase)
  }
  needsYouCard(frame: NeedsYouCardFrame): void {
    const pos = `${frame.index}/${frame.total}`
    const defaultHeader = frame.sameDecisionCount && frame.sameDecisionCount > 1
      ? `SAME DECISION (${frame.sameDecisionCount}) · ${pos}`
      : `NEEDS YOU ${pos}${frame.prRef ? ` · ${frame.prRef}` : ''}`
    const header = (frame.header || defaultHeader).slice(0, 44)
    const stories = frame.prStories?.length ? `\n${frame.prStories.slice(0, 3).map(s => `• ${s.slice(0, 64)}`).join('\n')}` : ''
    const rec = frame.recommendation ? `\nRec: ${frame.recommendation.slice(0, 90)}` : ''
    const fresh = frame.freshness ? ` · ${frame.freshness.slice(0, 20)}` : ''
    const body = `${frame.title.slice(0, 90)}\n${frame.body.slice(0, stories ? 90 : 140)}${stories}${rec}`
    const tapText = frame.confirmRequired ? `Tap: review (${frame.actionLabel})` : `Tap: ${frame.actionLabel}`
    this.showFrame(header, body, `${tapText.slice(0, 46)}${fresh} · ↑↓: next`.slice(0, 56), true)
  }
  pingNotice(label: string, title: string, brief?: string | null): void {
    this.showFrame(
      label.slice(0, 44),
      `${title.slice(0, 100)}${brief ? `\n${brief.slice(0, 130)}` : ''}`,
      'Tap: open card · Hold: talk · ↓ Dismiss',
      true,
    )
  }
  supervisorHome(questions: number): void {
    if (questions > 0 && this.supLead) {
      this.showFrame(`Supervisor (${questions})`, this.supLead.slice(0, 220), 'Tap/Hold: talk · ↑ Act · ↓ Status · 2x: exit', true)
      return
    }
    this.showFrame('Supervisor', 'Ready for questions, PR checks, and thread status.', `Tap/Hold: talk · ↑ Needs You (${questions}) · ↓ Status`, true)
  }
  supervisorWalkthrough(title: string, summary: string, item: number, total: number, paused: boolean): void {
    this.showFrame(
      `Needs You ${item}/${total}`,
      `${title.slice(0, 100)}\n${summary.slice(0, 170)}`,
      paused ? 'Paused · tap phone to resume' : 'Tap: actions · Hold: talk · ↑↓: move · 2x: back',
      true,
    )
  }
  home(device?: string): void {
    this.showFrame(
      `Talk${device ? ` · ${device}` : ''}`,
      `Tap: talk to agent\nTap again: ${this.sendOnStop ? 'send' : 'review'}\n${this.inboxLine()}Swipe down: Recent`,
      'Double-tap: exit',
      true,
    )
  }
  lifelogHome(state: LifelogHomeState, detail = ''): void {
    if (state === 'consent') {
      this.showFrame('Lifelog needs your consent', 'Nothing is recorded until you agree.\n\nSwipe down: give consent\nTap: talk to agent', `${this.inboxLine().replace(/\n/g, ' · ')}Double-tap: exit`, true, 'idle')
      return
    }
    const title = state === 'paused' ? 'Lifelog paused' : state === 'waiting' ? 'Lifelog · mic off' : 'Lifelog'
    const body = state === 'paused' ? 'Microphone off. Consent stays on.'
      : state === 'waiting' ? tail(detail || 'Resumes automatically.', 140) : 'Starting the microphone…'
    const phase: G2DisplayPhase = state === 'paused' ? 'paused' : state === 'waiting' ? 'interrupted' : 'idle'
    this.showFrame(title, `${body}\n\nTap: talk to agent\n${state === 'paused' ? 'Swipe down: resume or stop' : 'Swipe down: controls'}`, `${this.inboxLine().replace(/\n/g, ' · ')}Double-tap: exit`, true, phase)
  }
  recent(question: string, position: number, total: number): void {
    this.showFrame(`Recent · ${position}/${total}`, question.slice(0, 220), 'Swipe: choose · Tap: open · 2x: back', true)
  }
  inbox(text: string, item: number, total: number, page: number, pages: number): void {
    this.showFrame(`Inbox ${item}/${total} · ${page}/${pages}`, text, 'Swipe: read · Tap: actions · 2x: list', true)
  }
  inboxList(title: string, item: number, total: number): void {
    const brief = this.supCard; this.supCard = null
    if (brief) {
      this.showFrame(`Supervisor ${item}/${total}`, `${title.slice(0, 90)}\n${brief.slice(0, 140)}`, 'Tap: open · Hold: talk · ↑↓: next', true)
      return
    }
    this.showFrame(`Inbox ${item}/${total}`, title.slice(0, 180), 'Swipe: choose · Tap: open · 2x: back', true)
  }
  notice(label: string, title: string): void {
    this.showFrame(label.slice(0, 44), title.slice(0, 180), ' ', false)
  }
  inboxAction(label: string, title: string, confirming = false): void {
    this.showFrame(
      `${confirming ? 'Confirm: ' : ''}${label}`.slice(0, 44),
      title.slice(0, 180),
      confirming ? 'Tap: confirm · 2x: cancel' : 'Swipe: choose · Tap: select · 2x: back',
      true,
    )
  }
  listening(): void {
    this.liveWords = ''
    this.showFrame(this.who, 'Listening… (max 30s)', this.stopHint(), true, 'listening')
  }
  thinking(question?: string): void {
    this.showFrame(this.who, question ? tail(question, 260) : 'Transcribing your question…', 'Thinking…', true, 'thinking')
  }
  review(text: string, page: number, pages: number, recovery?: 'speech' | 'delivery'): void {
    const title = recovery === 'delivery' ? 'Delivery uncertain' : recovery === 'speech' ? 'Recovered · not sent' : 'Review · not sent'
    this.showFrame(`${title} · ${page + 1}/${pages}`, text, `Tap: ${recovery === 'delivery' ? 'send again' : 'send'} · ↑↓: read · 2x: keep draft`, true)
  }
  confirmCancel(): void {
    this.showFrame('Stop this request?', 'Completed actions cannot be undone.', 'Tap: stop · Double-tap: keep waiting', true)
  }
  progress(stage: string, detail: string, partial = '', activity = ''): void {
    const content = partial || `${stage.slice(0, 58)}\n\n${activity || 'Waiting for the next update…'}`
    this.showFrame(`${this.who} · ${detail.split(' · ')[0]}`, content, '↑↓: read · Tap: activity · Cancel on phone', false, 'thinking')
  }
  fleetStatus(page: string, pageIndex: number, pages: number): void {
    const last = pageIndex + 1 >= pages
    this.showFrame(`Status · ${pageIndex + 1}/${pages}`, page, `Tap: talk · ${last ? '↓ Quiet display' : '↑↓: pages'} · 2x: back`, true)
  }
  answer(page: string, pageIndex: number, pages: number): void {
    this.showFrame(`${this.who} · ${pageIndex + 1}/${pages}`, page, 'Tap: follow up · Hold: ask · ↑↓: pages · 2x: back', true)
  }
  message(title: string, detail: string): void {
    this.showFrame(title.slice(0, 44), tail(detail, 260), 'Tap: continue', true)
  }
}

function tail(text: string, max: number): string { return text.length <= max ? text : `…${text.slice(-(max - 1))}` }
