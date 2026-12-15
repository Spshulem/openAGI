// Used by history readers and embedded verbatim in the web chat. Only match
// machine envelopes at the start of a turn, never a quote in an owner request.
// A firing proves a start, not that the job is still running or succeeded.
export function scheduledRunLabel(raw) {
  if (typeof raw !== "string") return null;
  const body = raw.trimStart().slice(0, 1024).replace(/^<paseo-system\b[^>]*>\s*/i, "");
  const match = /^Schedule "([^"\r\n]{1,256})" fired \(id=[\w-]+, run=[\w-]+\)\.(?=\s|$)/.exec(body)
    ?? /^\[Scheduled run "([^"\r\n]{1,256})", [^\r\n]*\. Now: [^\r\n]*Do the task now and reply with the result\.\]/.exec(body);
  if (!match) return null;
  const name = match[1].replace(/\s+/g, " ").trim();
  return "Scheduled run · " + (name.length > 80 ? name.slice(0, 79) + "…" : name);
}
