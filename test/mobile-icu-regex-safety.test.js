import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const SCAN_DIRS = ["src", "bin"];

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else if (entry.name.endsWith(".js") || entry.name.endsWith(".mjs")) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Finds regex literals containing \p{...} or \P{...} while skipping comments
 * and string/template literals (such as `new RegExp("\\p{M}", "gu")`).
 */
function findUnicodePropertyRegexLiterals(source) {
  const hits = [];
  let line = 1;
  let i = 0;
  const n = source.length;
  let prevNonSpace = "";

  const isRegexAllowedAfter = (ch, ident) => {
    if (!ch) return true;
    if ("([{:;,=!?&|+-*%^~<>".includes(ch)) return true;
    return ["return", "throw", "case", "in", "of", "typeof", "void", "delete", "new", "yield", "await"].includes(ident);
  };

  let lastIdent = "";
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === "\n") {
      line += 1;
      i += 1;
      continue;
    }

    // Line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") i += 1;
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") line += 1;
        i += 1;
      }
      i += 2;
      continue;
    }

    // String or template literal
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < n) {
        if (source[i] === "\\") {
          if (source[i + 1] === "\n") line += 1;
          i += 2;
          continue;
        }
        if (source[i] === "\n") line += 1;
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      prevNonSpace = quote;
      lastIdent = "";
      continue;
    }

    // Regex literal check
    if (ch === "/" && isRegexAllowedAfter(prevNonSpace, lastIdent)) {
      const startLine = line;
      let j = i + 1;
      let inClass = false;
      let body = "";
      let closed = false;
      while (j < n && source[j] !== "\n") {
        const c = source[j];
        if (c === "\\") {
          body += source.slice(j, j + 2);
          j += 2;
          continue;
        }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) {
          closed = true;
          j += 1;
          break;
        }
        body += c;
        j += 1;
      }
      if (closed) {
        if (/\\[pP]\{/.test(body)) {
          hits.push({ line: startLine, literal: `/${body}/` });
        }
        while (j < n && /[a-z]/i.test(source[j])) j += 1;
        i = j;
        prevNonSpace = "/";
        lastIdent = "";
        continue;
      }
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < n && /[A-Za-z0-9_$]/.test(source[end])) end += 1;
      lastIdent = source.slice(i, end);
      prevNonSpace = source[end - 1];
      i = end;
      continue;
    }

    if (!/\s/.test(ch)) {
      prevNonSpace = ch;
      lastIdent = "";
    }
    i += 1;
  }
  return hits;
}

test("embedded daemon JS under src/ and bin/ contains no literal \\p{...} regexes (NodeMobile has no ICU)", () => {
  const offenders = [];
  for (const dir of SCAN_DIRS) {
    const abs = path.join(ROOT, dir);
    if (!fs.existsSync(abs)) continue;
    for (const file of walk(abs)) {
      const rel = path.relative(ROOT, file);
      const source = fs.readFileSync(file, "utf8");
      for (const hit of findUnicodePropertyRegexLiterals(source)) {
        offenders.push(`${rel}:${hit.line} ${hit.literal}`);
      }
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `Found literal Unicode property regex(es) that crash NodeMobile (no ICU) at parse time:\n${offenders.join("\n")}`,
  );
});
