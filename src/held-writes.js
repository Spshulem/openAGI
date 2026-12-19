// Stores whose writes are held while a Supervisor scan runs
// (FleetStore.holdWrites, OutreachStore.holdWrites). A held change is in
// memory only until the store's queued write runs (a process.nextTick), the
// hold is released, or a send flushes it. A process that exits before then
// through process.exit (the road of the fatal uncaught-exception handler and
// of a stop signal) writes it here first, as the per-change writes the hold
// replaced had already done (the outreach events held with it go out after
// that write, as always). A SIGKILL or an out-of-memory kill skips this, as
// it skips everything; no outreach event of a change it loses has gone
// out. A store whose directory is gone by then (a test's temporary one) is
// not written: the exit never recreates it.

const held = new Set();
let exitHookInstalled = false;

export function trackHeldWrites(store) {
  held.add(store);
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", () => {
    for (const store of [...held]) {
      try { store.flushHeldWrites({ exiting: true }); } catch { /* exiting: nowhere left to report it */ }
    }
  });
}

export function untrackHeldWrites(store) {
  held.delete(store);
}
