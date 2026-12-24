// Token use of the coding sessions on this computer, from the counts Claude
// Code and Codex write into their own transcripts.
//
// Nothing recorded these before, so the count starts when this meter first
// runs: every transcript that exists then is skipped to its current end, and
// only what is appended afterwards is counted. Nothing is estimated. A turn
// whose transcript carries no usage is simply not in the total, and no dollar
// figure is derived (subscription sessions report none).
//
// Transcripts can pass 1 GB, so each pass reads only the bytes added since
// the last one. The read positions and the totals share one file: a crash
// between passes can neither lose nor double-count.
import fsp from "node:fs/promises";
import path from "node:path";
import { readJsonFile, writeJsonAtomic } from "../file-utils.js";
import { ANALYTICS_RETENTION_MS } from "./analytics-log.js";

export const USAGE_FILE = "transcript-usage.json";
export const USAGE_INTERVAL_MS = 10 * 60_000;
const FIRST_PASS_DELAY_MS = 60_000;
const CHUNK = 1024 * 1024;
// Per file and pass; the rest waits for the next pass.
const MAX_BYTES_PER_FILE = 64 * CHUNK;
const FIELDS = ["input", "output", "cacheRead", "cacheWrite"];
const num = (value) => (Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0);

async function listDir(dir) {
  try { return await fsp.readdir(dir, { withFileTypes: true }); } catch { return []; }
}

async function jsonlUnder(dir, depth) {
  const out = [];
  for (const entry of await listDir(dir)) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (depth > 0) out.push(...await jsonlUnder(full, depth - 1)); }
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(full);
  }
  return out;
}

// ~/.claude/projects/<folder>/<session>.jsonl, and a session's subagents in
// <folder>/<session>/subagents/: their tokens belong to that session.
function claudeSessionId(file, root) {
  const parts = path.relative(root, file).split(path.sep);
  return parts.length > 2 ? parts[1] : parts.at(-1).slice(0, -".jsonl".length);
}

function codexSessionId(file) {
  const name = path.basename(file, ".jsonl");
  return name.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i)?.[0] ?? name;
}

function codexTotals(usage) {
  if (!usage || typeof usage !== "object") return null;
  const cacheRead = num(usage.cached_input_tokens);
  const cacheWrite = num(usage.cache_write_input_tokens);
  // Codex's input_tokens includes the cached ones.
  return [Math.max(0, num(usage.input_tokens) - cacheRead - cacheWrite), num(usage.output_tokens), cacheRead, cacheWrite];
}

export class TranscriptUsageMeter {
  constructor({ dir, claudeHome, codexHome, now = () => Date.now(), maxBytesPerFile = MAX_BYTES_PER_FILE } = {}) {
    this.file = path.join(dir, USAGE_FILE);
    this.claudeRoot = path.join(claudeHome, "projects");
    // Codex moves a finished session's file to the second folder.
    this.codexRoots = [path.join(codexHome, "sessions"), path.join(codexHome, "archived_sessions")];
    this.now = now;
    this.maxBytesPerFile = maxBytesPerFile;
    this.lastError = null;
    this.running = null;
    const saved = readJsonFile(this.file, null);
    this.state = saved?.version === 1 ? saved : { version: 1, startedAt: null, lastPassAt: null, files: {}, days: {} };
  }

  start() {
    if (this.timer) return;
    const pass = () => { void this.collect(); };
    this.kick = setTimeout(pass, FIRST_PASS_DELAY_MS);
    this.timer = setInterval(pass, USAGE_INTERVAL_MS);
    this.kick.unref?.();
    this.timer.unref?.();
  }

  stop() {
    clearTimeout(this.kick);
    clearInterval(this.timer);
    this.kick = this.timer = null;
  }

  // Never throws; one pass at a time.
  collect() {
    this.running ??= this._collect()
      .then(() => { this.lastError = null; }, (error) => { this.lastError = error?.message ?? String(error); })
      .finally(() => { this.running = null; });
    return this.running;
  }

  async _collect() {
    const { files, days } = this.state;
    const passAt = this.now();
    const first = !this.state.startedAt;
    const found = [
      ...(await jsonlUnder(this.claudeRoot, 4)).map((file) => ({ file, tool: "claude", session: `claude:${claudeSessionId(file, this.claudeRoot)}` })),
      ...(await Promise.all(this.codexRoots.map((root) => jsonlUnder(root, 4)))).flat().map((file) => ({ file, tool: "codex", session: `codex:${codexSessionId(file)}` }))
    ];
    const present = new Set(found.map((entry) => entry.file));
    // A Codex file that moved keeps its place, by its (unique) name.
    const moved = new Map(Object.keys(files).filter((file) => !present.has(file)).map((file) => [path.basename(file), files[file]]));
    for (const { file, tool, session } of found) {
      let stat;
      try { stat = await fsp.stat(file); } catch { continue; }
      let mark = files[file];
      if (!mark && tool === "codex" && moved.has(path.basename(file))) mark = files[file] = moved.get(path.basename(file));
      if (!mark) {
        // Older than the meter but only visible now (a restored folder):
        // nothing says which of its turns are new.
        const old = first || (stat.birthtimeMs > 0 && stat.birthtimeMs < Date.parse(this.state.startedAt));
        mark = files[file] = { at: old ? stat.size : 0 };
        if (!old && stat.birthtimeMs > 0) mark.born = Math.floor(stat.birthtimeMs);
      }
      // Rewritten shorter: the old position means nothing.
      if (stat.size < mark.at) { files[file] = { at: stat.size }; continue; }
      if (stat.size === mark.at) continue;
      if (mark.at > 0 && !(tool === "codex" ? mark.total : mark.replies)) {
        try { await this._baseline(file, mark, tool); } catch { continue; }
      }
      try { await this._read(file, stat.size, mark, tool, session, days); } catch { /* unreadable now; the next pass tries again */ }
    }
    for (const file of Object.keys(files)) if (!present.has(file)) delete files[file];
    const oldest = new Date(passAt - ANALYTICS_RETENTION_MS).toISOString().slice(0, 10);
    for (const day of Object.keys(days)) if (day < oldest) delete days[day];
    this.state.startedAt ??= new Date(passAt).toISOString();
    this.state.lastPassAt = new Date(this.now()).toISOString();
    writeJsonAtomic(this.file, this.state);
  }

  // Codex counts are running totals, and one Claude reply repeats its count
  // on several lines: what was already used when counting began is on an
  // earlier line, however much output follows it. A line cut by the start is
  // read whole from here on.
  async _baseline(file, mark, tool) {
    const handle = await fsp.open(file, "r");
    const replies = [];
    let total = null, model = null, cut = true, start = 0;
    try {
      let position = mark.at;
      let carry = Buffer.alloc(0);
      while (position > 0 && !(tool === "codex" ? total : replies.length)) {
        const chunk = Buffer.alloc(Math.min(position, CHUNK));
        await handle.read(chunk, 0, chunk.length, position - chunk.length);
        position -= chunk.length;
        let block = Buffer.concat([chunk, carry]);
        if (cut) {
          const last = block.lastIndexOf(10);
          if (last < 0) { carry = block; continue; }
          cut = false;
          start = position + last + 1;
          block = block.subarray(0, last + 1);
        }
        // The first line may begin in the chunk before.
        const head = position > 0 ? block.indexOf(10) + 1 : 0;
        carry = block.subarray(0, head);
        for (const line of block.subarray(head).toString("utf8").split("\n").reverse()) {
          if (tool === "claude" ? !line.includes('"usage"') : !(line.includes('"token_count"') || line.includes('"turn_context"'))) continue;
          let row;
          try { row = JSON.parse(line); } catch { continue; }
          if (tool === "claude") { if (row?.type === "assistant" && row.message?.usage) replies.unshift(row.message); continue; }
          if (row?.type === "turn_context" && row.payload?.model) model ??= String(row.payload.model).slice(0, 100);
          total ??= codexTotals(row?.payload?.info?.total_token_usage);
        }
      }
    } finally { await handle.close(); }
    mark.at = start;
    if (tool === "claude") { mark.replies = []; for (const message of replies) this._reply(mark, message); return; }
    // None anywhere before: nothing had been used yet.
    mark.total = total ?? [0, 0, 0, 0];
    if (model) mark.model = model;
  }

  // Whole lines only: a line still being written waits for the next pass.
  async _read(file, size, mark, tool, session, days) {
    const end = Math.min(size, mark.at + this.maxBytesPerFile);
    const handle = await fsp.open(file, "r");
    try {
      let position = mark.at;
      let rest = Buffer.alloc(0);
      while (position < end || (rest.length && position < size)) {
        const chunk = Buffer.alloc(Math.min(CHUNK, size - position));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
        if (!bytesRead) break;
        position += bytesRead;
        let block = Buffer.concat([rest, chunk.subarray(0, bytesRead)]);
        const last = block.lastIndexOf(10);
        if (last >= 0) {
          for (let start = 0; start <= last;) {
            const stop = block.indexOf(10, start);
            this._line(block.subarray(start, stop), mark, tool, session, days);
            start = stop + 1;
          }
          mark.at += last + 1;
          block = block.subarray(last + 1);
          if (position >= end) break;
        }
        rest = block;
      }
    } finally { await handle.close(); }
  }

  _line(line, mark, tool, session, days) {
    if (tool === "claude" ? !line.includes('"usage"') : !(line.includes('"token_count"') || line.includes('"turn_context"'))) return;
    let row;
    try { row = JSON.parse(line.toString("utf8")); } catch { return; }
    if (tool === "codex" && row?.type === "turn_context") {
      if (row.payload?.model) mark.model = String(row.payload.model).slice(0, 100);
      return;
    }
    const at = Date.parse(row?.timestamp ?? "");
    if (!Number.isFinite(at)) return;
    if (tool === "claude") {
      const usage = row.message?.usage;
      if (row.type !== "assistant" || !usage) return;
      // A resumed or forked session starts as a copy of the earlier one, its
      // turns still carrying their own (older) times: counted there already.
      if (mark.born && at < mark.born - 1000) return;
      this._add(days, at, session, row.message.model, this._reply(mark, row.message));
      return;
    }
    const info = row.payload?.info;
    const total = codexTotals(info?.total_token_usage);
    if (!total) return;
    // The same total is repeated with each rate-limit update. A total that
    // fell (or none known before) leaves the turn's own count.
    const fell = !mark.total || total.some((count, i) => count < mark.total[i]);
    const added = fell ? codexTotals(info.last_token_usage) : total.map((count, i) => count - mark.total[i]);
    mark.total = total;
    if (mark.born && at < mark.born - 1000) return;
    if (added) this._add(days, at, session, mark.model, added);
  }

  // One Claude reply is several lines (one per content block) that repeat the
  // same usage: only what grew since its previous line is new.
  _reply(mark, message) {
    const usage = message?.usage;
    if (!usage) return [0, 0, 0, 0];
    const counts = [num(usage.input_tokens), num(usage.output_tokens), num(usage.cache_read_input_tokens), num(usage.cache_creation_input_tokens)];
    const id = message.id ?? null;
    const recent = (mark.replies ??= []);
    const before = id ? recent.find((entry) => entry[0] === id) : null;
    const added = counts.map((count, i) => Math.max(0, count - (before?.[1][i] ?? 0)));
    if (before) before[1] = counts.map((count, i) => Math.max(count, before[1][i]));
    else if (id) mark.replies = [...recent, [id, counts]].slice(-8);
    return added;
  }

  _add(days, at, session, model, counts) {
    if (!counts.some((count) => count > 0)) return;
    const day = (days[new Date(at).toISOString().slice(0, 10)] ??= {});
    const key = `${session}|${typeof model === "string" && model !== "<synthetic>" ? model.slice(0, 100) : ""}`;
    const row = (day[key] ??= [0, 0, 0, 0]);
    counts.forEach((count, i) => { row[i] += count; });
  }

  // { startedAt, lastPassAt, rows: [{ day, session, model, input, ... }] }
  report() {
    const rows = [];
    for (const [day, entries] of Object.entries(this.state.days)) {
      for (const [key, counts] of Object.entries(entries)) {
        const cut = key.indexOf("|");
        rows.push({ day, session: key.slice(0, cut), model: key.slice(cut + 1) || null, ...Object.fromEntries(FIELDS.map((field, i) => [field, counts[i]])) });
      }
    }
    return { startedAt: this.state.startedAt, lastPassAt: this.state.lastPassAt, rows };
  }
}
