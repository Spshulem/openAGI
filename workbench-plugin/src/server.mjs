/**
 * Supervisor server code (V8 isolate inside workbench-server):
 * - Periodically scans reachable item sessions for errors/stalls and opens deduplicated proposals
 * - Reacts to `session.turn_finished` failures
 * - Serves `supervisor__triage_fleet`, `supervisor__list_proposals`, and `supervisor__resolve_proposal`
 */

const STALL_MS = 15 * 60 * 1000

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

async function openProposalsBySession(wb) {
  const page = await wb.data.query('proposals', {
    where: { status: { eq: 'open' } },
    limit: 100
  })
  const bySession = new Map()
  for (const rec of page.records || []) {
    bySession.set(rec.data.session_id, rec)
  }
  return { records: page.records || [], bySession }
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
  const { bySession } = await openProposalsBySession(wb)
  const seenAttention = new Set()

  for (const s of [...scan.errored, ...scan.stalled]) {
    seenAttention.add(s.id)
    if (bySession.has(s.id)) continue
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
        created_at: scan.nowIso,
        resolved_at: null
      }
    })
  }

  const byId = new Map(scan.sessions.map((s) => [s.id, s]))
  for (const [sid, rec] of bySession.entries()) {
    const live = byId.get(sid)
    if (live && !seenAttention.has(sid) && (live.status === 'done' || live.status === 'idle')) {
      await wb.data.update('proposals', rec.id, {
        ...rec.data,
        status: 'dismissed',
        resolved_at: scan.nowIso
      })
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
      if ((existing.records || []).some((r) => r.data.status === 'open')) return
      const session = await wb.agents.get(event.session_id)
      if (!session) return
      const nowIso = new Date().toISOString()
      await wb.data.create('proposals', {
        data: {
          session_id: session.id,
          item_id: session.item_id ?? null,
          bench_id: session.bench_id ?? null,
          owner_id: session.owner_id,
          title: `Turn errored in "${session.title}"`,
          summary: event.payload?.reply
            ? String(event.payload.reply).slice(0, 400)
            : 'The last turn ended with an error status.',
          kind: 'error',
          status: 'open',
          suggested_action: `Review the failure in "${session.title}" and retry or redirect.`,
          created_at: nowIso,
          resolved_at: null
        }
      })
    } catch (err) {
      console.warn('Supervisor turn_finished watcher failed:', err)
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
    let nudged = false
    if (input.resolution === 'accepted' && input.nudge_text && input.nudge_text.trim()) {
      await wb.agents.message(rec.data.session_id, input.nudge_text.trim(), {
        behavior: 'queue',
        from_label: 'Supervisor'
      })
      nudged = true
    }
    return {
      id: updated.id,
      status: updated.data.status,
      nudged,
      proposal: updated.data
    }
  })
}
