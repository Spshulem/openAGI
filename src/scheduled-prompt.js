import { isOwnerPrincipal } from './owner-authority.js';

const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY_SETS = { daily: [0, 1, 2, 3, 4, 5, 6], weekdays: [1, 2, 3, 4, 5], weekends: [0, 6] };

// "weekdays", "weekends", "daily", or a list like ["mon", "wed"] -> sorted
// day numbers (0 = Sunday). null means every day.
export function parseScheduleDays(value) {
  if (value === undefined || value === null) return null;
  const list = typeof value === 'string' && Object.hasOwn(DAY_SETS, value.trim().toLowerCase())
    ? DAY_SETS[value.trim().toLowerCase()]
    : (Array.isArray(value) ? value : String(value).split(',')).map(day => {
      const index = DAY_NAMES.indexOf(String(day).trim().toLowerCase().slice(0, 3));
      if (index < 0) throw new Error('days must be weekdays, weekends, daily, or day names like mon, wed.');
      return index;
    });
  const days = [...new Set(list)].sort((a, b) => a - b);
  if (!days.length) throw new Error('days must name at least one day.');
  return days.length === 7 ? null : days;
}

export function describeSchedule(job) {
  if (job.dailyAt) {
    const days = Array.isArray(job.days) && job.days.length ? job.days : null;
    const when = !days ? 'every day'
      : days.join() === DAY_SETS.weekdays.join() ? 'every weekday'
        : days.join() === DAY_SETS.weekends.join() ? 'every weekend day'
          : `every ${days.map(day => DAY_NAMES[day]).join(', ')}`;
    return `${when} at ${job.dailyAt}`;
  }
  if (job.input?.oneShot) return 'once';
  if (job.intervalMs) return `every ${Math.round(job.intervalMs / 60000)} minutes`;
  return 'on a schedule';
}

// A checkpoint is bookkeeping, not another model turn. Resolve the target
// only from the saved owner instruction. A multi-session schedule must
// identify one of its original sessions in the follow-up, never guess.
export async function trackedRecheckTarget(fleet, source, args) {
  const requested = String(source?.prompt ?? "");
  if (source?.createdBy !== "owner" || !fleet?.getActiveWork
      || !/\b(?:recheck|monitor|follow[ -]?up|keep checking|check again|bounded checkpoint)\b/i.test(requested)) return null;
  const project = source.project?.trim();
  if (args.project && args.project !== project) return null;
  const refs = text => [...new Set(String(text).match(/\bcoding:chat_[a-z0-9-]+\b/gi) ?? [])];
  const owners = refs(requested);
  const targets = refs(args.prompt);
  if (targets.length > 1 || targets.some(key => !owners.includes(key))) return null;
  const owner = targets[0] ?? (owners.length === 1 ? owners[0] : null);
  if ((!project && !owner) || (owners.length && !owner)) return null;
  const ids = new Set(requested.match(/\btw_[a-z0-9]+\b/gi) ?? []);
  if (ids.size > 1) return null;
  const candidates = new Map();
  // Fleet digests page at 200. A quiet session can be on a later page.
  for (let offset = 0; offset < 1000; offset += 200) {
    const snap = await fleet.getActiveWork({ ...(project ? { project } : {}), limit: 200, offset });
    if (!Array.isArray(snap?.items)) return null;
    for (const item of snap.items) {
      if ((project && item.project !== project) || (owner && item.owner?.threadKey !== owner)) continue;
      if (ids.size && !ids.has(item.id)) continue;
      if (["active", "blocked"].includes(item.state) && !item.outcomeVerified && !item.archivedAt) candidates.set(item.id, item);
    }
    if (candidates.size > 1) return null;
    if (offset + snap.items.length >= (snap.totalMatching ?? Infinity) || (snap.totalMatching == null && snap.items.length < 200)) {
      return candidates.keys().next().value ?? null;
    }
    if (snap.items.length !== 200) return null;
  }
  return null;
}

// Validate at the tool boundary: model schemas alone do not enforce this.
export function scheduledPromptSpec(args, context = {}) {
  if (context.origin === 'cron' || context.scheduledJobId) {
    throw new Error('A scheduled reminder cannot create more reminders. For an already tracked outcome, use fleet_act_active_work with op=schedule_recheck, its exact id and delaySeconds under the current approval policy. Do not recreate the job.');
  }
  const hasValue = (v) => v !== undefined && v !== null && (typeof v !== 'string' || v.trim() !== '');
  const rawDailyAt = hasValue(args.dailyAt) ? String(args.dailyAt).trim() : null;
  const rawDays = hasValue(args.days) ? args.days : null;
  let effectiveIntervalSeconds = hasValue(args.intervalSeconds) ? args.intervalSeconds : null;
  let effectiveDailyAt = rawDailyAt;
  let effectiveDays = rawDays;
  // Models frequently express multi-day cadences (e.g. "every 2 days" / "every 48 hours" / "bi-daily")
  // using `days` alongside `dailyAt`. Convert cleanly to an interval schedule instead of failing.
  if (typeof rawDays === 'string') {
    const cadence = rawDays.trim().toLowerCase();
    const everyNDays = cadence.match(/^every\s+(\d+)\s+days?$/);
    const everyNHours = cadence.match(/^every\s+(\d+)\s+hours?$/);
    if (everyNDays) {
      const n = Number.parseInt(everyNDays[1], 10);
      if (n >= 2 && n <= 365) {
        effectiveIntervalSeconds = n * 86400;
        effectiveDailyAt = null;
        effectiveDays = null;
      }
    } else if (everyNHours) {
      const n = Number.parseInt(everyNHours[1], 10);
      if (n >= 1 && n <= 365 * 24) {
        effectiveIntervalSeconds = n * 3600;
        effectiveDailyAt = null;
        effectiveDays = null;
      }
    } else if (/^(?:every\s+other\s+day|bi[- ]?daily|alternate\s+days?)$/.test(cadence)) {
      effectiveIntervalSeconds = 2 * 86400;
      effectiveDailyAt = null;
      effectiveDays = null;
    }
  }
  const normalized = {
    delaySeconds: hasValue(args.delaySeconds) ? args.delaySeconds : undefined,
    intervalSeconds: effectiveIntervalSeconds ?? undefined,
    dailyAt: effectiveDailyAt ?? undefined
  };
  const keys = ['delaySeconds', 'intervalSeconds', 'dailyAt'].filter(key => normalized[key] !== undefined);
  if (keys.length !== 1) throw new Error('Provide exactly one of delaySeconds, intervalSeconds, or dailyAt.');
  const prompt = String(args.prompt ?? '').trim();
  if (!prompt || prompt.length > 4000) throw new Error('Provide a reminder prompt of 1–4000 characters.');
  const key = keys[0];
  if (key === 'dailyAt') {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(normalized.dailyAt)) throw new Error('dailyAt must be HH:MM in 24-hour time.');
  } else if (!Number.isSafeInteger(normalized[key]) || normalized[key] < (key === 'delaySeconds' ? 30 : 300)
      || normalized[key] > 365 * 86400) {
    throw new Error('Use a delay of at least 30 seconds or a recurring interval of at least 5 minutes, up to one year.');
  }
  if (effectiveDays !== null && key !== 'dailyAt') throw new Error('days only applies with dailyAt.');
  const days = key === 'dailyAt' ? parseScheduleDays(effectiveDays) : null;
  const channel = String(args.channel ?? '').trim() || context.channel || 'local';
  const project = typeof args.project === 'string' && args.project.trim()
    ? args.project.trim().replace(/^#/, '').slice(0, 80)
    : null;
  const input = {
    prompt, channel,
    target: args.target || context.from || context.target || null,
    agentId: context.agentId ?? 'main', sessionId: context.sessionId,
    oneShot: key === 'delaySeconds',
    ...(project ? { project } : {}),
    // Only the authenticated owner's own turn marks a schedule as theirs. The
    // runtime uses it to skip the scrutiny throttle when the job fires; gated
    // tools still wait for approval because nobody is present to approve.
    ...(isOwnerPrincipal(context.__owner) ? { createdBy: 'owner' } : {})
  };
  return {
    input,
    ...(key === 'dailyAt' ? { dailyAt: normalized.dailyAt, days } : { intervalMs: normalized[key] * 1000 }),
    ...(key === 'delaySeconds' ? { nextRunAt: new Date(Date.now() + normalized.delaySeconds * 1000).toISOString() } : {})
  };
}

export function sameScheduledPrompt(job, spec) {
  const normalize = value => String(value ?? '').trim().replace(/\s+/g, ' ');
  return job.task === 'prompt'
    && normalize(job.input?.prompt) === normalize(spec.input.prompt)
    && ['channel', 'target', 'agentId', 'sessionId'].every(key => (job.input?.[key] ?? null) === (spec.input[key] ?? null))
    && Boolean(job.input?.oneShot) === spec.input.oneShot
    && (job.intervalMs ?? null) === (spec.intervalMs ?? null)
    && (job.dailyAt ?? null) === (spec.dailyAt ?? null)
    && (job.days ?? null)?.join() === (spec.days ?? null)?.join();
}
