// The evidence a stalled-session review reads, and the list of sessions the
// owner can see not moving.
//
// Before the Supervisor calls a session stuck, finished or unreachable, a
// model is to read what really happened in it and say so in its own words.
// This file gathers what that model reads. It sends nothing and changes
// nothing: every read here is of a transcript, a Paseo timeline or the
// Supervisor's own records.
//
// What it rests on:
// - One chat is one unit. A Paseo chat that switched provider keeps its
//   earlier transcript under the agent record's previous sessions; the chat
//   is read from all of them together, and the earlier half is never listed
//   as a session of its own (stall-transcripts.js does the reading).
// - Who wrote a user-side message is said only as far as a record proves it
//   (stall-authorship.js): typed here by the owner, the owner's words routed
//   in by OpenAGI, or not proven, with the facts attached for the reviewing
//   model to judge.
// - The agent's last real message is kept whole and apart from provider
//   error lines, and every clock is named for what it proves.
// - Nothing leaves here without the product's secret redaction and a
//   stricter second pass (stall-secret-gate.js).
// - A pass over every session yields to the event loop, stops at a time
//   budget and carries on from there the next time, and keeps what it read
//   on disk so a restart is not a cold pass.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { recentTranscript, redactDeep } from "./checkin-compose.js";
import { openImmutableDb, openReadOnlyDb, parsePaseoThreadKey, parsePrRef, prRefKey, redactSecrets, toIso } from "./contracts.js";
import { findLinkedTranscript } from "./conversation.js";
import { titlesMatchForFailover } from "./paseo-delivery.js";
import {
  AUTHOR,
  AUTHOR_NAMES,
  AUTHOR_NOTES,
  SENDER,
  actionsByThread,
  afterFirstParagraph,
  isOwnersWish,
  isTheSupervisors,
  labelUserMessage,
  mayBeTheOwners,
  squeeze,
  wordsDigest
} from "./stall-authorship.js";
import { countGateMarks, gateSecretsDeep, replaceOwnIds } from "./stall-secret-gate.js";
import { WISH_SPAN_MS, createReadingStore, middleCut, paseoStatements, readPaseoTimeline, readTranscriptFile, startOmitted } from "./stall-transcripts.js";

export { foldActionLog } from "./stall-authorship.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

// How far back the owner's wish may lie. A transcript read goes back as far.
export const STALL_OWNER_WISH_WITHIN_MS = WISH_SPAN_MS;
export const STALL_AGENT_SILENT_MS = 24 * HOUR;
export const STALL_BUNDLE_CHARS = 24_000;
// What one pass over the sessions may spend reading before it stops and
// leaves the rest for the next pass.
export const STALL_PASS_BUDGET_MS = 2_000;
// The longest a pass works before it gives the event loop a turn.
const SLICE_MS = 20;

// On 2026-12-14 between 01:30 and 02:30 UTC Paseo imported the histories of
// the sessions migrated to this kind of host and stamped every imported row
// with the time of the import. A time inside a window like this says when
// the row was copied, not when the message was written.
export const DEFAULT_IMPORT_WINDOWS = Object.freeze([
  Object.freeze({ from: "2026-12-14T01:30:00.000Z", to: "2026-12-14T02:30:00.000Z" })
]);

// How far apart the same words may arrive in two sessions and still count
// as one broadcast or one automatic prompt, and as one forwarded text.
const SAME_WORDS_BURST_MS = 90_000;
const SAME_TEXT_FORWARD_MS = 10 * 60_000;
// The shortest text, with its white space squeezed, whose arrival in
// another session is worth reporting: "finish", "Resume working." and
// "Owner answer: keep going." reach many sessions that have nothing to do
// with each other.
const SAME_TEXT_MIN_CHARS = 80;
// Two records of one message, one in the provider's transcript and one in
// Paseo's timeline, lie this close when both clocks are real.
const TWIN_MS = 10 * 60_000;
const TWIN_SAME_MOMENT_MS = 5_000;

// ---------- the reader a pass shares ----------

function homeOf(context) {
  return context?.home ?? context?.config?.paths?.home ?? os.homedir();
}

function paseoHomeOf(context) {
  return context?.paseoHome ?? process.env.PASEO_HOME ?? path.join(homeOf(context), ".paseo");
}

// What a pass over many sessions shares: the readings it has taken (in
// memory and, when a data directory is given, on disk), the index of Paseo's
// agent records, the open Paseo database and the words seen across
// sessions. The Supervisor keeps one for as long as it runs, so a scan every
// few minutes re-reads only the transcripts that changed. A caller that
// passes none gets one made and left on its context. `clock` is the clock a
// pass measures its own work by.
export function createStallReader(options = {}) {
  const clock = options.clock ?? Date.now;
  const reader = {
    clock,
    home: options.home ?? null,
    paseoHome: options.paseoHome ?? null,
    config: options.config ?? null,
    budget: options.budget ?? {},
    // Read every transcript as of this moment (a stored snapshot's time).
    until: options.until ?? null,
    importWindows: options.importWindows ?? DEFAULT_IMPORT_WINDOWS,
    store: createReadingStore(options.dataDir ?? null),
    readings: new Map(),
    // Each chat's merged records, and what a first look at it found.
    units: new Map(),
    glances: new Map(),
    agentRecords: { builtAt: 0, files: new Map(), byId: new Map(), bySession: new Map() },
    paseo: null,
    // Set when Paseo's database is there and could not be opened or read.
    paseoUnreadable: false,
    // Words seen across sessions: fingerprint to where and when.
    words: new Map(),
    wordsOfUnit: new Map(),
    lastTurnAt: clock(),
    longestWorkMs: 0,
    yieldedMs: 0,
    // The row a pass that ran out of time starts from the next time.
    firstNotRead: null,
    lastSweepAt: 0,
    stats: { filesRead: 0, timelinesRead: 0, cacheHits: 0, storeHits: 0, bytesRead: 0 }
  };
  // Gives the event loop a turn when the reader has worked a slice long.
  reader.pause = async () => {
    const worked = clock() - reader.lastTurnAt;
    if (worked < SLICE_MS) return;
    reader.longestWorkMs = Math.max(reader.longestWorkMs, worked);
    const from = clock();
    await new Promise((resolve) => setImmediate(resolve));
    reader.lastTurnAt = clock();
    reader.yieldedMs += reader.lastTurnAt - from;
  };
  return reader;
}

// Closes the reader's connection to Paseo's database, if it has one.
function closePaseoDatabase(reader) {
  try { reader?.paseo?.db?.close(); } catch { /* already closed */ }
  if (reader) reader.paseo = null;
}

export function closeStallReader(reader) {
  closePaseoDatabase(reader);
}

// How long a pass trusts its list of which Paseo timelines grew.
const TIMELINE_SEQS_TTL_MS = 5_000;

// Where each Paseo timeline ends, from one query, so a pass can tell which
// timelines grew since it last read them without asking for each. Null when
// Paseo's database cannot be read; a query that fails closes the connection,
// so the next call opens the file afresh.
async function timelineEnds(reader) {
  const fresh = reader.paseo?.nextSeq && Date.now() - reader.paseo.nextSeqAt <= TIMELINE_SEQS_TTL_MS;
  if (fresh) return reader.paseo.nextSeq;
  // Asked afresh: the moment to notice that Paseo put another file in place.
  const statements = await paseoDatabase(reader, { checkFile: true });
  if (!statements) return null;
  try {
    reader.paseo.nextSeq = new Map(statements.scopes.all().map((scope) => [scope.agent_id, Number(scope.next_seq)]));
    reader.paseo.nextSeqAt = Date.now();
  } catch {
    closePaseoDatabase(reader);
    reader.paseoUnreadable = true;
    return null;
  }
  return reader.paseo.nextSeq;
}

// Which file a path names now: Paseo replaces its database with another
// file on a restore or a migration, and a connection to the old one would
// go on reading what is no longer there.
function fileIdentity(file) {
  try {
    const stat = fs.statSync(file);
    return `${stat.dev}:${stat.ino}`;
  } catch {
    return null;
  }
}

// The reader's connection to Paseo's database. A failed open is not kept:
// the next call tries again, so a database that was briefly away does not
// stay unread until the service restarts. With `checkFile` the open
// connection is given up when the path names another file than the one it
// was opened on.
async function paseoDatabase(reader, { checkFile = false } = {}) {
  const file = path.join(paseoHomeOf(reader), "paseo.db");
  if (reader.paseo && !(checkFile && fileIdentity(file) !== reader.paseo.identity)) return reader.paseo.statements;
  closePaseoDatabase(reader);
  const identity = fileIdentity(file);
  // No file: there is no Paseo on this machine, which is not a failure.
  // Where Paseo keeps its agent records the database belongs beside them,
  // and its absence (in the middle of a restore, say) is one.
  if (!identity) {
    if (fs.existsSync(path.join(paseoHomeOf(reader), "agents"))) reader.paseoUnreadable = true;
    return null;
  }
  // Paseo writes this database while it is read. A read-only connection
  // sees what is still in the write-ahead log; the immutable fallback does
  // not, and is used only when the first cannot be opened.
  const db = await openReadOnlyDb(file) ?? await openImmutableDb(file);
  let statements = null;
  if (db) {
    try { statements = paseoStatements(db); } catch { try { db.close(); } catch { /* not open */ } }
  }
  if (!statements) {
    reader.paseoUnreadable = true;
    return null;
  }
  reader.paseo = { db, statements, identity, nextSeq: null, nextSeqAt: 0 };
  return statements;
}

// ---------- Paseo's agent records ----------

const INDEX_TTL_MS = 60_000;

// Only the fields the evidence uses are kept; a record can be large.
function slimAgentRecord(id, record) {
  const labels = record.labels && typeof record.labels === "object" ? record.labels : {};
  const session = (entry) => ({ provider: entry?.provider ?? null, sessionId: entry?.sessionId ?? null });
  return {
    id,
    title: typeof record.title === "string" ? record.title : null,
    provider: record.provider ?? null,
    cwd: record.cwd ?? null,
    createdAt: toIso(record.createdAt),
    lastStatus: record.lastStatus ?? null,
    archivedAt: record.archivedAt ?? null,
    sessionId: record.persistence?.sessionId ?? record.runtimeInfo?.sessionId ?? null,
    // The provider sessions the chat ran on before a switch, oldest first.
    previousSessions: (Array.isArray(record.previousSessions) ? record.previousSessions : []).map(session).filter((entry) => entry.provider && entry.sessionId),
    subagent: record.background === true || Boolean(labels["paseo.parent-agent-id"]),
    startedBySupervisor: labels["openagi.created_by"] === "supervisor",
    scheduleId: labels["paseo.schedule-id"] ?? null
  };
}

// Paseo keeps one JSON record per agent under agents/<project>/<id>.json.
// The index holds every record and which chat each provider session belongs
// to, so a native transcript that is one half of a Paseo chat is recognised.
async function agentIndex(reader) {
  const index = reader.agentRecords;
  if (Date.now() - index.builtAt <= INDEX_TTL_MS) return index;
  const root = path.join(paseoHomeOf(reader), "agents");
  const seen = new Set();
  let projects = [];
  try { projects = fs.readdirSync(root, { withFileTypes: true }); } catch { /* no Paseo on this machine */ }
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    let names = [];
    try { names = fs.readdirSync(path.join(root, project.name)); } catch { continue; }
    await reader.pause();
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(root, project.name, name);
      seen.add(file);
      let mtimeMs;
      try { mtimeMs = fs.statSync(file).mtimeMs; } catch { continue; }
      if (index.files.get(file)?.mtimeMs === mtimeMs) continue;
      let record = null;
      try { record = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* unreadable record */ }
      index.files.set(file, { mtimeMs, record: record && typeof record === "object" ? slimAgentRecord(name.slice(0, -5), record) : null });
      await reader.pause();
    }
  }
  for (const file of index.files.keys()) if (!seen.has(file)) index.files.delete(file);
  index.byId = new Map();
  index.bySession = new Map();
  for (const { record } of index.files.values()) {
    if (!record) continue;
    index.byId.set(record.id, record);
    if (record.sessionId) index.bySession.set(record.sessionId, { agentId: record.id, role: "current" });
  }
  // A session id listed as a previous session belongs to that chat unless
  // another chat is running on it now.
  for (const record of index.byId.values()) {
    for (const previous of record.previousSessions) {
      if (!index.bySession.has(previous.sessionId)) index.bySession.set(previous.sessionId, { agentId: record.id, role: "previous" });
    }
  }
  index.builtAt = Date.now();
  return index;
}

// ---------- one chat, one unit ----------

// What the snapshot's rows say that relating sessions needs: which row
// holds which Paseo agent.
function snapshotIndex(context) {
  const threads = Array.isArray(context.snapshot?.threads) ? context.snapshot.threads : [];
  if (context.snapshotIndex?.threads === threads) return context.snapshotIndex;
  const byAgentId = new Map();
  const byKey = new Map();
  for (const row of threads) {
    if (!row?.key) continue;
    byKey.set(row.key, row);
    const agentId = row.kind === "paseo" ? parsePaseoThreadKey(row.key)?.agentId : null;
    if (agentId) byAgentId.set(agentId, row);
  }
  context.snapshotIndex = { threads, byAgentId, byKey };
  return context.snapshotIndex;
}

function nativeTranscript(reader, provider, sessionId, cwd = null) {
  if (!provider || !sessionId || !["codex", "claude"].includes(provider)) return null;
  const found = findLinkedTranscript({ meta: { provider, sessionId, paseoCwd: cwd ?? "" } }, { paths: { home: homeOf(reader) } });
  return found && ["codex", "claude"].includes(found.kind) ? found : null;
}

const nativeIdOf = (row) => String(row?.key ?? "").slice(String(row?.kind ?? "").length + 1);

// The provider sessions a Paseo chat ran on, oldest first: the ones before
// a provider switch, then the one it is on now.
function sessionsOf(record) {
  const listed = [...record.previousSessions.map((session) => ({ ...session, role: "previous" })), { provider: record.provider, sessionId: record.sessionId, role: "current" }];
  return listed.filter((session, index) => session.sessionId && listed.findIndex((entry) => entry.sessionId === session.sessionId) === index);
}

// The Paseo chat a Codex or Claude row is one provider session of, and the
// snapshot row that stands for that chat: Paseo's own row when it has one,
// else the row of the latest of its sessions that has a row. Null for a row
// that belongs to no Paseo chat.
function chatOf(row, agents, rows) {
  if (row.kind === "paseo") return null;
  const chat = agents.bySession.get(row.id ?? nativeIdOf(row));
  const record = chat ? agents.byId.get(chat.agentId) ?? null : null;
  if (!record) return null;
  const stands = rows.byAgentId.get(chat.agentId)
    ?? sessionsOf(record).map((session) => rows.byKey.get(`${session.provider}:${session.sessionId}`)).filter(Boolean).at(-1)
    ?? row;
  return { agentId: chat.agentId, role: chat.role, record, stands };
}

// The unit a row belongs to. A Paseo row is its chat: the current provider
// session and the ones before it. A Codex or Claude row whose session is
// listed in a Paseo agent record is one part of that chat ({ partOf }),
// unless it is the row that stands for the chat.
async function unitOf(row, context) {
  const reader = context.reader;
  const kind = row?.kind;
  if (!["codex", "claude", "paseo"].includes(kind)) return { key: row?.key ?? null, row, sessions: [], agentId: null, record: null, unreadable: `no transcript reader for "${kind}" sessions` };
  const agents = await agentIndex(reader);
  const chat = chatOf(row, agents, snapshotIndex(context));
  if (chat && chat.stands.key !== row.key) return { key: row.key, row, partOf: chat.stands, role: chat.role };
  const agentId = kind === "paseo" ? parsePaseoThreadKey(row.key)?.agentId ?? null : chat?.agentId ?? null;
  const record = agentId ? agents.byId.get(agentId) ?? null : null;
  if (record) {
    const sessions = sessionsOf(record).map((session) => {
      const found = nativeTranscript(reader, session.provider, session.sessionId, record.cwd);
      return { ...session, kind: found?.kind ?? null, file: found?.file ?? null };
    });
    return { key: row.key, row, agentId, record, sessions };
  }
  const direct = typeof row.meta?.file === "string" && row.meta.file.trim() ? { kind, file: row.meta.file.trim() } : null;
  const found = kind === "paseo" ? null : direct ?? nativeTranscript(reader, kind, row.id ?? nativeIdOf(row));
  return { key: row.key, row, agentId, record: null, sessions: found ? [{ provider: kind, sessionId: row.id ?? nativeIdOf(row), role: "current", kind: found.kind, file: found.file }] : [] };
}

// ---------- readings, from memory, from disk or fresh ----------

const NOT_READ_YET = Object.freeze({ available: false, notReadYet: true, reason: "not read yet: the pass ran out of its time budget" });

// What memory or the store on disk holds for a key at a stamp, or null.
function heldReading(reader, key, stamp) {
  const known = reader.readings.get(key);
  if (known?.stamp === stamp) {
    reader.stats.cacheHits += 1;
    return known.reading;
  }
  const stored = reader.store?.get(key, stamp) ?? null;
  if (!stored) return null;
  reader.stats.storeHits += 1;
  reader.readings.set(key, { stamp, reading: stored });
  return stored;
}

// A reading by its key and stamp: what is held, else a fresh read. `limit`
// is a pass's time budget: once it is spent nothing fresh is read and the
// answer is "not read yet".
async function reading(reader, key, stamp, limit, fresh) {
  const held = heldReading(reader, key, stamp);
  if (held) return held;
  if (limit?.spent()) return NOT_READ_YET;
  const read = await fresh();
  reader.readings.set(key, { stamp, reading: read });
  reader.store?.set(key, stamp, read);
  return read;
}

async function fileReading(reader, source, depth, limit) {
  let stat;
  try { stat = fs.statSync(source.file); } catch { return { source: null, available: false, reason: "the transcript file is gone" }; }
  const base = `${stat.size}:${stat.mtimeMs}:${reader.until ?? ""}`;
  const key = `file:${source.file}`;
  // A full read answers a shallow question too.
  const deep = depth === "shallow" ? heldReading(reader, key, `${base}:deep`) : null;
  if (deep) return deep;
  return reading(reader, depth === "shallow" ? `${key}:shallow` : key, `${base}:${depth}`, limit, async () => {
    const read = await readTranscriptFile(source.file, source.kind, { ...reader.budget, until: reader.until, depth, pause: reader.pause });
    reader.stats.filesRead += 1;
    reader.stats.bytesRead += read.scan?.bytesRead ?? 0;
    return read;
  });
}

async function timelineReading(reader, agentId, limit) {
  const ends = await timelineEnds(reader);
  if (!ends) return { source: "paseo-timeline", available: false, reason: "Paseo's database could not be opened" };
  const stamp = `seq:${ends.get(agentId) ?? "none"}:${reader.until ?? ""}`;
  try {
    return await reading(reader, `paseo-timeline:${agentId}`, stamp, limit, async () => {
      reader.stats.timelinesRead += 1;
      return readPaseoTimeline(reader.paseo.statements, agentId, { until: reader.until });
    });
  } catch (error) {
    // A read that failed is not kept as the timeline's reading, and the
    // connection it failed on is given up: the next pass opens the file
    // afresh and reads the timeline again.
    closePaseoDatabase(reader);
    reader.paseoUnreadable = true;
    return { source: "paseo-timeline", available: false, reason: `Paseo's timeline could not be read (${error?.code ?? "read error"})` };
  }
}

// ---------- one chat's records, merged ----------

function inImportWindow(at, windows) {
  const ms = Date.parse(at ?? "");
  return Number.isFinite(ms) && windows.some((window) => ms >= Date.parse(window.from) && ms < Date.parse(window.to));
}

const IMPORT_TIME_NOTE = "This is when the history was imported, not when the message was written. The real time is this or earlier.";
const reliable = (message) => message?.clock === "transcript";
const timeOf = (message) => Date.parse(message?.at ?? "");

// A reading's messages made ready to merge: each judged for its clock (a
// time inside a known import window, or one a timeline shares across many
// rows, is kept and marked unreliable, unless the message carries its own),
// given an id, and held once, so the recent stretch and the lists beside it
// point at the same message.
function preparedReading(read, sourceIndex, windows) {
  const byId = new Map();
  // The agent's reply kept beside a message has a time of its own, which
  // can be an import's just as the message's can.
  const replyWithItsClock = (reply) => {
    if (!reply) return reply;
    const { clockReliable, ...rest } = reply;
    return clockReliable === false || inImportWindow(reply.at, windows) ? { ...rest, timeUnreliable: true } : rest;
  };
  const prepare = (message) => {
    if (!message) return null;
    const id = `${sourceIndex}:${Number.isFinite(message.seq) ? `s${message.seq}` : Number.isFinite(message.order) ? message.order : "first"}`;
    if (byId.has(id)) return byId.get(id);
    const { clockReliable, boxAt, ...rest } = message;
    const unreliable = clockReliable === false || inImportWindow(message.at, windows);
    // The Paseo app's message box writes the moment of typing into the id
    // it gives a message, and an import does not change the id.
    const prepared = unreliable && boxAt
      ? { ...rest, at: boxAt, id, sourceIndex, clock: "transcript", timeFrom: "the message box id" }
      : { ...rest, id, sourceIndex, clock: unreliable ? "unreliable" : message.at ? "transcript" : "none" };
    if (prepared.reply) prepared.reply = { ...prepared.reply, first: replyWithItsClock(prepared.reply.first), last: replyWithItsClock(prepared.reply.last) };
    byId.set(id, prepared);
    return prepared;
  };
  // How far back the read went is the time of the oldest row it saw, and
  // that too can be the time of an import.
  const { readBackToIsImportTime, ...scan } = read.scan ?? {};
  return {
    ...read,
    scan: { ...scan, ...(scan.readBackTo && (readBackToIsImportTime || inImportWindow(scan.readBackTo, windows)) ? { readBackToNote: IMPORT_TIME_NOTE } : {}) },
    tail: read.tail.map(prepare),
    olderWishes: read.olderWishes.map(prepare),
    olderSupervisor: read.olderSupervisor.map(prepare),
    first: prepare(read.first),
    agentLastReal: prepare(read.agentLastReal),
    errorsAfter: read.errorsAfter ? { ...read.errorsAfter, last: prepare(read.errorsAfter.last) } : null
  };
}

const userSideOf = (read) => [...new Set([...read.tail, ...read.olderWishes, ...read.olderSupervisor, ...(read.first ? [read.first] : [])])].filter((message) => message.side === "user");

// Gives each message of the provider transcripts what Paseo's timeline
// knows about the same message: the kind of client id its row carries.
// Matched from the newest back, each timeline row once: by the id Paseo's
// own tag on the message quotes, else by its words, and when the words
// differ between the two records, by the same moment.
function attachPaseoRows(natives, timeline) {
  const rows = userSideOf(timeline).sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0));
  const byWords = new Map();
  const byClientId = new Map();
  for (const row of rows) {
    if (row.clientId) byClientId.set(row.clientId, row);
    if (!row.digest) continue;
    if (!byWords.has(row.digest)) byWords.set(row.digest, []);
    byWords.get(row.digest).push(row);
  }
  const messages = natives.flatMap(userSideOf).sort((a, b) => (timeOf(b) || 0) - (timeOf(a) || 0));
  const near = (row, message, within) => !(reliable(row) && reliable(message)) || Math.abs(timeOf(row) - timeOf(message)) <= within;
  const unmatched = [];
  for (const message of messages) {
    // A turn Paseo handed the agent with its tags holds messages the
    // timeline has a row for each, under the id the tag quotes: ones that
    // waited while the agent was busy, glued into one turn, or one it put
    // in again. When every piece has its row, the turn is a copy and not a
    // message more: the rows stand for the messages, each told what Paseo's
    // tag says of it, and the copy is the message box's when every piece
    // the tags call the app user's has a row with the message box's id.
    const pieces = (message.marks?.paseoTag?.pieces ?? []).filter((piece) => piece.kind === "user-message" || piece.kind === "agent-message");
    const pairs = pieces.map((piece) => ({ piece, row: byClientId.get(piece.id) ?? null }));
    if (pieces.length && pairs.every((pair) => pair.row)) {
      for (const { piece, row } of pairs) row.marks = { ...row.marks, paseoTag: { kinds: [piece.kind], pieces: [piece] } };
      const fromTheUser = pairs.filter(({ piece }) => piece.kind === "user-message");
      Object.assign(message, { copyOfPaseoRows: pairs.length, ...(fromTheUser.length && fromTheUser.every(({ row }) => row.paseo === "message-box") ? { paseo: "message-box" } : {}) });
      continue;
    }
    const twin = (byWords.get(message.digest) ?? []).find((row) => !row.twin && near(row, message, TWIN_MS));
    if (twin) Object.assign(twin, { twin: message.id }) && Object.assign(message, { paseo: twin.paseo });
    else unmatched.push(message);
  }
  for (const message of unmatched) {
    if (!reliable(message)) continue;
    const twin = rows.find((row) => !row.twin && reliable(row) && Math.abs(timeOf(row) - timeOf(message)) <= TWIN_SAME_MOMENT_MS);
    if (twin) Object.assign(twin, { twin: message.id }) && Object.assign(message, { paseo: twin.paseo });
  }
}

const sameWords = (a, b) => Boolean(a && b) && wordsDigest(a.text) === wordsDigest(b.text);

// The latest time a reading holds that is a real one.
function newestRealTime(read) {
  const times = [read.agentLastReal, read.tail.at(-1), read.errorsAfter?.last].filter(reliable).map(timeOf).filter(Number.isFinite);
  return times.length ? Math.max(...times) : 0;
}

// The first message of the conversation. Paseo's timeline starts where the
// conversation did, while a native file can start at a resume; a native
// file wins only when it holds a real, earlier time. The same message in
// both takes the native record's real time and the timeline's row facts.
function firstMessage(timeline, natives) {
  const fromTimeline = timeline?.first ?? null;
  const fromNative = natives.map((read) => read.first).filter(Boolean)
    .sort((a, b) => String(a.at ?? "").localeCompare(String(b.at ?? "")))[0] ?? null;
  if (!fromTimeline || !fromNative) return fromTimeline ?? fromNative;
  if (sameWords(fromTimeline, fromNative)) return reliable(fromNative) ? { ...fromNative, paseo: fromNative.paseo ?? fromTimeline.paseo } : fromTimeline;
  return reliable(fromTimeline) && reliable(fromNative) && fromNative.at < fromTimeline.at ? fromNative : fromTimeline;
}

function unreadable(unit, reason) {
  return {
    available: false,
    reason,
    sources: [],
    cwd: unit.record?.cwd ?? null,
    subagent: Boolean(unit.record?.subagent),
    paseo: unit.record
  };
}

// A first look is worth taking only at a file longer than one piece of a
// read: a shorter one is read whole in one piece either way.
const GLANCE_OVER_BYTES = 1024 * 1024;

// Whether a transcript file is worth a first look: it was written after
// `since`, and it is long.
function worthAGlance(file, since) {
  try {
    const stat = fs.statSync(file);
    return stat.size > GLANCE_OVER_BYTES && stat.mtimeMs >= since;
  } catch { return false; }
}

// Reads every record of one chat and merges them: the provider transcripts
// of its sessions in order, with what Paseo's timeline adds (who sent each
// message, and whatever the transcripts do not hold). `depth` "shallow"
// reads only as far as the agent's last real message, and only the session
// the chat is on now when its file is long and was written after `since`:
// a file nobody wrote to since holds no later message. `limit` is a pass's
// time budget.
async function gatherChat(unit, reader, { depth = "deep", limit = null, since = null } = {}) {
  if (unit.unreadable) return unreadable(unit, unit.unreadable);
  const windows = reader.importWindows ?? DEFAULT_IMPORT_WINDOWS;
  const files = unit.sessions.filter((session) => session.file);
  const wanted = depth === "shallow" ? files.slice(-1).filter((session) => worthAGlance(session.file, since)) : files;
  const sources = [];
  const natives = [];
  for (const session of wanted) {
    const read = await fileReading(reader, session, depth, limit);
    if (read.notReadYet) return read;
    if (!read.available) continue;
    const prepared = preparedReading(read, sources.length, windows);
    natives.push(prepared);
    sources.push({ kind: read.source, role: session.role === "current" ? "the session the chat is on now" : "a previous session of the same chat", provider: session.provider, file: session.file, sessionId: session.sessionId, openedBy: read.session?.openedBy ?? null, account: read.session?.account ?? null, scan: prepared.scan, reading: prepared });
  }
  let timeline = null;
  if (unit.agentId) {
    const read = await timelineReading(reader, unit.agentId, limit);
    if (read.notReadYet) return read;
    if (read.available) {
      timeline = preparedReading(read, sources.length, windows);
      sources.push({ kind: read.source, role: "Paseo's timeline of the whole chat", scan: timeline.scan, reading: timeline });
    }
  }
  if (!sources.length) return unreadable(unit, "no transcript for this session was found on this machine");
  if (timeline && natives.length) attachPaseoRows(natives, timeline);

  const current = natives.at(-1) ?? null;
  // The reading that holds the chat's latest words. A timeline is ahead of
  // the provider transcript when that file was never brought to this
  // machine or is of a provider this reader has no reader for.
  const lead = current && (!timeline || newestRealTime(current) + 60_000 >= newestRealTime(timeline)) ? current : (timeline ?? current);
  let spine = natives.flatMap((read) => read.tail);
  if (!natives.length) spine = timeline.tail;
  else if (timeline) {
    const newestNative = Math.max(0, ...spine.filter(reliable).map(timeOf));
    spine = [...spine, ...timeline.tail.filter((message) => !message.twin && reliable(message) && timeOf(message) > newestNative + 60_000)];
  }
  const fromTimeline = timeline ? [...timeline.tail, ...timeline.olderWishes, ...timeline.olderSupervisor].filter((message) => message.side === "user" && !message.twin) : [];
  // Beside the transcripts, a timeline row is kept when its time is real,
  // or when it proves the message box: an import-stamped row of an old
  // message would otherwise only repeat what the transcript has.
  const timelineOnly = natives.length ? fromTimeline.filter((message) => reliable(message) || message.paseo === "message-box") : fromTimeline;
  const inTime = (list) => (natives.length ? list.slice().sort((a, b) => (timeOf(a) || 0) - (timeOf(b) || 0)) : list.slice().sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)));
  const unique = (list) => [...new Set(list)];
  // A turn that only repeats messages the timeline has a row for each is
  // shown where it stands in the conversation and counted nowhere.
  const ownRecords = natives.flatMap((read) => [...read.olderSupervisor, ...read.olderWishes, ...read.tail.filter((message) => message.side === "user")]).filter((message) => !message.copyOfPaseoRows);
  const userSide = inTime(unique([...ownRecords, ...timelineOnly]));

  const others = [...natives, ...(timeline ? [timeline] : [])].filter((read) => read !== lead).reverse();
  let agentLastReal = lead.agentLastReal ?? others.find((read) => read.agentLastReal)?.agentLastReal ?? null;
  // A message whose time is unreliable takes its time from a reading that
  // holds the same words with a real time.
  if (agentLastReal && !reliable(agentLastReal)) {
    const twin = others.map((read) => read.agentLastReal).find((candidate) => reliable(candidate) && sameWords(candidate, agentLastReal));
    if (twin) agentLastReal = { ...agentLastReal, at: twin.at, clock: "transcript" };
  }
  const first = firstMessage(timeline, natives);
  const stopped = sources.find((source) => !source.scan.searchComplete);
  const read = natives.length ? natives.reduce((sum, entry) => sum + entry.counts.messages, 0) : timeline.counts.messages;
  return {
    available: true,
    sources,
    spine,
    userSide,
    first,
    firstKnown: Boolean(first) || sources.every((source) => source.reading.firstKnown),
    agentLastReal,
    errorsAfter: lead.errorsAfter,
    lastStop: lead.lastStop,
    counts: { messagesRead: read, messagesInChat: Math.max(read, timeline?.scan.messagesInTimeline ?? 0) },
    // A budget that ran out leaves older messages unread: what was not
    // found is then unknown, not absent.
    search: { complete: !stopped, ...(stopped ? { stoppedBy: stopped.scan.tailStoppedBy, in: stopped.role } : {}) },
    session: {
      openedBy: current ? sources[natives.length - 1].openedBy : null,
      account: current ? sources[natives.length - 1].account : null,
      managedByPaseo: Boolean(unit.agentId),
      startedBySupervisor: Boolean(unit.record?.startedBySupervisor),
      scheduleId: unit.record?.scheduleId ?? null,
      subagent: Boolean(unit.record?.subagent) || natives.some((entry) => entry.subagent),
      chatCreatedAt: unit.record?.createdAt ?? null
    },
    cwd: unit.record?.cwd ?? lead.cwd ?? natives.find((entry) => entry.cwd)?.cwd ?? null,
    subagent: Boolean(unit.record?.subagent) || natives.some((entry) => entry.subagent),
    paseo: unit.record
  };
}

// ---------- the same words across sessions ----------

// Records where a chat's user-side messages were seen, so another chat can
// tell that the same words reached it at the same time. Every message that
// is not an app's insert is recorded, whatever it is taken for: the same
// text can stand behind the Supervisor's label in one session and behind a
// charter header in the next. A chat read again replaces what it recorded
// before.
function recordWords(reader, unitKey, gathered) {
  for (const digest of reader.wordsOfUnit.get(unitKey) ?? []) {
    const kept = (reader.words.get(digest) ?? []).filter((entry) => entry.unit !== unitKey);
    if (kept.length) reader.words.set(digest, kept);
    else reader.words.delete(digest);
  }
  const digests = new Set();
  const put = (digest, entry) => {
    if (!digest) return;
    if (!reader.words.has(digest)) reader.words.set(digest, []);
    reader.words.get(digest).push(entry);
    digests.add(digest);
  };
  for (const message of gathered.userSide) {
    if (message.marks?.opening === "insert" || !reliable(message)) continue;
    const answer = message.reply?.last ?? message.reply?.first ?? null;
    // The agent's reply is kept only beside a message that could carry a
    // wish; for any other, whether it was answered is not known here.
    const answered = !message.reply ? "not kept in the read of that session"
      : answer ? { at: answer.at, ...(answer.timeUnreliable ? { timeUnreliable: IMPORT_TIME_NOTE } : {}), text: startOmitted(answer.text, 500) }
        : "no agent message follows it there in the part that was read";
    const entry = { unit: unitKey, at: timeOf(message), answered, long: squeeze(message.text).length >= SAME_TEXT_MIN_CHARS };
    put(message.digest, { ...entry, part: "whole" });
    put(wordsDigest(afterFirstParagraph(message.text, SAME_TEXT_MIN_CHARS)), { ...entry, part: "after the first paragraph" });
  }
  reader.wordsOfUnit.set(unitKey, [...digests]);
}

// In how many other sessions the same whole message arrived within 90
// seconds of this one.
function sameWordsElsewhere(reader, unitKey, message) {
  if (!reliable(message)) return 0;
  const at = timeOf(message);
  const units = new Set((reader.words.get(message.digest) ?? [])
    .filter((entry) => entry.unit !== unitKey && entry.part === "whole" && Math.abs(entry.at - at) <= SAME_WORDS_BURST_MS).map((entry) => entry.unit));
  return units.size;
}

// The other sessions the same text went to within a few minutes: the whole
// message, or everything after a first paragraph that differs (the
// Supervisor's forward tool puts its own note there), and whether the agent
// there answered it. Only a text long enough to be somebody's own is looked
// for: a stock word or a generic relay reaches many unrelated sessions.
function sameTextElsewhere(reader, unitKey, message) {
  if (!reliable(message)) return [];
  const at = timeOf(message);
  const whole = squeeze(message.text).length >= SAME_TEXT_MIN_CHARS ? message.digest : null;
  const body = wordsDigest(afterFirstParagraph(message.text, SAME_TEXT_MIN_CHARS));
  const found = new Map();
  const look = (digest, mine) => {
    for (const entry of reader.words.get(digest) ?? []) {
      if (entry.unit === unitKey || Math.abs(entry.at - at) > SAME_TEXT_FORWARD_MS || found.has(entry.unit)) continue;
      // The whole of a short message there is not this text after its
      // first paragraph, even when the first words agree.
      if (entry.part === "whole" && !entry.long) continue;
      found.set(entry.unit, { ...entry, same: mine === "whole" && entry.part === "whole" ? "the whole message" : "the text after a first paragraph that differs" });
    }
  };
  if (whole) look(whole, "whole");
  if (body) look(body, "after the first paragraph");
  return [...found.values()];
}


// ---------- one chat's facts ----------

const clockOf = (message) => (message ? { at: message.at, reliable: reliable(message), ...(reliable(message) ? {} : message.at ? { note: IMPORT_TIME_NOTE } : {}) } : null);
const newest = (list) => list.reduce((latest, message) => (!latest || (timeOf(message) || 0) >= (timeOf(latest) || 0) ? message : latest), null);

// Every key the Supervisor may have recorded something under for one chat:
// the chat's own, and one for each provider session it ran on.
function chatKeys(unit) {
  return [...new Set([unit.key, ...(unit.sessions ?? []).map((session) => `${session.provider}:${session.sessionId}`)])];
}

// The gathered chat with every user-side message labelled and the clocks
// that follow from the labels.
function judgedChat(gathered, unit, context) {
  if (!gathered.available) return gathered;
  const reader = context.reader;
  const log = actionsByThread(context);
  const keys = chatKeys(unit);
  const actions = keys.flatMap((key) => log.byThread.get(key) ?? []);
  // Opened by the Supervisor: Paseo's record carries its label, or the
  // Supervisor's own record of the sessions it created lists this one.
  const chat = { ...gathered.session, startedBySupervisor: gathered.session.startedBySupervisor || keys.some((key) => Boolean(context.state?.createdSessions?.[key])) };
  const labelled = new Map();
  const label = (message) => {
    if (!message) return null;
    if (message.side !== "user") return { ...message, author: message.side === "error" ? AUTHOR.ERROR : AUTHOR.AGENT };
    if (!labelled.has(message.id)) {
      // A message is judged by who opened the provider session it is in.
      const session = { ...chat, openedBy: gathered.sources[message.sourceIndex]?.openedBy ?? null };
      labelled.set(message.id, { ...message, ...labelUserMessage(message, { session, actions, logStartsAt: log.firstAt, sameWordsElsewhere: message.wish ? sameWordsElsewhere(reader, unit.key, message) : 0 }) });
    }
    return labelled.get(message.id);
  };
  const userSide = gathered.userSide.map(label);
  const typed = userSide.filter((message) => message.author === AUTHOR.TYPED);
  const ownerWords = userSide.filter(isOwnersWish);
  const unproven = userSide.filter(mayBeTheOwners);
  const supervisor = userSide.filter(isTheSupervisors);
  const agentLastReal = label(gathered.agentLastReal);
  const errorsAfter = gathered.errorsAfter ? { ...gathered.errorsAfter, last: label(gathered.errorsAfter.last) } : null;
  return {
    ...gathered,
    session: chat,
    spine: gathered.spine.map(label),
    userSide,
    first: label(gathered.first),
    owner: { typed, words: ownerWords },
    unproven,
    supervisor: { nearEnd: supervisor.slice(-6), countInRead: supervisor.length },
    agent: { lastReal: agentLastReal, errorsAfter },
    clocks: {
      ownerTypedHereProven: clockOf(newest(typed)),
      ownerWordsLastArrived: clockOf(newest(ownerWords)),
      lastUnprovenUserSideMessage: clockOf(newest(unproven)),
      agentLastReallySpoke: clockOf(agentLastReal),
      supervisorLastWrote: clockOf(newest(supervisor)),
      lastErrorLine: clockOf(errorsAfter?.last ?? null)
    }
  };
}

// What a chat's records looked like when they were read: the size and
// change time of each transcript file and where its Paseo timeline ended.
async function stampOf(reader, unit) {
  const parts = [];
  for (const session of unit.sessions ?? []) {
    if (!session.file) continue;
    try {
      const stat = fs.statSync(session.file);
      parts.push(`${session.file}:${stat.size}:${stat.mtimeMs}`);
    } catch { parts.push(`${session.file}:gone`); }
  }
  if (unit.agentId) parts.push(`seq:${(await timelineEnds(reader))?.get(unit.agentId) ?? "none"}`);
  return `${parts.join("|")}|${reader.until ?? ""}`;
}

// A chat's merged records, kept until one of its files or its timeline
// changes. `limit` is a pass's time budget.
async function gatheredChat(unit, reader, limit = null) {
  const stamp = await stampOf(reader, unit);
  const known = reader.units.get(unit.key);
  if (known?.stamp === stamp) return known.gathered;
  const gathered = await gatherChat(unit, reader, { limit });
  if (gathered.notReadYet) return gathered;
  if (gathered.available) recordWords(reader, unit.key, gathered);
  reader.units.set(unit.key, { stamp, gathered });
  reader.glances.delete(unit.key);
  return gathered;
}

function contextReader(context) {
  return context.reader ?? (context.reader = createStallReader(context));
}

// Everything the records say about one chat: its messages with who each is
// from as far as a record proves, the agent's last real message, and the
// clocks. `context` holds { reader, snapshot, state, actionLog, now }. A row
// that is only a part of a chat listed on its own answers with that chat's
// facts and says so in `partOf`.
export async function readSessionFacts(row, context = {}) {
  contextReader(context);
  const unit = await unitOf(row, context);
  if (unit.partOf) return { ...(await readSessionFacts(unit.partOf, context)), partOf: { key: unit.partOf.key, role: unit.role } };
  const gathered = await gatheredChat(unit, context.reader);
  if (gathered.notReadYet) return gathered;
  return { ...judgedChat(gathered, unit, context), unit };
}

// ---------- the Supervisor's own record for one session ----------

const ATTEMPT_STATUSES = new Set(["sent", "blocked", "failed", "stale"]);

// What the Supervisor already tried for one chat: per message type how
// often it tried, how often the message was delivered and why not; what its
// send-or-wait judge decided; and every card it raised and how each ended.
// `keys` are the keys it may have recorded the chat under: the first is the
// chat's own.
function supervisorRecord(keys, context) {
  const log = actionsByThread(context);
  const actions = [...new Set(keys.flatMap((key) => log.byThread.get(key) ?? []))];
  const key = keys[0];
  const messages = new Map();
  const judgments = new Map();
  for (const action of actions) {
    const type = action.playbook ?? action.kind ?? "unnamed";
    // A judgment (send, wait or ask the owner; a card review) and any other
    // record that is not an attempt to deliver, counted by its outcome.
    if (action.kind === "decisions" || action.kind === "review" || !ATTEMPT_STATUSES.has(action.status)) {
      const name = `${action.kind ?? "action"}:${type}`;
      const entry = judgments.get(name) ?? { type, kind: action.kind ?? null, times: 0, verdicts: {}, lastAt: null, lastReason: null };
      entry.times += 1;
      const verdict = action.verdict ?? action.status ?? "none";
      entry.verdicts[verdict] = (entry.verdicts[verdict] ?? 0) + 1;
      if (!entry.lastAt || action.at > entry.lastAt) Object.assign(entry, { lastAt: action.at ?? null, lastReason: action.reason ?? null });
      judgments.set(name, entry);
      continue;
    }
    const entry = messages.get(type) ?? { type, attempts: 0, delivered: 0, notDelivered: 0, firstAt: null, lastAt: null, reasons: new Map() };
    entry.attempts += 1;
    if (action.status === "sent") entry.delivered += 1;
    else {
      entry.notDelivered += 1;
      const reason = `${action.status}: ${action.detail ?? action.reason ?? "no reason recorded"}`;
      entry.reasons.set(reason, (entry.reasons.get(reason) ?? 0) + 1);
    }
    if (action.at && (!entry.firstAt || action.at < entry.firstAt)) entry.firstAt = action.at;
    if (action.at && (!entry.lastAt || action.at > entry.lastAt)) entry.lastAt = action.at;
    messages.set(type, entry);
  }
  const ledger = context.state?.ledger?.[key] ?? null;
  const cards = (Array.isArray(context.state?.questions) ? context.state.questions : [])
    .filter((question) => keys.some((entry) => question?.threadKey === entry || (Array.isArray(question?.threadKeys) && question.threadKeys.includes(entry))))
    .sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")));
  const considered = context.state?.consideredAsks?.[key] ?? null;
  return {
    actionLogStartsAt: log.firstAt,
    messages: [...messages.values()].map(({ reasons, ...entry }) => ({
      ...entry,
      whyNotDelivered: [...reasons.entries()].sort((a, b) => b[1] - a[1]).map(([reason, times]) => ({ reason, times }))
    })),
    judgments: [...judgments.values()],
    ledger: ledger ? {
      attemptsWithoutProgress: ledger.attemptsWithoutProgress ?? 0,
      lastMessageAt: ledger.lastNudgeAt ?? null,
      messages: Object.values((ledger.nudges ?? []).reduce((byType, nudge) => {
        const type = `${nudge.playbook ?? "unnamed"} (${nudge.status ?? "status not recorded"})`;
        byType[type] ??= { type, times: 0, lastAt: null };
        byType[type].times += 1;
        if (!byType[type].lastAt || nudge.at > byType[type].lastAt) byType[type].lastAt = nudge.at ?? null;
        return byType;
      }, {})),
      undelivered: ledger.undelivered ? { times: ledger.undelivered.count ?? null, since: ledger.undelivered.since ?? null, lastAt: ledger.undelivered.lastAt ?? null, reason: ledger.undelivered.reason ?? null } : null
    } : null,
    cards: cards.map((card) => ({
      kind: card.kind ?? null,
      title: card.title ?? null,
      raisedAt: card.createdAt ?? null,
      status: card.status ?? null,
      ended: card.status === "open" ? "still open"
        : card.status === "resolved" ? (card.answer ? `answered: ${typeof card.answer === "string" ? card.answer : JSON.stringify(card.answer)}` : `closed: ${card.resolveReason ?? "no reason recorded"}`)
          : card.status === "expired" ? `expired with no answer at ${card.expiredAt ?? card.updatedAt ?? "a time not recorded"}`
            : `${card.status ?? "status not recorded"}`
    })),
    closedAsk: considered ? { closedAt: toIso(considered.closedAt), outcome: considered.outcome ?? null, reason: considered.reason ?? null } : null
  };
}

// A card that only reports: the session finished a turn, or hit an error.
const NOTICE_CARD_KINDS = new Set(["completed", "session-error", "limit", "infra"]);

// ---------- pull requests ----------

// GitHub takes a repository's name in any letter case, and the Supervisor's
// two records do not agree on one: its record of merged and closed pull
// requests is keyed in lower case, its stored reads as each was written.
const sameRef = (ref) => String(ref ?? "").toLowerCase();

// The Supervisor's records of pull requests, each keyed without regard to
// letter case: its last full reads, its record of merged and closed ones,
// and the rows of sessions.
function pullRequestRecords(context) {
  if (context.prRecords) return context.prRecords;
  const reads = new Map();
  for (const [ref, read] of Object.entries(context.state?.lastPrReads ?? {})) {
    const known = reads.get(sameRef(ref));
    // Two spellings of one reference: the later read stands.
    if (!known || String(read?.readAt ?? "") >= String(known.read?.readAt ?? "")) reads.set(sameRef(ref), { ref, read });
  }
  const terminal = new Map(Object.entries(context.state?.terminalPrs ?? {}).map(([ref, record]) => [sameRef(ref), { ref, record }]));
  const rows = new Map((context.snapshot?.threads ?? []).filter((thread) => thread?.pr?.ref).map((thread) => [sameRef(thread.pr.ref), thread.pr]));
  context.prRecords = { reads, terminal, rows };
  return context.prRecords;
}

// What the Supervisor's stored reads know of one pull request: its last
// full read, its record of merged and closed pull requests, and the rows of
// other sessions. No call to GitHub is made here.
function storedPullRequest(ref, context) {
  const records = pullRequestRecords(context);
  const read = records.reads.get(sameRef(ref))?.read ?? null;
  const terminal = records.terminal.get(sameRef(ref))?.record ?? null;
  const row = records.rows.get(sameRef(ref)) ?? null;
  if (!read && !terminal && !row) return null;
  const where = [read ? "the Supervisor's last stored read" : null, terminal ? "its record of merged and closed pull requests" : null, row ? "a session's row" : null].filter(Boolean);
  return {
    // As a read or a row spells it; the record of merged and closed pull
    // requests holds it in lower case.
    ref: records.reads.get(sameRef(ref))?.ref ?? row?.ref ?? ref,
    title: read?.title ?? row?.title ?? null,
    state: terminal?.state ?? read?.state ?? row?.state ?? null,
    draft: (read?.isDraft ?? row?.isDraft) === true,
    mergedAt: terminal?.mergedAt ?? read?.mergedAt ?? row?.mergedAt ?? null,
    closedAt: terminal?.closedAt ?? read?.closedAt ?? row?.closedAt ?? null,
    author: read?.author ?? row?.author ?? null,
    readAt: read?.readAt ?? terminal?.verifiedAt ?? (row ? context.snapshot?.at ?? null : null),
    recordedIn: where.join(", "),
    read,
    row
  };
}

// The pull requests on record, by number, to resolve a bare "#123". One
// pull request spelled in two letter cases is one.
function knownPullRequestNumbers(context) {
  if (context.prNumbers) return context.prNumbers;
  const byNumber = new Map();
  const records = pullRequestRecords(context);
  for (const ref of [...records.reads.keys(), ...records.terminal.keys(), ...records.rows.keys()]) {
    const parsed = parsePrRef(ref);
    if (!parsed) continue;
    if (!byNumber.has(parsed.number)) byNumber.set(parsed.number, new Set());
    byNumber.get(parsed.number).add(ref);
  }
  context.prNumbers = byNumber;
  return byNumber;
}

const PR_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/g;
const PR_REF_RE = /(?<![\w/.-])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)\b/g;
// A bare number: "#451", or a number after "PR" or "pull request".
const PR_BARE_RE = /(?:(?<![\w/#&])#|\b(?:PRs?|pull requests?)\s+#?)(\d{1,6})\b/gi;
const NAMED_PRS_SHOWN = 8;

// The pull requests the conversation names, with what the Supervisor's own
// stored reads know of each. A full reference is taken as written. A bare
// number is a pull request of the session's own repository when it has one:
// the same number in another repository is other work, and is not offered.
// Only for a session with no repository on record are the pull requests on
// record with that number given, marked as matched by number alone.
function namedPullRequests(texts, row, context) {
  const own = sameRef(row.pr?.ref);
  const named = new Map();
  const note = (ref, entry) => { if (sameRef(ref) !== own && !named.has(sameRef(ref))) named.set(sameRef(ref), { ref, ...entry }); };
  const byNumber = knownPullRequestNumbers(context);
  for (const text of texts) {
    const body = String(text ?? "");
    for (const match of body.matchAll(PR_URL_RE)) note(prRefKey(match[1], Number(match[2])), { as: prRefKey(match[1], Number(match[2])), matchedBy: "the repository and number written in the conversation" });
    for (const match of body.matchAll(PR_REF_RE)) note(prRefKey(match[1], Number(match[2])), { as: match[0], matchedBy: "the repository and number written in the conversation" });
    for (const match of body.matchAll(PR_BARE_RE)) {
      const number = Number(match[1]);
      const inOwnRepo = row.repo ? prRefKey(row.repo, number) : null;
      const candidates = [...(byNumber.get(number) ?? [])];
      const calledAPullRequest = /pr|pull/i.test(match[0]);
      if (inOwnRepo) {
        if (candidates.includes(sameRef(inOwnRepo))) note(inOwnRepo, { as: `#${number}`, matchedBy: "its number, in this session's own repository" });
        else if (calledAPullRequest) note(`#${number}`, { as: `#${number}`, unknown: true });
      } else if (candidates.length && candidates.length <= 3) {
        for (const ref of candidates) note(ref, { as: `#${number}`, matchedBy: `its number alone: the conversation did not name the repository, and this session has none on record${candidates.length > 1 ? `; ${candidates.length} pull requests on record have this number` : ""}` });
      } else if (calledAPullRequest) note(`#${number}`, { as: `#${number}`, unknown: true });
    }
  }
  const known = [];
  const notOnRecord = [];
  for (const entry of named.values()) {
    const stored = entry.unknown ? null : storedPullRequest(entry.ref, context);
    if (!stored) { notOnRecord.push(entry.as); continue; }
    known.push({
      named: entry.as,
      ref: stored.ref,
      matchedBy: entry.matchedBy,
      title: stored.title ? cut(stored.title, 120) : null,
      state: stored.state,
      draft: stored.draft,
      mergedAt: stored.mergedAt,
      closedAt: stored.closedAt,
      readAt: stored.readAt,
      recordedIn: stored.recordedIn
    });
  }
  return {
    onRecord: known.slice(0, NAMED_PRS_SHOWN),
    moreOnRecordNotShown: Math.max(0, known.length - NAMED_PRS_SHOWN),
    // Named in the conversation, but the Supervisor has never read them:
    // their state is not known here.
    notOnRecord: [...new Set(notOnRecord)].slice(0, 12)
  };
}

// The names a repository's long-lived branches go by, in lower case: the
// ones the pull request audit calls generic, and the usual names of a
// trunk or a release line. A session sits on one before it branches, and a
// pull request from a fork or for a release has one as its head, so two of
// these matching says nothing about whose work it is.
const TRUNK_BRANCH_NAMES = new Set(["main", "master", "head", "trunk", "develop", "development", "dev", "staging", "stage", "prod", "production", "release"]);

// Whether a record ties a pull request to a session's own work: it was
// opened from the branch the session is on (`headBranch`), in the session's
// own repository. A branch name alone ties nothing: "main" is a branch of
// every repository. Null when a branch is not on record, when the names
// match and the session's repository is not on record, or when the name
// they share is a trunk's: for some sessions the repository on record is
// taken from the pull request itself, so only a working branch's name
// tells one session's pull request from another's.
function openedFromOwnBranch(row, pr, headBranch) {
  if (!headBranch || !row.branch) return null;
  if (headBranch !== row.branch) return false;
  const repo = parsePrRef(pr.ref)?.repo ?? null;
  if (!repo || !row.repo) return null;
  if (sameRef(repo) !== sameRef(row.repo)) return false;
  return TRUNK_BRANCH_NAMES.has(headBranch.toLowerCase()) ? null : true;
}

// The pull request the Supervisor attached to the session, with each field
// named for what it holds and every date a record on this machine has.
function pullRequestFacts(row, context) {
  const pr = row.pr ?? null;
  if (!pr) return null;
  const stored = storedPullRequest(pr.ref, context);
  const read = stored?.read ?? null;
  const state = stored?.state ?? pr.state ?? null;
  const settled = ["MERGED", "CLOSED"].includes(String(state ?? "").toUpperCase());
  const author = pr.author ?? read?.author ?? null;
  const headBranch = pr.headRef ?? read?.headRef ?? null;
  const byOwnAccount = pr.authoredByViewer ?? read?.authoredByViewer ?? null;
  return {
    ref: pr.ref ?? null,
    title: pr.title ? cut(pr.title, 200) : null,
    // How the session came to have this pull request, so a wrong match can
    // be doubted.
    referenceFrom: "The Supervisor attached it to this session: it is the first pull request named in the session's messages or title, or the one open on its branch. The session's main work may be in another pull request.",
    state,
    draft: pr.isDraft === true,
    author: author ?? "not in the Supervisor's record",
    ...(byOwnAccount === null ? {} : {
      openedFromTheAccountTheSupervisorUses: byOwnAccount === true,
      ...(byOwnAccount === true ? { authorNote: "GitHub does not count an approving review from a pull request's own author. The agents on this machine push under this account, so an approval has to come from another person, or the owner has to choose an administrator merge." } : {})
    }),
    baseBranch: pr.baseRef ?? read?.baseRef ?? "not in the Supervisor's record",
    headBranch: headBranch ?? "not in the Supervisor's record",
    openedFromThisSessionsBranch: openedFromOwnBranch(row, pr, headBranch),
    // Shortened as git shortens a commit id.
    headCommit: String(pr.headOid ?? pr.head ?? read?.headOid ?? "").slice(0, 12) || null,
    changedFiles: pr.changedFiles ?? read?.changedFiles ?? null,
    files: Array.isArray(pr.files) ? pr.files.slice(0, 12) : [],
    checks: pr.ci?.state ?? pr.ciState ?? read?.ci?.state ?? null,
    failingChecks: Array.isArray(pr.ci?.failing) ? pr.ci.failing.slice(0, 8).map((check) => (typeof check === "string" ? check : check?.name ?? String(check))) : [],
    // GitHub's merge state (CLEAN, BLOCKED, BEHIND, DIRTY) says whether
    // GitHub would merge now; the conflict flag says only whether the branch
    // conflicts with its base. A pull request can be BLOCKED with no conflict.
    mergeState: pr.mergeState ?? read?.mergeState ?? null,
    conflictsWithBase: pr.mergeable ?? read?.mergeable ?? "not in the Supervisor's record",
    reviewDecision: pr.reviewDecision ?? read?.reviewDecision ?? null,
    mergedAt: stored?.mergedAt ?? (String(state ?? "").toUpperCase() === "MERGED" ? "merged; no record on this machine has the date" : null),
    closedAt: stored?.closedAt ?? (String(state ?? "").toUpperCase() === "CLOSED" ? "closed; no record on this machine has the date" : null),
    // When the Supervisor last read it from GitHub. Its state may have
    // changed since; a merged or closed one cannot go back.
    readAt: stored?.readAt ?? context.snapshot?.at ?? null,
    readFrom: stored?.recordedIn ?? "this session's row in the Supervisor's snapshot",
    ...(settled ? {} : { mayHaveChangedSinceRead: true })
  };
}

// The messages a chat's pull requests are looked for in. The agent's last
// report comes first: when the conversation names more pull requests than a
// bundle shows, the ones it names are kept.
function pullRequestTexts(facts) {
  if (!facts.available) return [];
  return [facts.agent.lastReal?.text, facts.first?.text, ...facts.owner.words.slice(-3).map((message) => message.text), ...facts.unproven.slice(-3).map((message) => message.text), ...facts.spine.slice(-20).map((message) => message.text)];
}

// What the pull request records say for one chat, as a bundle shows them:
// the pull request the Supervisor attached to it, and the ones its
// conversation names. `facts` is the chat's reading (readSessionFacts). For
// a caller that has to tell when those records changed without building the
// whole bundle.
export function pullRequestRecord(row, facts, context = {}) {
  return { own: pullRequestFacts(row, context), named: namedPullRequests(pullRequestTexts(facts), row, context) };
}

// ---------- how the session can be reached ----------

// A usage limit is recorded on the session that hit it, but it holds for
// the whole account at that model provider. This gathers the limits still
// in force, by account, from the rows that carry one.
async function accountLimits(context, now) {
  if (context.accountLimits) return context.accountLimits;
  const limits = new Map();
  for (const row of context.snapshot?.threads ?? []) {
    if (row?.error?.kind !== "usage-limit" || !(Date.parse(row.error.resetAt ?? "") > now)) continue;
    const unit = await unitOf(row, context);
    if (unit.partOf) continue;
    const gathered = await gatheredChat(unit, context.reader);
    const account = gathered.available ? gathered.session.account : null;
    if (!account) continue;
    const key = `${account.provider}:${account.id}`;
    const known = limits.get(key) ?? { until: row.error.resetAt, sessions: [] };
    if (row.error.resetAt > known.until) known.until = row.error.resetAt;
    known.sessions.push(row.key);
    limits.set(key, known);
  }
  context.accountLimits = limits;
  return limits;
}

// A short name for an account that is not its identifier.
const accountHandle = (account) => `A-${createHash("sha256").update(`account:${account.provider}:${account.id}`).digest("hex").slice(0, 6)}`;

async function reachOf(row, facts, context, now) {
  const record = facts.paseo ?? null;
  const cwd = facts.cwd ?? null;
  const routes = context.state?.unavailableModelRoutes && typeof context.state.unavailableModelRoutes === "object" ? Object.values(context.state.unavailableModelRoutes) : [];
  const provider = String(row.provider ?? record?.provider ?? "").toLowerCase();
  const model = String(row.model ?? "").toLowerCase();
  const unavailable = routes.find((route) => String(route?.provider ?? "").toLowerCase() === provider && String(route?.model ?? "").toLowerCase() === model
    && Date.parse(route?.until ?? "") > now) ?? null;
  const paseoClosed = row.kind === "paseo" ? (row.paseoClosed === true || record?.lastStatus === "closed") : null;
  const account = facts.available ? facts.session.account : null;
  const limit = account ? (await accountLimits(context, now)).get(`${account.provider}:${account.id}`) ?? null : null;
  const onOthers = limit ? limit.sessions.filter((key) => key !== row.key).length : 0;
  return {
    route: row.route ?? null,
    routeNote: row.route ? null : "The Supervisor has no way recorded to message this session.",
    ...(row.kind === "paseo" ? {
      paseoChatClosed: paseoClosed,
      paseoChatArchived: Boolean(record?.archivedAt),
      ...(paseoClosed ? { paseoClosedNote: "Paseo has unloaded this chat. The Supervisor's own messages to a closed chat are refused; a message the owner sends reopens it." } : {})
    } : {}),
    workingFolder: cwd ? { path: cwd, exists: fs.existsSync(cwd), checkedAt: new Date().toISOString() } : { path: null, exists: null },
    watchOnly: /^watch-only chat/i.test(String(row.decision?.reason ?? "")) || row.watchOnly === true,
    error: row.error ? { kind: row.error.kind ?? null, text: row.error.text ? cut(row.error.text, 600) : null, usageLimitResetsAt: row.error.resetAt ?? null } : null,
    ...(account ? {
      codexAccount: {
        account: accountHandle(account),
        modelProvider: account.provider,
        ...(limit ? {
          usageLimitUntil: limit.until,
          usageLimitRecordedOn: `${limit.sessions.length} session${limit.sessions.length === 1 ? "" : "s"} on this account${onOthers && onOthers === limit.sessions.length ? ", none of them this one" : ""}`,
          usageLimitNote: "A usage limit belongs to the account, not to the session that hit it. Until it lifts, a message to any session on this account will most likely be refused; the work can move sooner to an account that is working."
        } : {})
      }
    } : {}),
    model: { provider: row.provider ?? record?.provider ?? null, model: row.model ?? null, listedUnavailable: Boolean(unavailable), ...(unavailable ? { unavailableUntil: unavailable.until, unavailableReason: unavailable.reason ?? null } : {}) }
  };
}

// ---------- related sessions ----------

// A working folder this many sessions share says nothing about any two of
// them (a repository's main checkout).
const SHARED_FOLDER_MAX = 6;
const RELATED_SHOWN = 6;
// How another session is related, in the words a bundle uses. Only the
// first two rest on a record that names both sessions. The two after them
// are an inference from three facts (one folder, matching titles, the
// later one created under the Supervisor's label): no record says why the
// later one was created, so the words say only what is recorded.
const RELATIONS = Object.freeze({
  recordedContinuation: "a recorded continuation of this chat (see tiedByARecord)",
  recordedSource: "the chat this one is a recorded continuation of (see tiedByARecord)",
  laterSameTitle: "the same working folder and a matching title, created later with the label that the Supervisor created it (no record says it was created to continue this one)",
  earlierSameTitle: "the same working folder and a matching title, created earlier; this one carries the label that the Supervisor created it (no record says this one was created to continue it)",
  pullRequest: "the same pull request",
  folder: "the same working folder",
  accountAndFolder: "the same account and working folder, opened within a day of this one (weak: many sessions share this folder)",
  title: "the same title only (weak: nothing else links them)"
});
// How close two chats on one account in one folder must have been opened
// to be shown beside each other.
const OPENED_TOGETHER_MS = DAY;

const titleKey = (title) => String(title ?? "").replace(/\s+/g, " ").trim().toLowerCase();

// What the reader holds for a chat it has read that relating it needs: its
// working folder, the account it runs on and when it was opened (Paseo's
// record of the chat, else the real time of its first message).
function heldChat(reader, key, record) {
  const held = reader.units.get(key)?.gathered;
  const read = held?.available ? held : null;
  const account = read?.session.account ?? null;
  const opened = Date.parse(record?.createdAt ?? (reliable(read?.first) ? read.first.at : ""));
  return {
    cwd: record?.cwd ?? read?.cwd ?? null,
    account: account ? `${account.provider}:${account.id}` : null,
    openedAt: Number.isFinite(opened) ? opened : null
  };
}

// One chat as the relation index holds it: its record, folder, account and
// title, the keys the Supervisor may have recorded it under, the provider
// sessions it ran on, and whether a record ties its pull request to its own
// work.
function relationEntry(row, record, context) {
  const sessions = record ? sessionsOf(record) : [{ provider: row.kind, sessionId: nativeIdOf(row) }];
  return {
    row,
    record,
    ...heldChat(context.reader, row.key, record),
    title: titleKey(row.title),
    ref: sameRef(row.pr?.ref) || null,
    keys: [...new Set([row.key, ...sessions.map((session) => `${session.provider}:${session.sessionId}`)])],
    sessionIds: new Set(sessions.map((session) => session.sessionId).filter(Boolean)),
    // Every id and key the chat is known by, for replacing them by its
    // handle wherever a quoted line carries one.
    ids: [...new Set([row.key, nativeIdOf(row), record?.id, ...sessions.map((session) => session.sessionId)].filter(Boolean))],
    ownsPullRequest: row.pr ? pullRequestFacts(row, context).openedFromThisSessionsBranch === true : false
  };
}

// What each snapshot row is to the others. A row that is only a part of a
// chat is left out; a provider session's row that stands for its Paseo chat
// carries the chat's record. The account and the opening time are known for
// the chats the reader has read: all the candidates once a pass of the list
// has run.
async function relationIndex(context) {
  const threads = Array.isArray(context.snapshot?.threads) ? context.snapshot.threads : [];
  if (context.relationIndex?.threads === threads) return context.relationIndex;
  const agents = await agentIndex(context.reader);
  const rows = snapshotIndex(context);
  const entries = [];
  const byFolder = new Map();
  for (const row of threads) {
    if (!row?.key) continue;
    const chat = chatOf(row, agents, rows);
    if (chat && chat.stands.key !== row.key) continue;
    const agentId = row.kind === "paseo" ? parsePaseoThreadKey(row.key)?.agentId ?? null : chat?.agentId ?? null;
    const entry = relationEntry(row, agentId ? agents.byId.get(agentId) ?? null : null, context);
    entries.push(entry);
    if (entry.cwd) byFolder.set(entry.cwd, (byFolder.get(entry.cwd) ?? 0) + 1);
  }
  context.relationIndex = { threads, entries, byFolder, byHandle: new Map(entries.map((entry) => [stallHandle(entry.row.key), entry])) };
  return context.relationIndex;
}

// The Supervisor's failover record that names `to` as the session the work
// of `from` went to, directly or through a chain of failovers, or null. The
// record is the state's providerFailovers table: the key of the session
// that failed, with the key of the one created to carry on and the time.
function failoverRecord(from, to, failovers) {
  if (!failovers || typeof failovers !== "object") return null;
  const targets = new Set(to.keys);
  const seen = new Set(from.keys);
  let reached = [...from.keys];
  for (let hops = 1; reached.length; hops += 1) {
    const next = [];
    for (const key of reached) {
      const link = failovers[key];
      const newKey = typeof link?.newKey === "string" ? link.newKey : null;
      if (!newKey || seen.has(newKey)) continue;
      if (targets.has(newKey)) return { at: toIso(link.at), hops };
      seen.add(newKey);
      next.push(newKey);
    }
    reached = next;
  }
  return null;
}

// The record that says `other` carries on the chat `mine`, or null: the
// Supervisor's failover record, or Paseo's record of `other` listing one of
// this chat's provider sessions among its previous sessions.
function continuationRecord(mine, other, context) {
  const failover = failoverRecord(mine, other, context.state?.providerFailovers);
  if (failover) return { kind: "failover", ...failover };
  if (other.record?.previousSessions.some((session) => mine.sessionIds.has(session.sessionId))) return { kind: "previous-sessions" };
  return null;
}

// What ties another chat to this one by a record that names both, or null:
// a record that the other carries this one on, or one pull request that the
// Supervisor's read ties to each of them (opened in its repository from the
// branch it is on). A shared folder, a matching title and a creation label
// name no other session, so they tie nothing.
function recordedTie(mine, other, context) {
  const continuation = continuationRecord(mine, other, context);
  if (continuation) return continuation;
  if (mine.ref && mine.ref === other.ref && mine.ownsPullRequest && other.ownsPullRequest) return { kind: "pull-request", ref: other.row.pr.ref };
  return null;
}

// A tie in words, as a record states it and no further: nothing here says
// why a session was created or that the work is the same. A tie runs from
// the session that was carried on to the one that carries it on;
// `fromTheLater` says it from the later one's side.
export function recordedTieInWords(tie, { fromTheLater = false } = {}) {
  const [earlier, later] = fromTheLater ? ["the other session", "this session"] : ["this session", "the other session"];
  if (tie?.kind === "failover") {
    const on = Number.isFinite(Date.parse(tie.at ?? "")) ? ` of ${tie.at.slice(0, 10)}` : "";
    return `The Supervisor's failover record${on} names ${later} as the one that carries ${earlier} on${tie.hops > 1 ? ", through a chain of failovers" : ""}.`;
  }
  if (tie?.kind === "previous-sessions") return `Paseo's record of ${later} lists a provider session of ${earlier} among its previous sessions.`;
  if (tie?.kind === "pull-request") return `Pull request ${tie.ref} was opened from the branch both sessions are on, in the repository both work in.`;
  return null;
}

// How another session is related to this one, strongest relation first, or
// null when nothing links them.
function relationOf(mine, other, byFolder, context) {
  if (continuationRecord(mine, other, context)) return "recordedContinuation";
  if (continuationRecord(other, mine, context)) return "recordedSource";
  const sameFolder = Boolean(mine.cwd) && mine.cwd === other.cwd;
  if (sameFolder && titlesMatchForFailover(mine.row.title, other.row.title) && mine.record && other.record) {
    const earlier = String(mine.record.createdAt ?? "") < String(other.record.createdAt ?? "");
    if (other.record.startedBySupervisor && earlier) return "laterSameTitle";
    if (mine.record.startedBySupervisor && !earlier) return "earlierSameTitle";
  }
  if (mine.ref && mine.ref === other.ref) return "pullRequest";
  if (sameFolder && (byFolder.get(mine.cwd) ?? 0) <= SHARED_FOLDER_MAX) return "folder";
  // In a folder many sessions share, two chats on one account opened within
  // a day of each other are likely one piece of work begun twice.
  if (sameFolder && mine.account && mine.account === other.account && mine.openedAt !== null && other.openedAt !== null
    && Math.abs(mine.openedAt - other.openedAt) <= OPENED_TOGETHER_MS) return "accountAndFolder";
  if (mine.title && mine.title === other.title) return "title";
  return null;
}

// A chat's own entry in the relation index.
const ownEntry = (index, row, unit, context) => index.entries.find((entry) => entry.row.key === row.key) ?? relationEntry(row, unit.record, context);

// The other sessions a "replaced" verdict could name with something on
// record beside it: each one tied to this chat by a record that names both
// (recordedTie), and each one only inferred to carry it on (the same folder,
// a matching title, created later under the Supervisor's label). For each:
// the tie or none, what Paseo's record says of its creation, and when its
// agent last really spoke, from its transcript. Whether the work moved there
// is for the caller to decide from these. For a caller that has to know this
// without building the chat's bundle.
export async function laterSessionsOf(row, context = {}) {
  contextReader(context);
  const asked = await unitOf(row, context);
  const chatRow = asked.partOf ?? row;
  const unit = asked.partOf ? await unitOf(chatRow, context) : asked;
  const index = await relationIndex(context);
  const mine = ownEntry(index, chatRow, unit, context);
  const later = [];
  for (const entry of index.entries) {
    if (entry.row.key === chatRow.key) continue;
    const tie = recordedTie(mine, entry, context);
    const inferred = !tie && relationOf(mine, entry, index.byFolder, context) === "laterSameTitle";
    if (!tie && !inferred) continue;
    const facts = await readSessionFacts(entry.row, context);
    later.push({
      key: entry.row.key,
      handle: stallHandle(entry.row.key),
      title: entry.row.title ?? null,
      created: entry.record?.createdAt ?? null,
      createdUnderTheSupervisorsLabel: entry.record?.startedBySupervisor === true,
      tie,
      sameFolderAndMatchingTitle: inferred || (Boolean(mine.cwd) && mine.cwd === entry.cwd && titlesMatchForFailover(mine.row.title, entry.row.title)),
      agentLastReallySpoke: facts.available ? facts.clocks.agentLastReallySpoke : null
    });
  }
  return later;
}

async function relatedSessions(row, unit, context) {
  const index = await relationIndex(context);
  const mine = ownEntry(index, row, unit, context);
  const order = Object.keys(RELATIONS);
  const related = index.entries.filter((entry) => entry.row.key !== row.key)
    .map((entry) => ({ entry, relation: relationOf(mine, entry, index.byFolder, context) })).filter((found) => found.relation)
    .sort((a, b) => order.indexOf(a.relation) - order.indexOf(b.relation));
  const shown = [];
  for (const { entry, relation } of related.slice(0, RELATED_SHOWN)) {
    const facts = await readSessionFacts(entry.row, context);
    // A tie that runs from the other session to this one is said as one
    // that this session carries the other on.
    const tie = relation === "recordedSource" ? null : recordedTie(mine, entry, context);
    const back = relation === "recordedSource" ? continuationRecord(entry, mine, context) : null;
    // The work may have moved there rather than stopped.
    const mayCarryTheWork = Boolean(tie || back) || relation === "laterSameTitle" || relation === "earlierSameTitle";
    const ownerWords = facts.available ? facts.owner.words.at(-1) ?? null : null;
    const lastUnproven = facts.available ? facts.unproven.at(-1) ?? null : null;
    const stored = entry.row.pr?.ref ? storedPullRequest(entry.row.pr.ref, context) : null;
    shown.push({
      handle: stallHandle(entry.row.key),
      title: entry.row.title ?? null,
      kind: entry.row.kind ?? null,
      relation: RELATIONS[relation],
      ...(tie ? { tiedByARecord: recordedTieInWords(tie) } : {}),
      ...(back ? { tiedByARecord: recordedTieInWords(back, { fromTheLater: true }) } : {}),
      state: entry.row.state ?? null,
      ...(mayCarryTheWork && entry.record?.createdAt ? { created: entry.record.createdAt } : {}),
      pullRequest: stored ? { ref: stored.ref, state: stored.state, mergedAt: stored.mergedAt, closedAt: stored.closedAt } : null,
      // From its transcript, not from the snapshot's activity clock, which
      // the Supervisor's own messages move.
      agentLastReallySpoke: facts.available ? facts.clocks.agentLastReallySpoke : null,
      ownerWordsLastArrived: facts.available ? facts.clocks.ownerWordsLastArrived : null,
      // What the owner last said there and where its agent left off.
      ...(mayCarryTheWork && facts.available ? {
        lastOwnerWords: ownerWords ? shownMessage(ownerWords, 600) : null,
        ...(ownerWords ? {} : { lastUnprovenUserSideMessage: lastUnproven ? shownMessage(lastUnproven, 600) : null }),
        agentLastRealMessage: facts.agent.lastReal ? { at: facts.agent.lastReal.at, ...(reliable(facts.agent.lastReal) ? {} : { timeUnreliable: IMPORT_TIME_NOTE }), text: startOmitted(facts.agent.lastReal.text, 1_200) } : null,
        endsOnProviderError: Boolean(facts.agent.errorsAfter)
      } : {}),
      ...(facts.available ? {} : { transcript: facts.reason })
    });
  }
  return { sessions: shown, notShown: Math.max(0, related.length - shown.length) };
}

// ---------- the bundle ----------

// A short stable name for a session that is not its key, so a review can
// refer to a session without being handed an internal id.
export function stallHandle(key) {
  return `S-${createHash("sha256").update(`stalled-session:${key}`).digest("hex").slice(0, 8)}`;
}
// A session's handle where it stands in a text.
const HANDLE_IN_TEXT_RE = /(?<![A-Za-z0-9])S-[0-9a-f]{8}(?![A-Za-z0-9])/g;

// Redacted first: a cut through the middle of a key would leave a piece of
// it that no longer looks like one.
const cut = (text, max) => middleCut(redactSecrets(String(text ?? "")), max);
const hoursBetween = (at, now) => (Number.isFinite(Date.parse(at ?? "")) ? Math.round(((now - Date.parse(at)) / HOUR) * 10) / 10 : null);
const NOT_IN_THE_READ = "None in the part of the conversation that was read.";

// One message as a bundle shows it. `detail` false leaves the facts out,
// for the recent stretch, where the quoted messages above already carry
// them.
function shownMessage(message, max, { detail = true } = {}) {
  if (!message) return null;
  const marks = message.marks ?? {};
  const known = message.sender === SENDER.SUPERVISOR || message.sender === SENDER.INSERT;
  return {
    from: AUTHOR_NAMES[message.author] ?? message.author,
    at: message.at ?? null,
    ...(message.clock === "unreliable" ? { timeUnreliable: IMPORT_TIME_NOTE } : {}),
    ...(message.basis ? { basis: message.basis } : {}),
    ...(message.sender ? { sender: message.sender } : {}),
    // The sender says enough for the Supervisor's own messages and inserts.
    ...(message.why && (detail || !known) ? { why: message.why } : {}),
    ...(detail && message.facts && Object.keys(message.facts).length ? { facts: message.facts } : {}),
    ...(marks.prefix ? { prefix: marks.prefix } : {}),
    ...(marks.charter ? { sentWithProjectCharter: true } : {}),
    ...(marks.relay ? { relay: marks.relay } : {}),
    text: message.side === "agent" ? startOmitted(message.text, max) : middleCut(message.text, max)
  };
}

// Whether a reply kept beside a user-side message is this agent message:
// written at the same moment and closing on the same words. The two are cut
// to different lengths, and both keep their end.
const sameAgentMessage = (reply, message) => Boolean(reply && message) && reply.at === message.at && reply.text.slice(-200) === message.text.slice(-200);
const SHOWN_AS_THE_LAST_REPORT = "[the agent's last real message: shown under agentLastRealMessage]";
// How many of the other sessions a text went to are shown beside it.
const SAME_TEXT_SHOWN = 3;

// A user-side message a bundle quotes, with the agent's reply that followed
// it and the other sessions the same text went to. A reply that is the
// agent's last real message is pointed to, not repeated with its middle cut.
function quotedMessage(message, sizes, reader, unitKey, lastReal) {
  const reply = message.reply ?? null;
  const elsewhere = sameTextElsewhere(reader, unitKey, message);
  // A reply keeps its end, as the last report does: what the agent
  // concluded or asked for stands in its closing lines.
  const replyShown = (entry) => ({
    at: entry.at,
    ...(entry.timeUnreliable ? { timeUnreliable: IMPORT_TIME_NOTE } : {}),
    text: sameAgentMessage(entry, lastReal) ? SHOWN_AS_THE_LAST_REPORT : startOmitted(entry.text, sizes.reply)
  });
  return {
    ...shownMessage(message, sizes.wish),
    agentReplyAfterIt: reply?.first ? replyShown(reply.first) : null,
    ...(reply?.last ? { agentLastMessageBeforeTheNextUserSideMessage: replyShown(reply.last) } : {}),
    ...(reply && !reply.first ? { replyNote: reply.providerErrors ? `No agent message followed it, only ${reply.providerErrors} provider error line${reply.providerErrors === 1 ? "" : "s"}.` : "No agent message followed it in the part that was read." } : {}),
    ...(elsewhere.length ? {
      sameTextWentToOtherSessions: elsewhere.slice(0, SAME_TEXT_SHOWN).map((entry) => ({
        session: stallHandle(entry.unit),
        at: new Date(entry.at).toISOString(),
        same: entry.same,
        answeredThere: entry.answered
      })),
      ...(elsewhere.length > SAME_TEXT_SHOWN ? { otherSessionsItWentToNotShown: elsewhere.length - SAME_TEXT_SHOWN } : {})
    } : {})
  };
}

const newestLast = (list, timeOfEntry) => list.slice().sort((a, b) => String(timeOfEntry(a) ?? "").localeCompare(String(timeOfEntry(b) ?? "")));

// How much of the Supervisor's record a bundle shows, from roomy to tightest.
const RECORD_KEPT = Object.freeze([
  { types: 12, reasons: 5, judgments: 12, cards: 8, chars: 240 },
  { types: 6, reasons: 2, judgments: 6, cards: 4, chars: 240 },
  { types: 4, reasons: 1, judgments: 4, cards: 3, chars: 120 }
]);

// The Supervisor's record as the bundle shows it. A long record keeps its
// most recent entries and says how many earlier ones are not shown; a
// higher `tight` keeps fewer, for a bundle that is still too long.
function triedShown(tried, tight) {
  const keep = RECORD_KEPT[tight];
  const messages = newestLast(tried.messages, (entry) => entry.lastAt);
  const judgments = newestLast(tried.judgments, (entry) => entry.lastAt);
  return {
    actionLogStartsAt: tried.actionLogStartsAt,
    messages: messages.slice(-keep.types).map((entry) => ({
      ...entry,
      whyNotDelivered: entry.whyNotDelivered.slice(0, keep.reasons).map((why) => ({ ...why, reason: cut(why.reason, keep.chars) })),
      otherReasonsNotShown: Math.max(0, entry.whyNotDelivered.length - keep.reasons)
    })),
    earlierMessageTypesNotShown: Math.max(0, messages.length - keep.types),
    judgments: judgments.slice(-keep.judgments).map((entry) => ({ ...entry, lastReason: cut(entry.lastReason ?? "", keep.chars) || null })),
    earlierJudgmentsNotShown: Math.max(0, judgments.length - keep.judgments),
    ledger: tried.ledger,
    cards: tried.cards.slice(-keep.cards).map((card) => ({ ...card, title: cut(card.title ?? "", 160) || null, ended: cut(card.ended, 300) })),
    earlierCardsNotShown: Math.max(0, tried.cards.length - keep.cards),
    closedAsk: tried.closedAsk ? { ...tried.closedAsk, reason: cut(tried.closedAsk.reason ?? "", 300) || null } : null
  };
}

// Everything that says who a stretch message is from stays on it.
const stretchLabel = ({ at, text, ...label }) => label;

// What a bundle may spend on each part, from roomy to tight. The recent
// stretch shortens first. Before it is left out altogether, the parts that
// say least about the session give way (`side`): the Supervisor's own
// messages near the end, which repeat one another, and the related
// sessions past the first three. Then the replies and the quoted messages
// shorten, then the Supervisor's record (`tight`). The agent's last real
// message is shown whole in every step; only when nothing else is left to
// shorten does it lose its start, never its middle.
const BUNDLE_STEPS = Object.freeze([
  { stretch: 8_000, perMessage: 2_000, wish: 1_500, reply: 1_800, quoted: 3, side: 0, tight: 0 },
  { stretch: 5_000, perMessage: 1_500, wish: 1_200, reply: 1_400, quoted: 3, side: 0, tight: 0 },
  { stretch: 5_000, perMessage: 1_500, wish: 1_200, reply: 1_400, quoted: 3, side: 1, tight: 0 },
  { stretch: 2_500, perMessage: 1_000, wish: 1_000, reply: 1_000, quoted: 3, side: 1, tight: 0 },
  { stretch: 0, perMessage: 600, wish: 800, reply: 700, quoted: 3, side: 1, tight: 0 },
  { stretch: 0, perMessage: 300, wish: 500, reply: 400, quoted: 2, side: 1, tight: 1 },
  { stretch: 0, perMessage: 300, wish: 300, reply: 200, quoted: 1, side: 1, tight: 1 },
  { stretch: 0, perMessage: 300, wish: 300, reply: 200, quoted: 1, side: 1, tight: 2 }
]);

// The steps are coarse, so the one that fits can leave room unused. Room
// worth having goes back to the recent stretch, the part that gave way
// first: these shares of it are tried, largest first (a stretch of n
// characters of text takes more than n in the bundle, for its labels).
const STRETCH_REFILL_WORTH = 600;
const STRETCH_REFILL_SHARES = Object.freeze([0.85, 0.6, 0.35]);

// The last resort for a bundle that is still over its bound: its longest
// texts lose their middle, each with a mark, a little more each round. The
// agent's last report is left alone: it has already given up its start, and
// its middle is never cut.
function shortenLongestTexts(bundle, maxChars) {
  let current = bundle;
  for (let limit = 1_200; limit >= 150 && JSON.stringify(current).length > maxChars; limit = Math.floor(limit * 0.7)) {
    const shorten = (value, path) => {
      if (typeof value === "string") return path === "transcript.agentLastRealMessage.text" || value.length <= limit ? value : middleCut(value, limit);
      if (Array.isArray(value)) return value.map((entry) => shorten(entry, `${path}[]`));
      if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, shorten(entry, path ? `${path}.${key}` : key)]));
      return value;
    };
    current = shorten(current, "");
  }
  return current;
}

// One chat's evidence for a reviewing model. `context` holds what the
// Supervisor has on record: { snapshot, state, actionLog, now, reader }. A
// row that is one half of a chat gets the whole chat's bundle. Every string
// is secret-redacted and passed through the stricter gate, the session's
// own ids are replaced by its handle, and so are the ids of every other
// session the bundle names by a handle and of the sessions reviewed in the
// same turn (`context.sameTurnKeys`, their keys); no string is cut without
// a mark, and the whole is bounded. What a bundle says about other sessions (the same
// words arriving there, the same text forwarded there) covers the sessions
// this reader has read: all of them once a pass of the list has run.
export async function buildStallEvidence(row, context = {}) {
  const now = context.now ?? Date.now();
  const reader = contextReader(context);
  const maxChars = context.maxChars ?? STALL_BUNDLE_CHARS;
  const asked = await unitOf(row, context);
  // The chat is the unit: a row that is only a part of it is answered with
  // the chat it belongs to.
  const chatRow = asked.partOf ?? row;
  const facts = await readSessionFacts(chatRow, context);
  const unit = facts.unit ?? await unitOf(chatRow, context);
  const handle = stallHandle(chatRow.key);
  const tried = supervisorRecord(chatKeys(unit), context);
  const related = await relatedSessions(chatRow, unit, context);
  const reach = await reachOf(chatRow, facts, context, now);
  const pr = pullRequestFacts(chatRow, context);
  const clocks = facts.available
    ? Object.fromEntries(Object.entries(facts.clocks).map(([name, clock]) => [name, clock ? { ...clock, hoursAgo: hoursBetween(clock.at, now) } : { at: null, note: NOT_IN_THE_READ }]))
    : null;
  const sessions = unit.sessions ?? [];
  const rows = snapshotIndex(context);
  const named = namedPullRequests(pullRequestTexts(facts), chatRow, context);

  const assemble = (step, lastReportChars) => {
    const quotedOwner = facts.available ? facts.owner.words.slice(-step.quoted) : [];
    const quotedUnproven = facts.available ? facts.unproven.slice(-step.quoted) : [];
    const lastReal = facts.available ? facts.agent.lastReal : null;
    const quote = (message) => quotedMessage(message, step, reader, unit.key, lastReal);
    // The Supervisor's own messages near the end: fewer and shorter once
    // the bundle is short of room, for they repeat one another.
    const supervisorShown = (facts.available ? facts.supervisor.nearEnd.slice(step.side ? -3 : -6) : [])
      .map((message) => ({ message, shown: shownMessage(message, step.side ? 300 : 700, { detail: false }) }));
    // A message quoted above is not printed again in the recent stretch.
    // One of the Supervisor's is pointed to only where its copy above is
    // whole: a goal check or a hand-over note keeps its facts in its
    // middle, and a pointer to a cut copy would leave them nowhere.
    const shownAbove = new Map([
      ...supervisorShown.filter(({ message, shown }) => shown.text === message.text).map(({ message }) => [message.id, "under supervisorMessagesNearTheEnd"]),
      ...(facts.available && facts.first ? [[facts.first.id, "under firstMessage"]] : []),
      ...quotedUnproven.map((message) => [message.id, "under unprovenUserSideMessages"]),
      ...quotedOwner.map((message) => [message.id, "under ownersWords"]),
      ...(lastReal ? [[lastReal.id, "under agentLastRealMessage"]] : [])
    ]);
    const quotedReplies = [...quotedOwner, ...quotedUnproven].flatMap((message) => [message.reply?.first, message.reply?.last]).filter(Boolean);
    const stretchMessage = (message) => {
      const above = shownAbove.get(message.id)
        ?? (message.side === "agent" && quotedReplies.some((reply) => sameAgentMessage(reply, message)) ? "as the agent's reply to a quoted message" : null);
      const shown = shownMessage(message, step.perMessage, { detail: false });
      return above ? { from: shown.from, at: shown.at, text: `[shown above ${above}]` } : shown;
    };
    const stretch = !facts.available ? { messages: [], omittedOlder: 0 }
      : step.stretch ? recentTranscript(facts.spine.map(stretchMessage), step.stretch, stretchLabel)
        : { messages: [], omittedOlder: facts.spine.length };
    const shownInStretch = facts.available ? facts.spine.length - stretch.omittedOlder : 0;
    const wholeRead = facts.available && facts.sources.every((source) => source.scan.readWholeTranscript);
    return {
      handle,
      asOf: new Date(now).toISOString(),
      whoWroteAMessage: AUTHOR_NOTES,
      session: {
        title: chatRow.title ? cut(chatRow.title, 300) : null,
        kind: chatRow.kind ?? null,
        repo: chatRow.repo ?? null,
        branch: chatRow.branch ?? null,
        // What the Supervisor's fixed rules call it today. The review is
        // there to check this, not to take it as given.
        supervisorState: chatRow.state ?? null,
        supervisorReason: chatRow.reason ? cut(chatRow.reason, 400) : null,
        supervisorDecision: chatRow.decision ? { action: chatRow.decision.action ?? null, reason: chatRow.decision.reason ? cut(chatRow.decision.reason, 400) : null } : null,
        subagent: facts.subagent === true,
        ...(facts.available ? {
          chatCreated: facts.session.chatCreatedAt ?? "not on record",
          openedBy: facts.session.startedBySupervisor ? "the Supervisor" : facts.session.scheduleId ? "a schedule" : facts.session.openedBy?.by ?? (facts.session.managedByPaseo ? "Paseo; its record does not say on whose instruction" : "not on record")
        } : {}),
        // One chat is one unit: these are parts of it, not other sessions.
        ...(sessions.length > 1 ? {
          madeOf: `${sessions.length} provider sessions, read together as one conversation: ${sessions.map((session) => `${session.provider} (${session.role === "current" ? "the one the chat is on now" : "a previous session of the same chat"}${session.file ? "" : ", transcript not on this machine"})`).join("; ")}.`,
          alsoListedByTheSupervisorAs: sessions.map((session) => rows.byKey.get(`${session.provider}:${session.sessionId}`)).filter((part) => part && part.key !== chatRow.key)
            .map((part) => ({ title: part.title ?? null, state: part.state ?? null, note: "This row is one provider session of this same chat, not a session of its own." }))
        } : {})
      },
      transcript: facts.available ? {
        readFrom: facts.sources.map(({ kind, role, provider, scan }) => ({ kind, role, ...(provider ? { provider } : {}), ...scan })),
        messagesRead: facts.counts.messagesRead,
        ...(facts.search.complete ? {} : { searchStoppedEarly: `The read stopped at ${facts.search.stoppedBy} in ${facts.search.in}. Older messages were not read: a message that is not shown here may still exist.` }),
        firstMessage: facts.first ? quote(facts.first) : null,
        ...(facts.first ? {} : { firstMessageNote: facts.firstKnown ? "The conversation holds no user-side message that could carry a request." : "The first message was not found in the part of the conversation that was read." }),
        // The owner's wish for this session, as far as a record proves it.
        ownersWords: quotedOwner.map(quote),
        ownersWordsInTheRead: facts.owner.words.length,
        ...(facts.owner.words.length ? {} : { ownersWordsNote: facts.search.complete ? "No message in this conversation is proven to be the owner's or was routed in as the owner's words." : "None was found within the read budget. That is unknown, not absent." }),
        // Messages nothing proves to be the owner's, with an unknown sender.
        unprovenUserSideMessages: quotedUnproven.map(quote),
        unprovenUserSideMessagesInTheRead: facts.unproven.length,
        agentLastRealMessage: facts.agent.lastReal ? { ...shownMessage(facts.agent.lastReal, lastReportChars), shownWhole: facts.agent.lastReal.text.length <= lastReportChars && !facts.agent.lastReal.text.startsWith("[… the first") } : null,
        providerErrorsAfterIt: facts.agent.errorsAfter ? {
          count: facts.agent.errorsAfter.count,
          firstAt: facts.agent.errorsAfter.firstAt,
          lastAt: facts.agent.errorsAfter.last.at,
          lastLine: cut(facts.agent.errorsAfter.last.text, 600)
        } : null,
        lastTurnStopped: facts.lastStop,
        supervisorMessagesNearTheEnd: supervisorShown.map(({ shown }) => shown),
        supervisorMessagesInTheRead: facts.supervisor.countInRead,
        clocks,
        recent: {
          messages: stretch.messages,
          // Counted against every message read, not only the recent ones
          // kept: the read itself may have stopped before the start.
          olderMessagesNotShown: Math.max(0, facts.counts.messagesInChat - shownInStretch),
          ...(wholeRead ? {} : { olderMessagesNotShownIsAtLeast: true }),
          reachesTheStartOfTheConversation: wholeRead && facts.counts.messagesInChat <= shownInStretch
        }
      } : { unavailable: facts.reason },
      pullRequest: pr,
      pullRequestsNamedInTheConversation: named,
      supervisorAlreadyTried: triedShown(tried, step.tight),
      reach,
      relatedSessions: step.side ? { sessions: related.sessions.slice(0, 3), notShown: related.notShown + Math.max(0, related.sessions.length - 3) } : related
    };
  };

  // The chat's own ids and keys, which a quoted line can carry (a tool's
  // output path, a harness note).
  const ownIds = [chatRow.key, row.key, nativeIdOf(chatRow), nativeIdOf(row), unit.agentId, ...(unit.sessions ?? []).map((session) => session.sessionId)];
  // A quoted line can carry another session's id too, and then says which
  // session that session's handle stands for. Every other session the turn
  // knows by a handle (the ones reviewed in the same turn, and the ones
  // this bundle itself names as related or as having had the same text)
  // has its ids and keys replaced by its handle as well.
  const chats = (await relationIndex(context)).byHandle;
  const sameTurn = (context.sameTurnKeys ?? []).map(stallHandle);
  const finish = (bundle) => {
    const gated = gateSecretsDeep(redactDeep(bundle));
    const own = replaceOwnIds(gated.value, ownIds, handle);
    const named = new Set([...sameTurn, ...(JSON.stringify(own.value).match(HANDLE_IN_TEXT_RE) ?? [])]);
    let value = own.value;
    let ofOthers = 0;
    for (const other of named) {
      const chat = other === handle ? null : chats.get(other);
      if (!chat) continue;
      const done = replaceOwnIds(value, chat.ids, other);
      value = done.value;
      ofOthers += done.replaced;
    }
    // The gate's marks are counted on the finished bundle, so the count
    // covers what was replaced when each text was first kept.
    return { ...value, safety: { secretsReplacedByTheGate: countGateMarks(value), ownIdsReplacedByTheHandle: own.replaced, idsOfOtherSessionsReplacedByTheirHandles: ofOthers } };
  };
  const wholeReport = facts.available ? facts.agent.lastReal?.text.length ?? 0 : 0;
  let bundle = null;
  for (const step of BUNDLE_STEPS) {
    bundle = finish(assemble(step, wholeReport));
    const spare = maxChars - JSON.stringify(bundle).length;
    if (spare < 0) continue;
    // The roomiest step needs no more, and neither does a stretch that
    // already shows every message there is (or a session with none read).
    const leftOut = bundle.transcript?.recent?.olderMessagesNotShown ?? 0;
    if (step === BUNDLE_STEPS[0] || !leftOut || spare < STRETCH_REFILL_WORTH) return bundle;
    for (const share of STRETCH_REFILL_SHARES) {
      const fuller = finish(assemble({ ...step, stretch: step.stretch + Math.floor(spare * share) }, wholeReport));
      if (JSON.stringify(fuller).length <= maxChars) return fuller;
    }
    return bundle;
  }
  // Everything else is as short as it gets: the last report gives up its
  // start, by as much as the bundle is over.
  const over = JSON.stringify(bundle).length - maxChars;
  return shortenLongestTexts(finish(assemble(BUNDLE_STEPS.at(-1), Math.max(400, wholeReport - over - 200))), maxChars);
}

// ---------- the sessions the owner can see not moving ----------

function openCardsOf(keys, questions) {
  return (Array.isArray(questions) ? questions : []).filter((question) => question?.status === "open"
    && keys.some((key) => question.threadKey === key || (Array.isArray(question.threadKeys) && question.threadKeys.includes(key))));
}

// A thread the Supervisor opened on its own to carry on a session it could
// not resume. One the owner asked for ("[OpenAGI owner-requested Codex
// recovery]") is the owner's work and stays in.
const RECOVERY_TITLE_RE = /^\[OpenAGI Auto-Recovery\b/i;
// How often a pass clears the store on disk of its oldest readings.
const STORE_SWEEP_EVERY_MS = 10 * 60_000;

// A first look at a chat: when its agent last really spoke, read only as
// far back as that message and only from records written since `since`.
// It is all it takes to tell that an agent spoke lately, and it spares a
// full read of a transcript that is still being written, pass after pass.
// Kept until the chat's records change: until then the agent has said
// nothing more, whatever the hour. A chat with nothing written since gets
// no time here and is read in full by the caller.
async function glanceAt(unit, reader, limit, since) {
  const stamp = await stampOf(reader, unit);
  const known = reader.glances.get(unit.key);
  if (known?.stamp === stamp) return known;
  const gathered = await gatherChat(unit, reader, { depth: "shallow", limit, since });
  if (gathered.notReadYet) return gathered;
  // The words of a chat that is not read further still count when another
  // chat is asked whether the same words arrived elsewhere.
  if (gathered.available) recordWords(reader, unit.key, gathered);
  const glance = { stamp, subagent: gathered.subagent === true, agentLastSpokeMs: gathered.available ? timeOf(gathered.agentLastReal) : NaN };
  reader.glances.set(unit.key, glance);
  return glance;
}

// The sessions the owner can see not moving, chosen by the owner's wish and
// not by the path it arrived on or by the Supervisor's own decision about
// them.
//
// The main list (`stalls`): the owner's wish is on record for the chat
// within the last 14 days, typed there and proven or routed in by OpenAGI as
// the owner's words; the agent has said nothing real for 24 hours or more;
// and the chat is neither running nor recorded as done and quiet.
//
// The second group (`notProven`): the same, except that the only recent
// user-side messages that could carry a wish are not proven to be the
// owner's. Each entry says why, for the reviewing model to judge after the
// main list.
//
// Left out and counted by reason: sub-agents, recovery threads the
// Supervisor started, chats with no readable transcript, and chats whose
// only recent user-side messages are the Supervisor's own or an app's. A
// row that is one provider session of a chat with a row of its own is not a
// session of its own and is given under `partOfAnotherChat` with the chat
// it belongs to.
//
// The pass gives the event loop a turn as it goes and stops reading when
// its time budget is spent; the rows it did not get to are counted under
// `notReadYet` and are read first by the next pass.
export async function listOwnerVisibleStalls(snapshot, context = {}) {
  const now = context.now ?? Date.now();
  const reader = contextReader(context);
  context.snapshot ??= snapshot;
  const startedAt = reader.clock();
  const before = { ...reader.stats };
  const yieldedBefore = reader.yieldedMs;
  const wishWithinMs = context.ownerWishWithinMs ?? STALL_OWNER_WISH_WITHIN_MS;
  const silentMs = context.agentSilentMs ?? STALL_AGENT_SILENT_MS;
  const budgetMs = context.passBudgetMs ?? STALL_PASS_BUDGET_MS;
  // Time the pass spent working: turns given to the event loop are not
  // charged to it.
  const workedMs = () => reader.clock() - startedAt - (reader.yieldedMs - yieldedBefore);
  const limit = { spent: () => workedMs() >= budgetMs };
  reader.longestWorkMs = 0;
  reader.lastTurnAt = reader.clock();
  // Each pass asks Paseo afresh which timelines grew.
  if (reader.paseo) reader.paseo.nextSeqAt = 0;
  reader.paseoUnreadable = false;
  const days = Math.round(wishWithinMs / DAY);
  const hours = Math.round(silentMs / HOUR);
  const leftOut = {};
  const skip = (reason) => { leftOut[reason] = (leftOut[reason] ?? 0) + 1; };
  const partOfAnotherChat = [];
  const rows = (Array.isArray(snapshot?.threads) ? snapshot.threads : []).filter((row) => row?.key);
  // The rows the last pass did not get to are read first.
  const startAt = Math.max(0, rows.findIndex((row) => row.key === reader.firstNotRead));
  let notReadYet = 0;
  let firstNotRead = null;

  // First every chat is read, then each is judged: whether the same words
  // reached several sessions at once can only be told once all are read.
  const read = [];
  for (const row of [...rows.slice(startAt), ...rows.slice(0, startAt)]) {
    await reader.pause();
    const unit = await unitOf(row, context);
    // One provider session of a chat is not a session of its own, whatever
    // state its row is in: the chat is judged once, by the row that stands
    // for it.
    if (unit.partOf) {
      partOfAnotherChat.push({
        handle: stallHandle(row.key),
        title: row.title ?? null,
        kind: row.kind ?? null,
        state: row.state ?? null,
        relation: unit.role === "previous" ? "a previous session of the same chat" : "the provider session the chat is on now",
        pointsTo: stallHandle(unit.partOf.key),
        pointsToTitle: unit.partOf.title ?? null,
        pointsToKind: unit.partOf.kind ?? null
      });
      continue;
    }
    if (row.state === "running" || row.agentStatus === "running") { skip("running"); continue; }
    if (row.state === "done" && (row.watch?.group ?? "quiet") === "quiet") { skip("recorded as done and quiet"); continue; }
    if (RECOVERY_TITLE_RE.test(String(row.title ?? "").trim())) { skip("a recovery thread the Supervisor started"); continue; }
    if (row.meta?.isSubagent === true || unit.record?.subagent) { skip("a sub-agent"); continue; }
    // A chat already read in full needs no first look.
    const known = reader.units.get(unit.key)?.stamp === await stampOf(reader, unit);
    const glance = known ? null : await glanceAt(unit, reader, limit, now - silentMs);
    // An agent time that is an import time is the real time or later, so a
    // silence measured from it is never overstated.
    const spokeLately = glance && !glance.notReadYet && now - glance.agentLastSpokeMs < silentMs;
    const gathered = glance?.notReadYet || glance?.subagent || spokeLately ? null : await gatheredChat(unit, reader, limit);
    if (glance?.notReadYet || gathered?.notReadYet) {
      notReadYet += 1;
      firstNotRead ??= row.key;
    } else if (glance?.subagent) skip("a sub-agent");
    else if (spokeLately) skip(`the agent spoke within the last ${hours} hours`);
    else read.push({ row, unit });
  }

  const stalls = [];
  const notProven = [];
  for (const { row, unit } of read) {
    await reader.pause();
    const facts = judgedChat(await gatheredChat(unit, reader, limit), unit, context);
    if (facts.notReadYet) {
      notReadYet += 1;
      firstNotRead ??= row.key;
      continue;
    }
    if (!facts.available) { skip("no transcript could be read"); continue; }
    if (facts.subagent) { skip("a sub-agent"); continue; }
    if (facts.first?.marks?.recovery || facts.userSide[0]?.marks?.recovery) { skip("a recovery thread the Supervisor started"); continue; }
    if (!facts.agent.lastReal && !String(row.lastAgentText ?? "").trim()) { skip("no agent text"); continue; }
    const agent = facts.clocks.agentLastReallySpoke;
    if (agent && now - Date.parse(agent.at ?? "") < silentMs) { skip(`the agent spoke within the last ${hours} hours`); continue; }

    const recent = (message) => reliable(message) && now - timeOf(message) <= wishWithinMs;
    const wish = facts.owner.words.filter(recent).at(-1) ?? null;
    const candidate = wish ?? facts.unproven.filter(recent).at(-1) ?? null;
    if (!candidate) {
      if (!facts.search.complete) skip("the owner's messages were not found within the read budget: unknown, not absent");
      else if ([...facts.owner.words, ...facts.unproven].some((message) => !reliable(message))) skip("the last message that could carry the owner's wish cannot be dated (its time is an import time)");
      else if (facts.owner.words.length || facts.unproven.length) skip(`the last message that could carry the owner's wish is more than ${days} days old`);
      else skip("no message that could carry the owner's wish: only the Supervisor's own messages, other agents' messages and app inserts");
      continue;
    }
    const keys = chatKeys(unit);
    const openCards = openCardsOf(keys, context.state?.questions);
    (wish ? stalls : notProven).push({
      handle: stallHandle(row.key),
      key: row.key,
      title: row.title ?? null,
      state: row.state ?? null,
      kind: row.kind ?? null,
      providerSessionsInTheChat: Math.max(1, (unit.sessions ?? []).length),
      hoursSinceTheWish: hoursBetween(candidate.at, now),
      // Who the wish is from as far as a record proves, and on what basis;
      // for the second group, why it is not proven.
      wish: { from: AUTHOR_NAMES[candidate.author], ...(candidate.basis ? { basis: candidate.basis } : { sender: candidate.sender, why: candidate.why }), facts: candidate.facts },
      hoursSinceAgentReallySpoke: agent ? hoursBetween(agent.at, now) : null,
      agentClockReliable: agent ? agent.reliable : null,
      endsOnProviderError: Boolean(facts.agent.errorsAfter),
      watchOnly: /^watch-only chat/i.test(String(row.decision?.reason ?? "")),
      openCards: openCards.map((card) => card.kind ?? "unnamed"),
      onlyNoticeCardsOpen: openCards.length > 0 && openCards.every((card) => NOTICE_CARD_KINDS.has(card.kind)),
      pullRequest: row.pr ? { ref: row.pr.ref ?? null, state: row.pr.state ?? null } : null,
      transcriptBytes: Math.max(0, ...facts.sources.map((source) => source.scan?.transcriptBytes ?? 0))
    });
  }
  reader.firstNotRead = firstNotRead;
  if (reader.store && Date.now() - reader.lastSweepAt > STORE_SWEEP_EVERY_MS) {
    reader.store.sweep();
    reader.lastSweepAt = Date.now();
  }
  // The newest wish first; the order does not depend on where a pass began.
  const byWish = (a, b) => (a.hoursSinceTheWish ?? 0) - (b.hoursSinceTheWish ?? 0) || a.handle.localeCompare(b.handle);
  stalls.sort(byWish);
  notProven.sort(byWish);
  return {
    stalls,
    notProven,
    partOfAnotherChat,
    leftOut,
    // False when the pass stopped at its time budget: the rows not read yet
    // are in neither list and are read first by the next pass.
    complete: notReadYet === 0,
    notReadYet,
    // Paseo's database is on this computer and could not be opened or read
    // in this pass: every Paseo chat then looks as if it had no transcript,
    // which says nothing about the chats.
    ...(reader.paseoUnreadable ? { paseoDatabaseUnreadable: true } : {}),
    cost: {
      rows: rows.length,
      ms: reader.clock() - startedAt,
      workedMs: workedMs(),
      longestWorkWithoutATurnMs: Math.max(reader.longestWorkMs, reader.clock() - reader.lastTurnAt),
      transcriptFilesRead: reader.stats.filesRead - before.filesRead,
      paseoTimelinesRead: reader.stats.timelinesRead - before.timelinesRead,
      readingsFromMemory: reader.stats.cacheHits - before.cacheHits,
      readingsFromDisk: reader.stats.storeHits - before.storeHits,
      bytesRead: reader.stats.bytesRead - before.bytesRead
    }
  };
}
