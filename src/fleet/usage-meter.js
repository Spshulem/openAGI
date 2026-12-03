// What the Supervisor spends, by stage, kept apart from what it spends of
// someone else's API quota:
// - models: each model-backed stage (question review, nudge judge, the
//   Decisions gate and its other uses, proactive check-ins) counts calls,
//   items, tokens where the provider reports them, estimated USD where the
//   model has a known price, and calls it skipped (cached, unchanged
//   evidence, budget paused). A skipped call costs nothing and says why.
// - apis: GitHub GraphQL points and calls, calls the throttle held back, and
//   reads shared with one already in flight; nothing here is model spend.
// - scans: how many scans ran and how many changed nothing (no-op), so a
//   quiet portfolio is visibly free.
// Buckets are per UTC day, the last 7 kept, in the fleet store.

const KEEP_DAYS = 7;
// USD per 1M input tokens for the cheap models these stages use; anything
// else is counted without a price rather than guessed.
const INPUT_PRICE_PER_M = {
  "gpt-6-luna": 0.1,
  "gpt-6.2-luna": 0.1,
  "gpt-5.6-luna": 0.2
};

function dayOf(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function priceFor(model) {
  const clean = String(model ?? "").toLowerCase();
  const key = Object.keys(INPUT_PRICE_PER_M).filter((k) => clean.startsWith(k)).sort((a, b) => b.length - a.length)[0];
  return key ? INPUT_PRICE_PER_M[key] : null;
}

function emptyDay() {
  return { models: {}, apis: {}, scans: { total: 0, noop: 0, byReason: {} } };
}

export class UsageMeter {
  // autoFlushMs: usage recorded outside a scan (an owner's preview, a
  // routing call) is saved this long after it was recorded, not only at the
  // next scan; the timer never keeps the process alive.
  constructor({ state = {}, now = () => Date.now(), save = () => {}, autoFlushMs = 2_000 } = {}) {
    this.state = state;
    this.now = now;
    this.save = save;
    this.autoFlushMs = autoFlushMs;
    this.dirty = false;
    this.flushTimer = null;
  }

  markDirty() {
    this.dirty = true;
    if (this.flushTimer || !(this.autoFlushMs > 0)) return;
    this.flushTimer = setTimeout(() => { this.flushTimer = null; this.flush(); }, this.autoFlushMs);
    this.flushTimer.unref?.();
  }

  day(at = this.now()) {
    const key = dayOf(at);
    this.state.days ??= {};
    if (!this.state.days[key]) {
      this.state.days[key] = emptyDay();
      const keys = Object.keys(this.state.days).sort();
      for (const old of keys.slice(0, Math.max(0, keys.length - KEEP_DAYS))) delete this.state.days[old];
    }
    return this.state.days[key];
  }

  // A model call that ran (calls >= 1) or one a stage chose not to make
  // (skipped: "cached" | "unchanged" | "budget" | "evidence-paused" | ...).
  // Never reset (unlike the day buckets): a scan's own spend is the
  // difference of two reads, even across midnight UTC.
  counters() {
    const c = this.state.lifetime ?? {};
    return { modelCalls: c.modelCalls ?? 0, githubPoints: c.githubPoints ?? 0, githubCalls: c.githubCalls ?? 0 };
  }

  bump(field, by) {
    this.state.lifetime ??= {};
    this.state.lifetime[field] = (this.state.lifetime[field] ?? 0) + (Number(by) || 0);
  }

  model(stage, { calls = 1, items = 0, inputTokens = 0, outputTokens = 0, model = null, ok = true, skipped = null, skippedItems = 0 } = {}) {
    const row = (this.day().models[stage] ??= { calls: 0, failed: 0, items: 0, inputTokens: 0, outputTokens: 0, usd: 0, unpricedCalls: 0, skipped: {}, models: {} });
    if (skipped) {
      row.skipped[skipped] = (row.skipped[skipped] ?? 0) + Math.max(1, Number(skippedItems) || 1);
    } else {
      row.calls += calls;
      this.bump("modelCalls", calls);
      if (!ok) row.failed += calls;
      row.items += Number(items) || 0;
      row.inputTokens += Number(inputTokens) || 0;
      row.outputTokens += Number(outputTokens) || 0;
      if (model) row.models[model] = (row.models[model] ?? 0) + calls;
      // Priced only with both a known price and reported tokens; any call
      // without an estimate (unknown model, or no tokens) is unpriced.
      const price = priceFor(model);
      if (price !== null && inputTokens) row.usd = Number((row.usd + (inputTokens / 1e6) * price).toFixed(6));
      else row.unpricedCalls += calls;
    }
    this.markDirty();
  }

  // An external API's quota, never mixed into model spend. caller (a short
  // label such as "scan:full" or "merge") adds a per-caller row; cached
  // counts reads a cache answered without asking the API.
  api(source, { calls = 0, points = 0, held = 0, coalesced = 0, failed = 0, cached = 0, caller = null } = {}) {
    const row = (this.day().apis[source] ??= { calls: 0, points: 0, held: 0, coalesced: 0, failed: 0 });
    row.calls += calls;
    row.points += Number(points) || 0;
    if (source === "github") { this.bump("githubCalls", calls); this.bump("githubPoints", points); }
    row.held += held;
    row.coalesced += coalesced;
    row.failed += failed;
    if (cached) row.cached = (row.cached ?? 0) + (Number(cached) || 0);
    const label = typeof caller === "string" ? caller.trim().slice(0, 40) : "";
    if (label) {
      row.byCaller ??= {};
      const own = (row.byCaller[label] ??= { calls: 0, points: 0, held: 0, cached: 0 });
      own.calls += calls;
      own.points += Number(points) || 0;
      own.held += held;
      own.cached += Number(cached) || 0;
    }
    this.markDirty();
  }

  scan({ noop = false, reason = "interval" } = {}) {
    const scans = this.day().scans;
    scans.total += 1;
    if (noop) scans.noop += 1;
    scans.byReason[reason] = (scans.byReason[reason] ?? 0) + 1;
    this.markDirty();
  }

  flush() {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    if (!this.dirty) return;
    this.dirty = false;
    try { this.save(); } catch { /* the meter never breaks a scan */ }
  }

  // Today plus the kept history, for the state and diagnose.
  summary() {
    const today = this.day();
    const totals = (day) => {
      const models = Object.values(day.models ?? {});
      return {
        modelCalls: models.reduce((sum, row) => sum + row.calls, 0),
        modelSkipped: models.reduce((sum, row) => sum + Object.values(row.skipped ?? {}).reduce((a, b) => a + b, 0), 0),
        modelUsd: Number(models.reduce((sum, row) => sum + (row.usd ?? 0), 0).toFixed(6)),
        githubPoints: day.apis?.github?.points ?? 0,
        githubCalls: day.apis?.github?.calls ?? 0,
        githubHeld: day.apis?.github?.held ?? 0,
        githubCached: day.apis?.github?.cached ?? 0,
        scans: day.scans?.total ?? 0,
        noopScans: day.scans?.noop ?? 0
      };
    };
    return {
      day: dayOf(this.now()),
      today: structuredClone(today),
      totals: totals(today),
      history: Object.entries(this.state.days ?? {}).sort(([a], [b]) => b.localeCompare(a)).map(([date, day]) => ({ date, ...totals(day) }))
    };
  }
}
