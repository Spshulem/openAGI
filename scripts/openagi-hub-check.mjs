// Read-only, self-contained. Run on the computer displaying the failing
// Supervisor. No remote credentials, message bodies or log text are printed.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { isIP } from "node:net";
import { parseEnv } from "node:util";
import { execFileSync } from "node:child_process";

const dir = process.env.OPENAGI_DATA_DIR || path.join(os.homedir(), ".openagi");
const read = name => {
  try { return fs.readFileSync(path.join(dir, name), "utf8"); } catch { return ""; }
};
const settings = parseEnv(read(".env"));
const paired = JSON.parse(read("node.json") || "{}");
const host = process.platform === "darwin" ? "127.0.0.1" : process.env.HOST || settings.HOST || "127.0.0.1";
const port = process.platform === "darwin" ? "43210" : process.env.PORT || settings.PORT || "43210";
const bind = ["localhost", "0.0.0.0", "::"].includes(host) ? "127.0.0.1" : host;
if (!isIP(bind) || !Object.values(os.networkInterfaces()).flat().some(v => v.address === bind)
    || !/^\d{1,5}$/.test(port) || Number(port) > 65535 || Number(port) < 1) {
  throw Error("No verified local OpenAGI listener address.");
}
const origin = "http://" + (isIP(bind) === 6 ? "[" + bind + "]" : bind) + ":" + port;
const tag = value => typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,64}$/.test(value) ? value : null;
const hostname = value => {
  try { return new URL(value).hostname; } catch { return null; }
};
const report = { at: new Date().toISOString(), local: origin, main: hostname(paired.remote),
  enrolled: paired.nodeEnrollmentConfirmed === true, hasWorkspaceGrant: !!paired.ownerProxyToken,
  configuredEndpoints: [settings.ANTHROPIC_BASE_URL, settings.OPENAI_BASE_URL].map(hostname).filter(Boolean) };
if (process.platform === "darwin") {
  try {
    report.installedVersion = tag(execFileSync("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw",
      "/Applications/OpenAGI.app/Contents/Info.plist"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
  } catch { report.installedVersion = null; }
}
const routes = {
  providers: ["/setup/status", j => Object.fromEntries(["codexCli", "claudeCli"].map(k => [k,
    { installed: j[k]?.installed, signedIn: j[k]?.signedIn, model: tag(j[k]?.model) }]))],
  health: ["/health", j => ({ ok: j.ok, provider: tag(j.status?.agentHost?.provider) })],
  devices: ["/nodes", j => (j.nodes || []).map(n => ({ version: tag(n.version), self: n.nodeId === j.self?.nodeId }))],
  supervisor: ["/fleet/api/state", j => ({ mode: tag(j.mode), enabled: j.enabled, lastTickAt: j.lastTickAt,
    running: j.snapshot?.counts?.byState?.running || 0, stopped: j.snapshot?.counts?.byState?.stopped || 0,
    unavailable: j.snapshot?.counts?.byState?.["infra-blocked"] || 0 })],
  sessions: ["/fleet/api/sessions/lifecycle?limit=1", j => j.totalMatching],
  work: ["/fleet/api/active-work?limit=1", j => ({ tracked: j.counts?.totalTracked, blocked: j.counts?.blocked })],
  requests: ["/fleet/api/requests?windowDays=9", j => ({ total: j.counts?.total, open: j.counts?.open, blocked: j.counts?.blocked,
    retrying: j.counts?.retrying, waitingOnYou: j.counts?.waitingOnYou })],
  pool: ["/fleet/api/load-balancer", j => ({ address: hostname(j.proxyBaseUrl), issue: tag(j.catalogIssue),
    providers: (j.providers || []).map(p => ({ provider: tag(p.id), accounts: p.activeAccounts, models: p.availableModels })) })],
  history: ["/conversations/supervisor/messages?limit=100", j => {
    const messages = j.messages || [];
    const failures = messages.filter(m => m.role === "assistant" && m.status === "failed");
    const bob = messages.findLast(m => m.role === "user" && /\bbob\b/i.test(m.text));
    const reply = bob && messages.findLast(m => m.role === "assistant" && (m.replyToMessageId === bob.id || (bob.requestId && m.requestId === bob.requestId)));
    return { inFlight: j.inFlight?.length, recentFailures: failures.slice(-5).map(m => [m.at, tag(m.errorCode)]),
      bob: bob ? { at: bob.at, linkedReply: !!reply, failed: reply?.status === "failed", code: tag(reply?.errorCode),
        dispatches: reply?.dispatchedAgents?.length ?? null } : null };
  }]
};
const results = await Promise.allSettled(Object.entries(routes).map(async ([name, [route, project]]) => {
  const response = await fetch(origin + route, { redirect: "error", signal: AbortSignal.timeout(15000),
    headers: settings.OPENAGI_AUTH_TOKEN ? { authorization: "Bearer " + settings.OPENAGI_AUTH_TOKEN } : {} });
  const json = await response.json();
  return [name, response.ok ? project(json) : { http: response.status, code: tag(json.error) }];
}));
for (const [i, result] of results.entries()) {
  if (result.status === "fulfilled") report[result.value[0]] = result.value[1];
  else report[Object.keys(routes)[i]] = { unavailable: tag(result.reason?.cause?.code || result.reason?.name) };
}
report.localFailures = [];
try {
  const f = fs.openSync(path.join(dir, "daemon.log"), "r");
  try {
    const length = fs.fstatSync(f).size;
    const buf = Buffer.alloc(Math.min(length, 1024 * 1024));
    fs.readSync(f, buf, 0, buf.length, length - buf.length);
    for (const line of buf.toString().split("\n")) {
      if (!line.includes("agent-turn-failed")) continue;
      try {
        const rec = JSON.parse(line.slice(line.indexOf("{")));
        if (rec.event !== "agent-turn-failed") continue;
        const signature = String(rec.diagnostic).match(/claude-login-required|codex-login-required|usage_limit_reached|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EACCES|ENOENT|HTTP [45]\d\d|unknown provider for model|no structured response|timed out|subscription limit|server_is_overloaded/i);
        report.localFailures.push([rec.at, tag(rec.provider), tag(rec.code), signature?.[0] || null]);
      } catch { /* partial log line */ }
    }
  } finally { fs.closeSync(f); }
} catch { /* No local log on an external daemon. */ }
report.localFailures = report.localFailures.slice(-5);
console.log(JSON.stringify(report, null, 2));
