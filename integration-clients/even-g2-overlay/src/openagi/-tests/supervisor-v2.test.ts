import { afterEach, expect, it, vi } from 'vitest'
import { OpenAGIG2App } from '../../app/openagi-g2-app'
import { OpenAGIStore } from '../store'
import type { InboxItem } from '../proactive'

afterEach(() => vi.useRealTimers())

async function setup(answerResult: Record<string, unknown> = { ok: true, outcome: 'delivered', retry: false, fannedOutCount: 2, autoAdvance: true, detail: 'Delivered to 2 threads.' }) {
  let saved: string | null = null
  const store = new OpenAGIStore({
    get: () => Promise.resolve(saved),
    set: (_k, v) => { saved = v; return Promise.resolve() },
    remove: () => { saved = null; return Promise.resolve() },
  })
  await store.update({
    connectionMode: 'direct',
    nodeToken: 'v2-test-scoped-token',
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
  const audio = { active: false, start: vi.fn(() => Promise.resolve()), stop: vi.fn(() => Promise.resolve()) }
  const feedItems: { current: InboxItem[] } = { current: [] }
  const proactive = vi.fn((body: { op: string }) => {
    if (body.op === 'answer') {
      feedItems.current = feedItems.current.filter(i => i.id !== 'o-group')
      return Promise.resolve(answerResult)
    }
    return Promise.resolve({ items: feedItems.current, settings: { enabled: true, categories: ['approvals'], retentionDays: 1, quietStart: 22, quietEnd: 8, timeZone: 'UTC', maxPerHour: 5, supervisorOnly: false } })
  })
  const api = {
    configureExperience: vi.fn(() => Promise.resolve(null)),
    proactive,
    askText: vi.fn((text: string) => Promise.resolve({ question: text, reply: 'Done.', sessionId: 's1' })),
    ask: vi.fn(() => Promise.resolve({ question: 'q', reply: 'a', sessionId: 's1' })),
    liveCue: vi.fn(),
    readThread: vi.fn(() => Promise.resolve({ thread: 'agent', messages: [], nextBefore: null })),
  }
  type Args = ConstructorParameters<typeof OpenAGIG2App>
  const app = new OpenAGIG2App(api as unknown as Args[0], store, audio, renderer as unknown as Args[3], phone as unknown as Args[4], [])
  await app.boot()
  return { app, renderer, proactive, feedItems }
}

it('executes safe grouped decisions in 1 tap, renders SAME DECISION count + prStories, and auto-advances', async () => {
  vi.useFakeTimers()
  const { app, renderer, proactive, feedItems } = await setup()
  try {
    const safeGroup: InboxItem = {
      id: 'o-group',
      questionId: 'fq_1',
      title: 'Use compact summary?',
      summary: 'Applies to 2 threads',
      category: 'approvals',
      action: 'answer-fleet',
      supervisor: true,
      important: true,
      seen: false,
      options: ['Compact', 'Detailed'],
      prStories: ['acme/app#10: Shorter daily recap'],
      sameDecisionGroup: { count: 2, questionIds: ['fq_1', 'fq_2'], threads: [{ questionId: 'fq_1', threadKey: 't1', title: 'acme/app' }, { questionId: 'fq_2', threadKey: 't2', title: 'acme/api' }] },
      safety: 'safe',
      autoAdvance: true,
    }
    const hardMerge: InboxItem = {
      id: 'card:pr-42',
      cardId: 'pr-42',
      cardKind: 'merge_ready',
      prRef: 'acme/app#42',
      primaryLabel: 'Merge PR',
      title: 'Merge PR #42?',
      summary: 'CI green',
      category: 'approvals',
      action: 'act-fleet-card',
      supervisor: true,
      important: true,
      seen: false,
      options: [],
      safety: 'hard_red_line',
      autoAdvance: false,
    }
    feedItems.current = [safeGroup, hardMerge]
    app.proactive.items = [safeGroup, hardMerge]
    app.scrollUp()
    expect(renderer.needsYouCard).toHaveBeenLastCalledWith(expect.objectContaining({
      sameDecisionCount: 2,
      prStories: ['acme/app#10: Shorter daily recap'],
      confirmRequired: false,
    }))
    await vi.advanceTimersByTimeAsync(500)
    app.tap() // open action menu
    await vi.advanceTimersByTimeAsync(500)
    app.tap() // 1-tap executes safe answer directly without inbox-confirm!
    await vi.advanceTimersByTimeAsync(20)
    expect(proactive).toHaveBeenCalledWith(expect.objectContaining({ op: 'answer', id: 'o-group', answer: 'Compact' }), expect.anything())
    // Auto-advanced straight to the Hard Red Line merge card!
    expect(renderer.needsYouCard).toHaveBeenLastCalledWith(expect.objectContaining({
      prRef: 'acme/app#42',
      confirmRequired: true,
    }))
    await vi.advanceTimersByTimeAsync(500)
    app.tap() // open action menu on merge card
    await vi.advanceTimersByTimeAsync(500)
    app.tap() // MUST stop at inbox-confirm!
    expect(renderer.inboxAction).toHaveBeenLastCalledWith('Merge PR (acme/app#42)', 'Merge PR #42?', true)
  } finally { await app.systemExit() }
})
