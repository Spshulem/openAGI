// Parsed transcript tails, kept while their file is unchanged. A scan reads
// the tail of every Codex rollout and Claude transcript (up to 1-2 MB each,
// about two thousand files) and parses it again, though most did not change
// since the last scan. A file counts as unchanged while its size, mtime,
// ctime and inode stay the same; the tail is then the same bytes and parses
// to the same summary.
import fs from "node:fs";
import { readTail } from "../contracts.js";

export function createTailCache({ max = 4000 } = {}) {
  const entries = new Map();
  return {
    // parse(text) must depend on the text alone. Its result is shared with
    // later reads of the same unchanged file: callers only read it (copy it
    // before changing anything). keep(summary) false leaves a result
    // uncached (one that depends on more than the text). stat: the file's
    // fs.Stats when the caller has them; a file that cannot be stat'ed is
    // read as before, uncached.
    read(filePath, tailBytes, parse, { stat = null, keep = null } = {}) {
      let st = stat;
      if (!st) {
        try { st = fs.statSync(filePath); } catch { st = null; }
      }
      const key = `${tailBytes}\u0000${filePath}`;
      const cached = st ? entries.get(key) : undefined;
      if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs && cached.ctimeMs === st.ctimeMs && cached.ino === st.ino) {
        // Most recently used last, so the bound drops files no scan reads.
        entries.delete(key);
        entries.set(key, cached);
        return cached.summary;
      }
      const summary = parse(readTail(filePath, tailBytes));
      entries.delete(key);
      if (st && (typeof keep !== "function" || keep(summary))) {
        entries.set(key, { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino, summary });
        while (entries.size > max) entries.delete(entries.keys().next().value);
      }
      return summary;
    },
    clear() { entries.clear(); },
    get size() { return entries.size; }
  };
}
