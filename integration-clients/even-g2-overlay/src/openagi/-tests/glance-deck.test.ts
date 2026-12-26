import { afterEach, expect, it, vi } from 'vitest'
import { OpenAGIG2App } from '../../app/openagi-g2-app'
import { OpenAGIStore } from '../store'
import type { InboxItem } from '../proactive'

afterEach(() => vi.useRealTimers())

async function setup() {
  let saved: string | null = null
  const store = new OpenAGIStore({
    get: () => Promise.resolve(saved),
    set: (_k, v) => { saved = v; return Promise.resolve() },
    remove: () => { saved = null; return Promise.resolve() },
  })
  await store.update({
    connectionMode: 'direct',
    nodeToken: 'unified-test-scoped-token',
    agentOrigin: 'https://main.example.com',
    conversationId: crypto.randomUUID(),
  })
  const renderer = {
    glanceHome: vi.fn(),
    needsYouCard: vi.fn(),
    pingNotice: vi.fn(),
    home: vi.fn(),
    supervisorHome: vi.fn(),
    lifelogHome: vi.fn(),
    inboxList: vi.fn(),
    inbox: vi.fn(),
    inboxAction: vi.fn(),
    cue: vi.fn(),
    cueDetail: vi.fn(),
    checkingCue: vi.fn(),
    liveTranscript: vi.fn(),
    transcriptVisible: vi.fn(),
    listening: vi.fn(),
    thinking: vi.fn(),
    progress: vi.fn(),
    answer: vi.fn(),
    message: vi.fn(),
    notice: vi.fn(),
    flash: vi.fn(),
    fleetStatus: vi.fn(),
    recent: vi.fn(),
    review: vi.fn(),
    sleep: vi.fn(),
    autoSend: vi.fn(),
    speaker: vi.fn(),
    inboxCount: vi.fn(),
    supervisorLead: vi.fn(),
    supervisorCard: vi.fn(),
    requestExit: vi.fn(() => Promise.resolve(true)),
  }
  const phone = {
    set: vi.fn(),
    paired: vi.fn(),
    savedServer: vi.fn(),
    interfaceStyle: vi.fn(),
    homeMode: vi.fn(),
    recordingConsent: vi.fn(),
    speechModel: vi.fn(),
    speechTransport: vi.fn(),
    autoSend: vi.fn(),
    transcriptVisible: vi.fn(),
    liveCuesEnabled: vi.fn(),
    lifelogState: vi.fn(),
    history: vi.fn(),
    mainInbox: vi.fn(),
    inbox: vi.fn(),
    activity: vi.fn(),
    cue: vi.fn(),
    cueStatus: vi.fn(),
    preview: vi.fn(),
    transcript: vi.fn(),
    requestActive: vi.fn(),
    pendingQuestion: vi.fn(),
    draft: vi.fn(),
    memoryStatus: vi.fn(),
    proactiveSettings: vi.fn(),
  }
  const audio = { active: false, start: vi.fn(async () => {}), stop: vi.fn(async () => {}) }
  const api = {
    configureExperience: vi.fn(() => Promise.resolve(null)),
    proactive: vi.fn(() => Promise.resolve({ items: [], settings: { enabled: true, categories: ['approvals'], retentionDays: 1, quietStart: 22, quietEnd: 8, timeZone: 'UTC', maxPerHour: 5, supervisorOnly: false } })),
    askText: vi.fn((text: string) => Promise.resolve({ question: text, reply: 'Done.', sessionId: 's1' })),
    ask: vi.fn(() => Promise.resolve({ question: 'q', reply: 'a', sessionId: 's1' })),
    liveCue: vi.fn(),
    readThread: vi.fn(() => Promise.resolve({ thread: 'agent', messages: [], nextBefore: null })),
  }
  type Args = ConstructorParameters<typeof OpenAGIG2App>
  const app = new OpenAGIG2App(api as unknown as Args[0], store, audio, renderer as unknown as Args[3], phone as unknown as Args[4], [])
  await app.boot()
  return { app, store, renderer, phone, audio, api }
}

it('defaults fresh installs to unified Glance Deck and opens Needs You directly on swipe up', async () => {
  vi.useFakeTimers()
  const { app, store, renderer } = await setup()
  try {
    expect(store.snapshot().homeMode).toBe('unified')
    const card: InboxItem = {
      id: 'card:pr-99',
      cardId: 'pr-99',
      cardKind: 'merge_ready',
      prRef: 'acme/app#99',
      primaryLabel: 'Merge PR',
      pmBrief: 'All checks green.',
      title: 'Merge PR #99?',
      summary: 'Adds unified G2 glance deck',
      category: 'approvals',
      action: 'act-fleet-card',
      supervisor: true,
      important: true,
      seen: false,
      options: [],
    }
    app.proactive.items = [card]
    app.scrollUp()
    expect(renderer.needsYouCard).toHaveBeenLastCalledWith(expect.objectContaining({
      index: 1,
      total: 1,
      prRef: 'acme/app#99',
      actionLabel: 'Merge PR',
      confirmRequired: true,
    }))
    await vi.advanceTimersByTimeAsync(500)
    app.tap()
    expect(renderer.inboxAction).toHaveBeenLastCalledWith('Merge PR (acme/app#99)', 'Merge PR #99?', false)
    app.doubleTap()
    await Promise.resolve()
    expect(renderer.needsYouCard).toHaveBeenCalledTimes(2)
    app.doubleTap()
    await Promise.resolve()
    expect(renderer.glanceHome).toHaveBeenCalled()
  } finally { await app.systemExit() }
})

it('keeps Supervisor pings pinned past 4.5s and opens the pinged card on tap', async () => {
  vi.useFakeTimers()
  const { app, renderer, audio } = await setup()
  try {
    const ping: InboxItem = {
      id: 'o-ping',
      cardId: 'q:fq_ping',
      title: 'Approve staging deploy?',
      summary: 'Build green',
      category: 'approvals',
      action: 'answer-fleet',
      supervisor: true,
      important: true,
      seen: false,
      options: ['Yes', 'Later'],
    }
    app.proactive.items = [ping]
    ;(app as unknown as { showNotice(item: InboxItem): void }).showNotice(ping)
    expect(renderer.pingNotice).toHaveBeenLastCalledWith('Supervisor question', 'Approve staging deploy?', null)
    // Wait far past the old 4.5s vanish timeout.
    await vi.advanceTimersByTimeAsync(15_000)
    app.tap()
    // Tap opened the card directly instead of launching the microphone!
    expect(audio.start).not.toHaveBeenCalled()
    expect(renderer.needsYouCard).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Approve staging deploy?' }))
  } finally { await app.systemExit() }
})

it('keeps expanded Live Cues open without auto-dismiss and seeds voice follow-up on last-page tap', async () => {
  vi.useFakeTimers()
  const { app, renderer, api } = await setup()
  try {
    const cue = { id: 'c1', kind: 'answer' as const, title: 'Olympia', brief: 'Capital of Washington.', detail: 'Olympia has been the state capital since 1853.', at: Date.now() }
    ;(app as unknown as { activeCue: typeof cue; lastCue: typeof cue; mode: string }).activeCue = cue
    ;(app as unknown as { lastCue: typeof cue }).lastCue = cue
    await vi.advanceTimersByTimeAsync(500)
    app.tap()
    expect(renderer.cueDetail).toHaveBeenLastCalledWith(expect.stringContaining('Olympia'), 0, 1)
    renderer.glanceHome.mockClear()
    // Even after 2 minutes, an expanded cue never vanishes.
    await vi.advanceTimersByTimeAsync(120_000)
    expect(renderer.glanceHome).not.toHaveBeenCalled()
    // Last-page tap captures cue follow-up context.
    app.tap()
    await vi.advanceTimersByTimeAsync(10)
    const ctx = (app as unknown as { cueFollowupContext: string | null }).cueFollowupContext
    expect(ctx).toContain('Olympia')
    expect(api.askText).not.toHaveBeenCalled()
  } finally { await app.systemExit() }
})
