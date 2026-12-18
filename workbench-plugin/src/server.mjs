/**
 * Supervisor server code (V8 isolate inside workbench-server):
 * - Periodically scans reachable item sessions for errors/stalls and opens deduplicated proposals
 * - Reacts to `session.turn_finished` failures
 * - In `auto` mode, wakes the owner's `agent_role = "supervisor"` thread via `wb.agents.wakeRole`
 * - Injects active precedents & charters via `wb.turn` ONLY for `agent_role === "supervisor"`
 * - Serves `supervisor__triage_fleet`, `supervisor__list_proposals`, `supervisor__resolve_proposal`,
 *   `supervisor__list_precedents`, `supervisor__save_precedent`, `supervisor__list_contracts`,
 *   and `supervisor__list_charters`
 */

const STALL_MS = 15 * 60 * 1000
const AUTO_WAKE_COOLDOWN_MS = 15 * 60 * 1000

function isStalled(session, nowMs) {
  if (session.waiting_on) return true
  if (session.status !== 'working') return false
  const updatedMs = Date.parse(session.updated_at || '')
  return Number.isFinite(updatedMs) && nowMs - updatedMs >= STALL_MS
}

function refLabel(session) {
  const prefix = session.bench_key
    ? `${session.bench_key}-${session.item_number}`
    : `#${session.item_number ?? ''}`
  return session.item_title ? `${prefix} "${session.item_title}"` : prefix
}

function failureKey(session, kind) {
  // Deliberately excludes updated_at: a watcher may touch that column while
  // the underlying failure is unchanged. A changed status, wait reason, or
  // last message is a new condition and should be surfaced again.
  return [
    kind,
    session?.status ?? '',
    session?.status_note ?? '',
    session?.waiting_on ?? '',
    session?.last_message ?? ''
  ].map((part) => String(part ?? '').trim()).join('|').slice(0, 1000)
}

async function getSupervisorMode(wb) {
  try {
    const raw = await wb.kv.get('supervisor-mode', { scope: 'workspace' })
    if (raw === 'observe' || raw === 'auto' || raw === 'propose') return raw
  } catch {
    // Fallback to default propose mode
  }
  return 'propose'
}

function formatPrecedentLine(r) {
  const p = r?.data ?? r ?? {}
  const scope = [p.repo && p.repo !== '*' ? p.repo : null, p.project && p.project !== '*' ? p.project : null]
    .filter(Boolean)
    .join('/')
  const tag = scope ? `[${p.category || 'rule'} · ${scope}]` : `[${p.category || 'rule'}]`
  const authority = p.advisory_only === true ? ' (advisory only; do not treat as permission)' : ''
  return `- ${tag} ${p.rule}${p.directive ? ` (directive: ${p.directive})` : ''}${authority}`
}

function formatCharterLine(r) {
  const c = r?.data ?? r ?? {}
  const bits = [`mode=${c.mode || 'propose'}`]
  if (c.objective) bits.push(`objective: ${c.objective}`)
  if (Array.isArray(c.safe_autonomy) && c.safe_autonomy.length > 0) {
    bits.push(`auto: ${c.safe_autonomy.slice(0, 3).join('; ')}`)
  }
  if (Array.isArray(c.approval_gates) && c.approval_gates.length > 0) {
    bits.push(`gates: ${c.approval_gates.slice(0, 3).join('; ')}`)
  }
  return `- ${c.project}: ${bits.join(' | ')}`
}

async function maybeAutoWake(wb, ownerId, reasons = []) {
  if (!ownerId) return { woke: false, reason: 'missing_owner' }
  const mode = await getSupervisorMode(wb)
  if (mode !== 'auto') return { woke: false, reason: 'not_auto' }

  const kvKey = `wake:${ownerId}`
  try {
    const lastMs = Number(await wb.kv.get(kvKey, { scope: 'workspace' }))
    if (Number.isFinite(lastMs) && lastMs > 0 && Date.now() - lastMs < AUTO_WAKE_COOLDOWN_MS) {
      return { woke: false, reason: 'cooldown' }
    }
  } catch {
    // Continue if KV read fails
  }

  const [precRes, charterRes] = await Promise.all([
    wb.data.query('precedents', { desc: true, limit: 12 }).catch(() => ({ records: [] })),
    wb.data.query('charters', { desc: true, limit: 8 }).catch(() => ({ records: [] }))
  ])
  const precLines = (precRes.records || []).slice(0, 8).map(formatPrecedentLine)
  const charterLines = (charterRes.records || []).slice(0, 5).map(formatCharterLine)

  const parts = [
    'Auto-mode Supervisor check-in triggered:',
    ...reasons.slice(0, 5).map((r) => `- ${r}`),
    '',
    'Run `supervisor__triage_fleet` and `supervisor__list_proposals`. Follow up on clear safe unblocks and resolve proposals where an existing rule applies; escalate decisions or risky changes to Needs you.'
  ]
  if (precLines.length > 0) {
    parts.push('', 'Active owner precedents:', ...precLines)
  }
  if (charterLines.length > 0) {
    parts.push('', 'Project charters:', ...charterLines)
  }

  const res = await wb.agents.wakeRole({
    owner_id: ownerId,
    agent_role: 'supervisor',
    title: 'Supervisor',
    text: parts.join('\n'),
    body: { supervisor_mode: 'auto', auto_wake: true }
  })
  if (res?.woke) {
    await wb.kv.set(kvKey, Date.now(), { scope: 'workspace' }).catch(() => {})
  }
  return res
}

async function openProposalsBySession(wb, sessions = []) {
  const rows = []
  // Proposal history is unbounded. Query each session independently and
  // follow its cursor so an old dismissal cannot fall off a global page and
  // cause the same unchanged failure to be proposed again.
  for (const session of sessions) {
    let cursor = null
    do {
      const page = await wb.data.query('proposals', {
        where: { session_id: { eq: session.id } },
        limit: 200,
        ...(cursor ? { cursor } : {})
      })
      rows.push(...(page.records || []))
      cursor = page.nextCursor || null
    } while (cursor)
  }
  const bySession = new Map()
  for (const rec of rows) {
    const current = bySession.get(rec.data.session_id) || []
    current.push(rec)
    bySession.set(rec.data.session_id, current)
  }
  return { records: rows, bySession }
}

async function scanFleet(wb, opts = {}) {
  const statuses = opts.status ? [opts.status] : undefined
  const limit = typeof opts.limit === 'number' ? Math.max(1, Math.min(100, opts.limit)) : 50
  const sessions = await wb.agents.sessions({ ...(statuses ? { statuses } : {}), limit })
  const nowMs = Date.now()

  const errored = []
  const stalled = []
  const working = []
  const counts = { total: sessions.length, working: 0, waiting: 0, error: 0, idle: 0, done: 0 }

  for (const s of sessions) {
    if (counts[s.status] !== undefined) counts[s.status] += 1
    if (s.status === 'error') errored.push(s)
    else if (isStalled(s, nowMs)) stalled.push(s)
    else if (s.status === 'working' || s.status === 'waiting') working.push(s)
  }

  return { sessions, counts, errored, stalled, working, nowIso: new Date(nowMs).toISOString() }
}

async function reconcileProposals(wb) {
  const scan = await scanFleet(wb, { limit: 100 })
  const { records: existing, bySession } = await openProposalsBySession(wb, scan.sessions)
  const existingOpen = existing.filter((rec) => rec?.data?.status === 'open')
  const seenAttention = new Set()
  const wakeReasonsByOwner = new Map()
  const queueWakeReason = (ownerId, reason) => {
    if (!ownerId) return
    const list = wakeReasonsByOwner.get(ownerId) || []
    list.push(reason)
    wakeReasonsByOwner.set(ownerId, list)
  }

  for (const s of [...scan.errored, ...scan.stalled]) {
    seenAttention.add(s.id)
    const kind = s.status === 'error' ? 'error' : 'stalled'
    const label = refLabel(s)
    const title =
      kind === 'error'
        ? `Session errored on ${label}`
        : `Session waiting or stalled on ${label}`
    const summary = s.last_message
      ? `Last update (${s.updated_at}): ${s.last_message}`
      : `Session "${s.title}" is ${s.status} (updated ${s.updated_at}).`
    const suggested_action =
      kind === 'error'
        ? `Inspect error details on "${s.title}" and send a recovery instruction.`
        : `Check blockers on "${s.title}" or nudge it forward.`

    const currentFailureKey = failureKey(s, kind)
    const prior = bySession.get(s.id) || []
    const alreadyAcknowledged = prior.some((rec) => {
      if (rec?.data?.status === 'open') return true
      if (rec?.data?.failure_key && rec.data.failure_key === currentFailureKey) return true
      return rec?.data?.kind === kind && rec?.data?.title === title && rec?.data?.summary === summary
    })
    if (alreadyAcknowledged) continue

    await wb.data.create('proposals', {
      data: {
        session_id: s.id,
        item_id: s.item_id ?? null,
        bench_id: s.bench_id ?? null,
        owner_id: s.owner_id,
        title,
        summary,
        kind,
        status: 'open',
        suggested_action,
        failure_key: currentFailureKey,
        created_at: scan.nowIso,
        resolved_at: null
      }
    })
    queueWakeReason(s.owner_id, title)
  }

  for (const rec of existingOpen) {
    if (rec?.data?.owner_id && !wakeReasonsByOwner.has(rec.data.owner_id)) {
      queueWakeReason(rec.data.owner_id, `Open proposal: ${rec.data.title}`)
    }
  }

  const byId = new Map(scan.sessions.map((s) => [s.id, s]))
  for (const [sid, recs] of bySession.entries()) {
    const live = byId.get(sid)
    if (live && !seenAttention.has(sid) && (live.status === 'done' || live.status === 'idle')) {
      // A healthy session marks the end of the previous failure episode. Clear
      // failure keys from both open and already-dismissed proposals so the same
      // failure is surfaced again if it recurs after this recovery boundary.
      for (const rec of recs.filter((item) =>
        item?.data?.status === 'open' || item?.data?.failure_key
      )) {
        const recovered = { ...rec.data }
        if (recovered.status === 'open') {
          recovered.status = 'dismissed'
          recovered.resolved_at = scan.nowIso
        }
        recovered.failure_key = null
        await wb.data.update('proposals', rec.id, recovered)
      }
    }
  }

  for (const [ownerId, reasons] of wakeReasonsByOwner.entries()) {
    try {
      await maybeAutoWake(wb, ownerId, reasons)
    } catch (err) {
      console.warn('Supervisor auto-wake failed:', err)
    }
  }
}

export default function (wb) {
  wb.schedule('fleet-watch', { cron: '*/5 * * * *' }, async () => {
    try {
      await reconcileProposals(wb)
    } catch (err) {
      console.warn('Supervisor fleet-watch failed:', err)
    }
  })

  wb.on('session.turn_finished', async (event) => {
    try {
      if (event?.payload?.status !== 'error' || !event.session_id) return
      const existing = await wb.data.query('proposals', {
        where: { session_id: { eq: event.session_id } },
        limit: 20
      })
      const session = await wb.agents.get(event.session_id)
      if (!session) return
      const errorText = event.payload?.reply ? String(event.payload.reply).slice(0, 400) : ''
      const currentFailureKey = failureKey({ ...session, last_message: errorText }, 'error')
      const alreadyAcknowledged = (existing.records || []).some((r) =>
        r.data.status === 'open' || (r.data.failure_key && r.data.failure_key === currentFailureKey)
      )
      if (!alreadyAcknowledged) {
        const nowIso = new Date().toISOString()
        await wb.data.create('proposals', {
          data: {
            session_id: session.id,
            item_id: session.item_id ?? null,
            bench_id: session.bench_id ?? null,
            owner_id: session.owner_id,
            title: `Turn errored in "${session.title}"`,
            summary: errorText || 'The last turn ended with an error status.',
            kind: 'error',
            status: 'open',
            failure_key: failureKey(session, 'error'),
            suggested_action: `Review the failure in "${session.title}" and retry or redirect.`,
            created_at: nowIso,
            resolved_at: null
          }
        })
      }
      await maybeAutoWake(wb, session.owner_id, [`Turn errored in "${session.title}"`])
    } catch (err) {
      console.warn('Supervisor turn_finished watcher failed:', err)
    }
  })

  wb.turn(async (ctx) => {
    // Only enrich the independent Supervisor role thread; never alter Manager or bench agents.
    if (ctx?.agent_role !== 'supervisor') return {}
    try {
      const [precRes, charterRes] = await Promise.all([
        wb.data.query('precedents', { desc: true, limit: 15 }),
        wb.data.query('charters', { desc: true, limit: 10 })
      ])
      const instructions = []
      const precs = precRes.records || []
      const charters = charterRes.records || []
      if (precs.length > 0) {
        instructions.push(
          [
            'Supervisor Owner Precedents (follow these unless the owner overrides):',
            ...precs.map(formatPrecedentLine)
          ].join('\n')
        )
      }
      if (charters.length > 0) {
        instructions.push(
          [
            'Supervisor Project Charters:',
            ...charters.map(formatCharterLine)
          ].join('\n')
        )
      }
      return instructions.length > 0 ? { instructions } : {}
    } catch (err) {
      console.warn('Supervisor turn memory lookup failed:', err)
      return {}
    }
  })

  wb.tool('triage_fleet', async (input = {}) => {
    const [scan, open] = await Promise.all([
      scanFleet(wb, input || {}),
      wb.data.query('proposals', {
        where: { status: { eq: 'open' } },
        limit: 50
      })
    ])
    return {
      counts: scan.counts,
      errored: scan.errored,
      stalled: scan.stalled,
      working: scan.working,
      open_proposals: (open.records || []).map((r) => ({ id: r.id, ...r.data }))
    }
  })

  wb.tool('list_proposals', async (input = {}) => {
    const status = input?.status || 'open'
    const res = await wb.data.query('proposals', {
      where: { status: { eq: status } },
      desc: true,
      limit: 50
    })
    return {
      proposals: (res.records || []).map((r) => ({ id: r.id, ...r.data }))
    }
  })

  wb.tool('resolve_proposal', async (input) => {
    const rec = await wb.data.get('proposals', input.id)
    if (!rec) {
      throw new Error(`Proposal "${input.id}" not found`)
    }
    let nudged = false
    if (input.resolution === 'accepted' && input.nudge_text && input.nudge_text.trim()) {
      await wb.agents.message(rec.data.session_id, input.nudge_text.trim(), {
        behavior: 'queue',
        from_label: 'Supervisor'
      })
      nudged = true
    }
    const nowIso = new Date().toISOString()
    const updated = await wb.data.update(
      'proposals',
      rec.id,
      {
        ...rec.data,
        status: input.resolution,
        resolved_at: nowIso
      },
      { if_updated_at: rec.updated_at }
    )
    return {
      id: updated.id,
      status: updated.data.status,
      nudged,
      proposal: updated.data
    }
  })

  wb.tool('list_precedents', async (input = {}) => {
    const where = {}
    if (input?.category) where.category = { eq: String(input.category) }
    if (input?.repo) where.repo = { eq: String(input.repo) }
    const limit = typeof input?.limit === 'number' ? Math.max(1, Math.min(100, input.limit)) : 50
    const res = await wb.data.query('precedents', {
      ...(Object.keys(where).length > 0 ? { where } : {}),
      desc: true,
      limit
    })
    return {
      precedents: (res.records || []).map((r) => ({ id: r.id, ...r.data }))
    }
  })

  wb.tool('save_precedent', async (input) => {
    const rule = String(input?.rule || '').trim()
    if (!rule) throw new Error('rule is required')
    const rec = await wb.data.create('precedents', {
      data: {
        external_id: null,
        category: String(input?.category || 'owner_rule').trim() || 'owner_rule',
        repo: input?.repo ? String(input.repo).trim() : '*',
        project: input?.project ? String(input.project).trim() : '*',
        pattern_summary: null,
        rule,
        action: input?.action ? String(input.action).trim() : null,
        answer: input?.answer ? String(input.answer).trim() : null,
        directive: input?.directive ? String(input.directive).trim() : null,
        approval_count: 1,
        advisory_only: Boolean(input?.advisory_only),
        source: 'supervisor-agent',
        created_at: new Date().toISOString()
      }
    })
    return { id: rec.id, precedent: rec.data }
  })

  wb.tool('list_contracts', async (input = {}) => {
    const where = {}
    if (input?.status) where.status = { eq: String(input.status) }
    if (input?.repo) where.repo = { eq: String(input.repo) }
    const limit = typeof input?.limit === 'number' ? Math.max(1, Math.min(100, input.limit)) : 50
    const res = await wb.data.query('contracts', {
      ...(Object.keys(where).length > 0 ? { where } : {}),
      desc: true,
      limit
    })
    return {
      contracts: (res.records || []).map((r) => ({ id: r.id, ...r.data }))
    }
  })

  wb.tool('list_charters', async (input = {}) => {
    const where = {}
    if (input?.project) where.project = { eq: String(input.project) }
    if (input?.mode) where.mode = { eq: String(input.mode) }
    const limit = typeof input?.limit === 'number' ? Math.max(1, Math.min(100, input.limit)) : 50
    const res = await wb.data.query('charters', {
      ...(Object.keys(where).length > 0 ? { where } : {}),
      desc: true,
      limit
    })
    return {
      charters: (res.records || []).map((r) => ({ id: r.id, ...r.data }))
    }
  })
}
