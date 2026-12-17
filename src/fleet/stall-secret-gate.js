// The secret gate of the stalled-session evidence.
//
// The product's shared redaction (redactSecrets in contracts.js) knows the
// shapes of the keys it was written for. A transcript on the machine this
// was built on holds a key pasted after the words "use this key:", with a
// vendor prefix the shared redaction does not know, and a bundle built from
// that session carried it whole. Evidence bundles go to a model, so they get
// a second, stricter pass that goes by shape and by the words around a
// string instead of by a list of vendors. It runs on every text the evidence
// reader keeps and again on every finished bundle; what it replaces is
// counted, so a bundle says how much was taken out of it.
//
// It is stricter than the shared redaction on purpose and will sometimes
// replace a long identifier that was no secret. A lost identifier costs a
// reviewing model little; a key sent to a model cannot be taken back.

export const SECRET_GATE_MARK = "[REDACTED: looks like a secret]";

// The least a string must be to be judged at all.
const AFTER_WORD_MIN = 20;
const VENDOR_KEY_MIN = 40;
const VENDOR_BODY_MIN = 24;

// Words that say the string after them is a credential.
const SECRET_WORD = "(?:api[-_ ]?key|access[-_ ]?key|secret|token|password|passwd|bearer|credential|authorization|key)s?";
// The word, then at most a few words or marks on the same line ("use this
// key:", "token is", "password = "), then the string itself.
const AFTER_WORD_RE = new RegExp(`\\b(${SECRET_WORD})\\b([^\\n]{0,40}?[:=\\s]["'\`(\\[]*)([A-Za-z0-9][A-Za-z0-9_\\-+/=.~]{${AFTER_WORD_MIN - 1},})`, "gi");
// A key with a vendor prefix: a short name, a dash or underscore, and a
// long body ("sk-proj-...", "xoxb-...", "ghp_...", and prefixes nobody has
// listed yet).
const VENDOR_KEY_RE = new RegExp(`(?<![A-Za-z0-9_\\-/.])([A-Za-z][A-Za-z0-9]{1,11}(?:[-_][A-Za-z0-9]{1,24}){0,3}[-_][A-Za-z0-9]{${VENDOR_BODY_MIN},})(?![A-Za-z0-9_\\-])`, "g");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A date or a date and time ("2026-12-17T05:40:00.000Z") mixes digits and
// letters as a key does and is none.
const DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}(?:[T_][\d:.\-+]*Z?)?$/;
// A checksum of public content ("sha512-..." in a lock file) is not a secret.
const CHECKSUM_PREFIX_RE = /^(?:sha\d+|md5)[-_]/i;

// Whether a string reads as generated, not written: it mixes digits with
// letters, as keys do and as words and most identifiers do not.
function looksRandom(text) {
  const digits = (text.match(/\d/g) ?? []).length;
  const lower = /[a-z]/.test(text);
  const upper = /[A-Z]/.test(text);
  if (digits < 2 || (!lower && !upper)) return false;
  // Mostly digits and separators is a date, a version or a phone number.
  return digits < text.length * 0.8;
}

// A file path or a web address is not a credential, however long.
function looksLikeAPath(text) {
  if (/^(?:\/|~\/|\.\.?\/)/.test(text) || text.includes("://")) return true;
  const slashes = (text.match(/\//g) ?? []).length;
  return slashes >= 2 && !/[+=]/.test(text);
}

function secretAfterWord(value) {
  // A sentence can end right after the string.
  const text = value.replace(/[.,;:]+$/, "");
  return text.length >= AFTER_WORD_MIN && !UUID_RE.test(text) && !DATE_TIME_RE.test(text) && !looksLikeAPath(text) && looksRandom(text) ? text : null;
}

function vendorKey(text) {
  if (text.length < VENDOR_KEY_MIN || CHECKSUM_PREFIX_RE.test(text)) return false;
  const body = text.slice(Math.max(text.lastIndexOf("-"), text.lastIndexOf("_")) + 1);
  return looksRandom(body);
}

// One text through the gate. Returns the text with every match replaced and
// how many were replaced.
export function gateSecretText(value) {
  const text = String(value ?? "");
  let replaced = 0;
  let out = text.replace(VENDOR_KEY_RE, (match) => {
    if (!vendorKey(match)) return match;
    replaced += 1;
    return SECRET_GATE_MARK;
  });
  out = out.replace(AFTER_WORD_RE, (match, word, between, candidate) => {
    const secret = secretAfterWord(candidate);
    if (!secret) return match;
    replaced += 1;
    return `${word}${between}${SECRET_GATE_MARK}${candidate.slice(secret.length)}`;
  });
  return { text: out, replaced };
}

// Every string in a value, however deep, through the gate. Returns the
// value and the number of strings' matches replaced.
export function gateSecretsDeep(value) {
  let replaced = 0;
  const walk = (entry) => {
    if (typeof entry === "string") {
      const gated = gateSecretText(entry);
      replaced += gated.replaced;
      return gated.text;
    }
    if (Array.isArray(entry)) return entry.map(walk);
    if (entry && typeof entry === "object") return Object.fromEntries(Object.entries(entry).map(([key, inner]) => [key, walk(inner)]));
    return entry;
  };
  return { value: walk(value), replaced };
}

// How many of the gate's marks a value holds: the replacements made when
// its texts were first kept, and those made on the finished value.
export function countGateMarks(value) {
  return JSON.stringify(value ?? null).split(SECRET_GATE_MARK).length - 1;
}

// Every string in a value with a session's own ids and keys replaced by its
// handle, so a bundle does not say which session it describes inside a
// quoted line (a tool's output path, a harness note). Returns the value and
// how many were replaced. An id is replaced only where it stands whole, and
// only when it is at least 8 characters with a digit in it: anything shorter
// or made of letters alone could be an ordinary word.
export function replaceOwnIds(value, ids, handle) {
  const wanted = [...new Set((Array.isArray(ids) ? ids : []).map((id) => String(id ?? "").trim()).filter((id) => id.length >= 8 && /\d/.test(id)))]
    // The longest first, so a key is replaced whole before the id inside it.
    .sort((a, b) => b.length - a.length)
    .map((id) => ({ id, whole: new RegExp(`(?<![A-Za-z0-9])${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9])`, "g") }));
  if (!wanted.length) return { value, replaced: 0 };
  let replaced = 0;
  const walk = (entry) => {
    if (typeof entry === "string") {
      let text = entry;
      for (const { id, whole } of wanted) {
        if (!text.includes(id)) continue;
        text = text.replace(whole, () => {
          replaced += 1;
          return handle;
        });
      }
      return text;
    }
    if (Array.isArray(entry)) return entry.map(walk);
    if (entry && typeof entry === "object") return Object.fromEntries(Object.entries(entry).map(([key, inner]) => [key, walk(inner)]));
    return entry;
  };
  return { value: walk(value), replaced };
}
