// A bounded memo for pure functions of one string.
//
// The owner-request intake rebuilds the whole requests ledger from the same
// transcripts, goals and titles on every scan, so most inputs repeat from one
// build to the next and the work done for them can be reused. The oldest
// entries are dropped once the entry count or the total key length passes its
// cap, so a long-running process cannot grow a memo without limit.

export class BoundedMemo {
  constructor({ maxEntries, maxChars }) {
    this.maxEntries = maxEntries;
    this.maxChars = maxChars;
    this.map = new Map();
    this.chars = 0;
  }

  get(key) {
    return this.map.get(key);
  }

  // Values must never be undefined: get() uses undefined to mean "not cached".
  set(key, value) {
    // One huge key would push everything else out; computing it again is cheaper.
    if (key.length > this.maxChars / 8) return value;
    const known = this.map.has(key);
    this.map.set(key, value);
    if (!known) this.chars += key.length;
    while (this.map.size > this.maxEntries || this.chars > this.maxChars) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
      this.chars -= oldest.length;
    }
    return value;
  }
}

// compute(key) must be a pure function of the key string.
export function memoized(memo, key, compute) {
  const hit = memo.get(key);
  return hit !== undefined ? hit : memo.set(key, compute(key));
}
