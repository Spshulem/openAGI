// The secret gate of the stalled-session evidence.
//
// The product's shared redaction (redactSecrets in contracts.js) knows the
// shapes of the keys it was written for. A transcript on the machine this
// was built on holds a key pasted after the words "use this key:", with a
// vendor prefix the shared redaction does not know, and a bundle built from
// that session carried it whole. Evidence bundles go to a model, so they get
// a second, stricter pass that goes by shape and by the words around a
// string instead of by a list of vendors. It runs on every text the evidence
// reader keeps, on every finished bundle, and on every tool result the
// review turn is handed; what it replaces is counted, so a bundle says how
// much was taken out of it.
//
// It is stricter than the shared redaction on purpose and will sometimes
// replace a long identifier that was no secret. A lost identifier costs a
// reviewing model little; a key sent to a model cannot be taken back.
//
// Two shapes are left alone on purpose, because nothing in the shape tells
// them from ordinary text: a bare string of 40 hex characters with no
// telling word before it (every git commit id is one), and a passphrase of
// dictionary words in a sentence ("the password is correct horse ...").

export const SECRET_GATE_MARK = "[REDACTED: looks like a secret]";

// The least a string must be to be judged at all.
const AFTER_WORD_MIN = 20;
const ASSIGNED_MIN = 12;
const PASSWORD_MIN = 8;
const LETTERS_ONLY_MIN = 24;
const VENDOR_KEY_MIN = 28;
const VENDOR_BODY_MIN = 20;
const BARE_RANDOM_MIN = 32;
const BARE_HEX_MIN = 64;
const ADDRESS_SEGMENT_MIN = 20;

// The characters a name is written in ("DB_PASSWORD", "client.secret",
// "x-api-key"). A word boundary would not do: an underscore or a letter
// before "PASSWORD" is no boundary, and a secret after an environment
// variable or a field name would pass.
const NAME = "A-Za-z0-9_.\\-";
// Words that say the string after them is a credential, wherever they stand
// inside a name.
const SECRET_WORD = "(?:api[-_ ]?key|access[-_ ]?key|private[-_ ]?key|secret|token|passw(?:or)?d|passphrase|pwd|bearer|credential|authorization|key)";
// A name that holds such a word, from where the name starts.
const SECRET_NAME = `(?<![${NAME}])[${NAME}]{0,48}?${SECRET_WORD}[${NAME}]{0,24}`;
// The name, then at most a few words or marks on the same line ("use this
// key:", "token is", "password = "), then the string itself.
const AFTER_WORD_RE = new RegExp(`(${SECRET_NAME})([^\\n]{0,40}?[:=\\s]["'\`(\\[]*)([A-Za-z0-9][A-Za-z0-9_\\-+/=.~]{${AFTER_WORD_MIN - 1},})`, "gi");
// A value given to a name directly: NAME=value, name: value, "name": "value".
// The name need not hold one of the words above to end in "pass" or "key"
// ("DB_PASS=", "signing_key:").
const ASSIGNED_NAME = `(?<![${NAME}])(?:[${NAME}]{0,48}?(?:${SECRET_WORD}|[_.\\-]pass)[${NAME}]{0,24}|pass)`;
const ASSIGNED_RE = new RegExp(`(${ASSIGNED_NAME})(["'\`]?[ \\t]*[:=][ \\t]*["'\`]?)([^\\s"'\`]{${PASSWORD_MIN},})`, "gi");
const PASSWORD_NAME_RE = /pass|pwd/i;
// The bare word "key" names too many things that are no credential ("cache
// key: pr-1234-head") for the shorter minimum of a direct assignment.
const BARE_KEY_NAME_RE = /^keys?$/i;
// A key written in groups of four after one of the words ("key: AbC1 dEf2
// ...").
const GROUPED_RE = new RegExp(`(${SECRET_NAME})([^\\n]{0,40}?[:=\\s]["'\`(\\[]*)((?:[A-Za-z0-9]{4}[ -]){5,}[A-Za-z0-9]{2,4})(?![A-Za-z0-9])`, "gi");
// A key with a vendor prefix: a short name, a dash or underscore, and a
// long body ("sk-proj-...", "xoxb-...", "ghp_...", and prefixes nobody has
// listed yet).
const VENDOR_KEY_RE = new RegExp(`(?<![A-Za-z0-9_\\-/.])([A-Za-z][A-Za-z0-9]{1,11}(?:[-_][A-Za-z0-9]{1,24}){0,3}[-_][A-Za-z0-9]{${VENDOR_BODY_MIN},})(?![A-Za-z0-9_\\-])`, "g");
// A private key block, to its end line or, where a cut took that, to the
// end of the text.
const PRIVATE_KEY_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g;
// A signed web token: two or more base64 parts, the first opening as every
// JSON header does.
const WEB_TOKEN_RE = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{8,}){1,4}(?![A-Za-z0-9_-])/g;
// An Amazon access key id. It is half of a credential and names the account.
const AWS_KEY_ID_RE = /(?<![A-Z0-9])(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA)[A-Z2-7]{16}(?![A-Z0-9])/g;
// A password inside an address: "postgres://user:password@host".
const ADDRESS_PASSWORD_RE = /\b([a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@]{1,64}:)([^\s@/]{3,})@/gi;
// A web address, to look inside its path and query.
const ADDRESS_RE = /\b([a-z][a-z0-9+.-]{1,20}:\/\/[^\s/"'<>`]+)(\/[^\s"'<>`]*)/gi;
// One unbroken run of letters and digits in it: a slug or a comment anchor
// ("issuecomment-3612345678") is broken by its dashes.
const ADDRESS_SEGMENT_RE = new RegExp(`[A-Za-z0-9]{${ADDRESS_SEGMENT_MIN},}`, "g");
// A long generated string standing alone, with no telling word near it.
// It may follow the dash of a command flag ("-pVALUE"), not the dash inside
// a longer name.
const BARE_RANDOM_RE = new RegExp(`(?<![A-Za-z0-9_/.])(?<![A-Za-z0-9_]-)[A-Za-z0-9]{${BARE_RANDOM_MIN},}(?![A-Za-z0-9_\\-/])`, "g");
// 64 or more hex characters: a private key is one, and so is a checksum of
// public content, which the words before it tell apart.
const BARE_HEX_RE = new RegExp(`(?<![A-Za-z0-9_\\-/.:])(?:0x)?[0-9a-fA-F]{${BARE_HEX_MIN},}(?![A-Za-z0-9])`, "g");
const CHECKSUM_BEFORE_RE = /(?:sha-?\d+|md5|checksum|digest|hash|integrity)\W{0,4}$/i;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A date or a date and time ("2026-12-17T05:40:00.000Z") mixes digits and
// letters as a key does and is none.
const DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}(?:[T_][\d:.\-+]*Z?)?$/;
// A checksum of public content ("sha512-..." in a lock file) is not a secret.
const CHECKSUM_PREFIX_RE = /^(?:sha\d+|md5)[-_]/i;
const HEX_ONLY_RE = /^[0-9a-f]+$/i;
const ALREADY_REDACTED_RE = /^\[REDACTED/;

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

// Whether a string of letters alone reads as generated: capitals and small
// letters in near equal measure, which a camel-case name ("accessTokenFrom
// Request") and a constant ("DATABASE_URL") never have.
function lettersLookRandom(text) {
  const letters = text.replace(/[^A-Za-z]/g, "");
  if (letters.length < LETTERS_ONLY_MIN || letters.length < text.length * 0.9) return false;
  const upper = letters.replace(/[^A-Z]/g, "").length / letters.length;
  return upper >= 0.25 && upper <= 0.75;
}

const mixesCasesAndDigits = (text) => /[a-z]/.test(text) && /[A-Z]/.test(text) && /\d/.test(text);

// Whether a long unbroken string with no telling word near it reads as
// generated: digits, capitals and small letters together, or small letters
// beyond a to f with a fair share of digits. A commit id (hex), a slug and
// a file name are none of these.
function standsAloneAsRandom(text) {
  const digits = (text.match(/\d/g) ?? []).length;
  if (digits < 2) return false;
  if (/[a-z]/.test(text) && /[A-Z]/.test(text)) return true;
  return !/[A-Z]/.test(text) && /[g-z]/.test(text) && digits >= text.length * 0.15 && digits <= text.length * 0.6;
}

// A file path or a web address is not a credential, however long.
function looksLikeAPath(text) {
  if (/^(?:\/|~\/|\.\.?\/)/.test(text) || text.includes("://")) return true;
  const slashes = (text.match(/\//g) ?? []).length;
  return slashes >= 2 && !/[+=]/.test(text);
}

// A sentence can end right after the string.
const withoutClosingMarks = (value) => value.replace(/[.,;:)\]}]+$/, "");

function secretAfterWord(value) {
  const text = withoutClosingMarks(value);
  return text.length >= AFTER_WORD_MIN && !UUID_RE.test(text) && !DATE_TIME_RE.test(text) && !looksLikeAPath(text) && looksRandom(text) ? text : null;
}

// The part of a directly assigned value that is a credential, or null. A
// password may hold any character and be short; any other credential is a
// run of the characters keys are written in. A UUID given to such a name is
// a key, not an id.
function assignedSecret(name, value) {
  if (value.includes("[REDACTED")) return null;
  if (PASSWORD_NAME_RE.test(name)) {
    const text = value.replace(/[.,;:]+$/, "");
    return text.length >= PASSWORD_MIN && /[A-Za-z]/.test(text) && /\d/.test(text) && !DATE_TIME_RE.test(text) && !looksLikeAPath(text) ? text : null;
  }
  const text = withoutClosingMarks(/^[A-Za-z0-9_\-+/=.~]+/.exec(value)?.[0] ?? "");
  if (text.length < ASSIGNED_MIN || DATE_TIME_RE.test(text) || looksLikeAPath(text)) return null;
  if (BARE_KEY_NAME_RE.test(name) && text.length < AFTER_WORD_MIN) return null;
  if (UUID_RE.test(text)) return BARE_KEY_NAME_RE.test(name) ? null : text;
  return looksRandom(text) || lettersLookRandom(text) ? text : null;
}

// Whether a string written in groups of four reads as a key: several of
// its groups hold a digit or a capital inside, as words do not.
function groupsLookRandom(text) {
  const groups = text.split(/[ -]/);
  return groups.filter((group) => /\d/.test(group) || /^.+[A-Z]/.test(group)).length >= 3;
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
  const mark = () => {
    replaced += 1;
    return SECRET_GATE_MARK;
  };
  let out = text.replace(PRIVATE_KEY_BLOCK_RE, mark);
  out = out.replace(ADDRESS_PASSWORD_RE, (match, before, password) => (ALREADY_REDACTED_RE.test(password) ? match : `${before}${mark()}@`));
  out = out.replace(WEB_TOKEN_RE, mark);
  out = out.replace(AWS_KEY_ID_RE, mark);
  out = out.replace(VENDOR_KEY_RE, (match) => (vendorKey(match) ? mark() : match));
  out = out.replace(ASSIGNED_RE, (match, name, between, candidate) => {
    const secret = assignedSecret(name, candidate);
    return secret ? `${name}${between}${mark()}${candidate.slice(secret.length)}` : match;
  });
  out = out.replace(GROUPED_RE, (match, name, between, candidate) => (groupsLookRandom(candidate) ? `${name}${between}${mark()}` : match));
  out = out.replace(AFTER_WORD_RE, (match, name, between, candidate) => {
    const secret = secretAfterWord(candidate);
    return secret ? `${name}${between}${mark()}${candidate.slice(secret.length)}` : match;
  });
  // The path and query of an address: a webhook's secret is a part of its
  // path. A commit id or a slug in an address is left alone.
  out = out.replace(ADDRESS_RE, (match, origin, rest) => `${origin}${rest.replace(ADDRESS_SEGMENT_RE, (segment) => (mixesCasesAndDigits(segment) || lettersLookRandom(segment) ? mark() : segment))}`);
  out = out.replace(BARE_RANDOM_RE, (match) => (standsAloneAsRandom(match) ? mark() : match));
  out = out.replace(BARE_HEX_RE, (match, offset, whole) => (HEX_ONLY_RE.test(match.replace(/^0x/, "")) && !CHECKSUM_BEFORE_RE.test(whole.slice(Math.max(0, offset - 24), offset)) ? mark() : match));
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
// or made of letters alone could be an ordinary word. The first group of a
// dashed id is replaced too where it stands alone: tools abbreviate a
// session id to it.
export function replaceOwnIds(value, ids, handle) {
  const usable = (id) => id.length >= 8 && /\d/.test(id);
  const given = [...new Set((Array.isArray(ids) ? ids : []).map((id) => String(id ?? "").trim()).filter(usable))];
  const short = given.map((id) => (UUID_RE.test(id) ? id.split("-")[0] : "")).filter(usable);
  const wanted = [...new Set([...given, ...short])]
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
