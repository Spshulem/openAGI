// Shared by the inventory and its independent, read-only watchdog. A fixed
// check remains visible after evaluation, but is due only once.
export function workCheckDue(item, now) {
  if (!item || !["active", "blocked"].includes(item.state) || item.archivedAt || item.outcomeVerified) return false;
  const due = typeof item.nextCheckAt === "string" ? Date.parse(item.nextCheckAt) : NaN;
  return due <= now && !(Date.parse(item.lastEvaluatedAt) >= due);
}

// Snapshots retain the last known rows for hosts which didn't answer.
// A carried row isn't evidence that the owning session was seen this pass.
export function observedWorkSession(snapshot, key) {
  return typeof key === "string" && Boolean(key)
    && !snapshot?.sourceErrors?.[key.split(":")[0]]
    && !(Array.isArray(snapshot?.unknownPrefixes) && snapshot.unknownPrefixes.some(prefix => key.startsWith(prefix)));
}
