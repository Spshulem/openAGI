import { z } from 'zod'
import type { KeyValueStorage } from '../storage/recovery-store'

export type HomeMode = 'unified' | 'talk' | 'lifelog' | 'supervisor'
export type ConversationThread = 'agent' | 'supervisor'
const ConsentSchema = z.object({ id: z.string().min(1).max(200), grantedAt: z.number().finite().nullable().default(null), until: z.number().finite().nullable().default(null) })
export type SavedConsent = z.infer<typeof ConsentSchema>

const StateSchema = z.object({
  version: z.literal(2),
  nodeId: z.string().uuid(),
  nodeToken: z.string().min(16).max(4_096).nullable(),
  node: z.object({ id: z.string().uuid(), name: z.string(), platform: z.literal('even_g2'), enrolledAt: z.string() }).nullable(),
  conversationId: z.string().uuid().nullable(),
  continuation: z.string().max(200).nullable().default(null),
  interfaceStyle: z.enum(['focused', 'classic']).default('focused'),
  savedDraft: z.string().max(4000).default(''),
  pendingRequest: z.object({ id: z.string().max(80), conversationId: z.string().uuid(), continuation: z.string().max(200).nullable(), text: z.string().max(4000).nullable(), origin: z.string().url(), thread: z.enum(['agent', 'supervisor']).nullable().default(null) }).nullable().default(null),
  // Unified Glance Deck combines Talk, Supervisor pings/cards, and optional
  // consented Lifelog/Live Cues on one home; legacy modes remain selectable.
  homeMode: z.enum(['unified', 'talk', 'lifelog', 'supervisor']).default('unified'),
  // The owner's standing recording consent, given once on the phone and kept
  // until they uncheck it, delete memory, or unpair.
  recordingConsent: z.boolean().default(false),
  // Main's grant for that consent. Persistent; main revokes only on request.
  lifelogConsent: ConsentSchema.nullable().default(null),
  transcriptVisible: z.boolean().default(false),
  liveCuesEnabled: z.boolean().default(false),
  lastAgentOrigin: z.string().url().nullable().default(null),
  wakePhrase: z.string().trim().min(1).max(40).default('open agi'),
  speechModel: z.enum(['openai-buffered', 'nova-3', 'nova-2']).default('openai-buffered'),
  speechTransport: z.enum(['relay', 'direct']).default('relay'),
  autoSend: z.boolean().default(true),
  connectionMode: z.enum(['enrollment', 'direct']).default('enrollment'),
  agentOrigin: z.string().url().nullable().default(null),
  history: z.array(z.object({ conversationId: z.string().uuid(), continuation: z.string().max(200).nullable().default(null), question: z.string(), reply: z.string(), at: z.string(), thread: z.enum(['agent', 'supervisor']).default('agent') })).max(30).default([]),
})
export type OpenAGIState = z.infer<typeof StateSchema>
const KEY = 'openagi.g2.state.v2'

// Before 0.5 the home was 'ask' or 'supervisor' plus separate lifelog,
// listening, tap and hold switches. Keep the mode the owner was using; an
// active consented lifelog becomes the standing consent, and main's grant is
// re-read on start rather than trusted from the old 4-hour record.
export function migrateState(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const old = raw as Record<string, unknown>
  // Every 0.5 state is written with recordingConsent.
  if (Object.hasOwn(old, 'recordingConsent')) return raw
  const lifelog = old.lifelogEnabled === true
  const homeMode = old.homeMode === 'supervisor' ? 'supervisor' : lifelog ? 'lifelog' : 'talk'
  return { ...old, homeMode, recordingConsent: homeMode === 'lifelog' && Boolean(old.lifelogConsent), lifelogConsent: null }
}

function empty(nodeId: string = crypto.randomUUID(), preferences?: Pick<OpenAGIState, 'homeMode' | 'wakePhrase' | 'speechModel' | 'speechTransport' | 'autoSend' | 'transcriptVisible' | 'lastAgentOrigin'>): OpenAGIState {
  return {
    transcriptVisible: preferences?.transcriptVisible ?? false, liveCuesEnabled: false, lastAgentOrigin: preferences?.lastAgentOrigin ?? null,
    version: 2, nodeId, nodeToken: null, node: null, conversationId: null,
    continuation: null, interfaceStyle: 'focused', savedDraft: '', pendingRequest: null,
    homeMode: preferences?.homeMode ?? 'unified', recordingConsent: false, lifelogConsent: null,
    wakePhrase: preferences?.wakePhrase ?? 'open agi',
    speechModel: preferences?.speechModel ?? 'openai-buffered',
    speechTransport: preferences?.speechTransport ?? 'relay',
    autoSend: preferences?.autoSend ?? true,
    connectionMode: 'enrollment', agentOrigin: null, history: [],
  }
}

export class OpenAGIStore {
  private state: OpenAGIState = empty()
  private writes: Promise<void> = Promise.resolve()
  constructor(private readonly storage: KeyValueStorage) {}
  async load(): Promise<OpenAGIState> {
    const raw = await this.storage.get(KEY)
    if (!raw) return this.snapshot()
    try { this.state = StateSchema.parse(migrateState(JSON.parse(raw))) } catch { await this.clearCredential() }
    return this.snapshot()
  }
  snapshot(): OpenAGIState { return structuredClone(this.state) }
  // Supervisor replies are kept apart from the agent chat they never joined.
  async remember(question: string, reply: string, thread: ConversationThread = 'agent'): Promise<void> {
    if (!this.state.conversationId) return
    await this.update({ history: [...this.state.history, { conversationId: this.state.conversationId, continuation: this.state.continuation, question: question.slice(0, 4000), reply: reply.slice(0, 16000), at: new Date().toISOString(), thread }].slice(-30) })
  }
  update(patch: Partial<Omit<OpenAGIState, 'version'>>): Promise<OpenAGIState> {
    const savedPatch = structuredClone(patch)
    const result = this.writes.then(() => this.persistUpdate(savedPatch))
    this.writes = result.then(() => undefined, () => undefined)
    return result
  }
  private async persistUpdate(patch: Partial<Omit<OpenAGIState, 'version'>>): Promise<OpenAGIState> {
    const changedMain = patch.agentOrigin !== undefined && patch.agentOrigin !== this.state.agentOrigin
    const changedCredential = patch.nodeToken !== undefined && patch.nodeToken !== this.state.nodeToken
    const next = StateSchema.parse({ ...this.state, ...patch, ...(patch.agentOrigin ? { lastAgentOrigin: patch.agentOrigin } : {}), ...(changedMain || changedCredential ? { liveCuesEnabled: false, history: [], continuation: null, pendingRequest: null, savedDraft: '', lifelogConsent: null } : {}), version: 2 })
    await this.storage.set(KEY, JSON.stringify(next))
    this.state = next
    return this.snapshot()
  }
  async clearCredential(): Promise<void> {
    const result = this.writes.then(async () => {
      const next = empty(this.state.nodeId, this.state)
      await this.storage.set(KEY, JSON.stringify(next))
      this.state = next
    })
    this.writes = result.catch(() => undefined)
    await result
  }
}
