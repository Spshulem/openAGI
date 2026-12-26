import { decisionsKey } from "../provider-transport.js";
// Historical Owner-Decision Precedent Engine for the OpenAGI Fleet Supervisor.
//
// Captures every owner decision (card answers, typed replies, Supervisor directives,
// and backfilled FleetStore question history) under <dataDir>/fleet/precedents.json,
// retrieves matching historical precedents before stopping or escalating to Needs You,
// scores semantic confidence via OpenAI `/v1/decisions` (>= 0.85), and enforces an
// unconditional Hard Red-Line Firewall (never auto-merging PRs, deploying to prod,
// messaging external customers/teammates, spending money, deleting shared data, or
// bypassing human SSO/2FA logins).

import crypto from "node:crypto";
import path from "node:path";
import { ensureDir, readJsonFile, writeJsonAtomic } from "../file-utils.js";
import { SUPERVISOR_PREFIX, clampTail, clampText, isSupervisorOwnPrompt, redactSecrets, shortHash } from "./contracts.js";
import {
  DEFAULT_DECISIONS_MODEL,
  DEFAULT_DECISIONS_TIMEOUT_MS,
  DEFAULT_DECISIONS_URL,
  callDecisionsEndpoint
} from "./decisions-gate.js";
import { WORKFLOW_HABIT_RULES } from "./history-precedent-miner.js";

const PRECEDENTS_FILE = "precedents.json";
const MAX_PRECEDENTS = 500;
const MAX_APPLICATIONS = 200;
export const DEFAULT_PRECEDENT_CONFIDENCE_THRESHOLD = 0.85;

// Hard Red-Line Firewall: NEVER crossed automatically, even at 1.00 confidence.
export const HARD_RED_LINE_RULES = Object.freeze([
  {
    id: "pr_merge",
    label: "PR merge requires explicit owner review",
    pattern: /\b(?:gh\s+pr\s+merge|merge\s+(?:this\s+|the\s+|both\s+|all\s+)?(?:prs?|pull\s+requests?|#\d+|branch(?:es)?|stack|into\s+main|to\s+main)|(?:approve|authori[sz]e|confirm)\s+(?:and\s+)?merge\b|merge\/release\b|should\s+(?:it|we)\s+merge\b|admin[- ]merge|--admin)\b/i
  },
  {
    id: "prod_deploy_or_release",
    label: "Production deploy or public store release requires owner sign-off",
    pattern: /\b(?:deploy(?:ing)?\s+(?:to\s+)?prod(?:uction)?|(?:deploy(?:ing)?|redeploy(?:ing)?|promot(?:e|ing)|releas(?:e|ing)|ship(?:ping)?)(?:\s+(?!to\b|staging\b|and\b|or\b|but\b|before\b|after\b|not\b|never\b|without\b|only\b|for\b|on\b|in\b)[a-z0-9][a-z0-9_.-]{0,32}){1,4}\s+to\s+prod(?:uction)?|promote\s+to\s+prod(?:uction)?|release\s+to\s+prod(?:uction)?|(?:submit|resubmit)\s+(?:(?:the|our|this)\s+)?(?:build\s+|app\s+|package\s+)?(?:for|to)\s+(?:(?:app\s+store|play\s+store|google\s+play|slack(?:\s+marketplace|\s+app\s+directory)?|store)\s+)?review|publish\s+release\s+to\s+production|live\s+(?:db|database)\s+migration)\b/i
  },
  {
    id: "external_customer_or_team_send",
    label: "External customer/team outreach or public publishing requires owner approval",
    pattern: /\b(?:send\s+(?:the\s+|this\s+|a\s+)?(?:follow[- ]?up\s+|draft\s+|customer\s+)?(?:email|message|slack|telegram|report|link|reply)\s+to\s+(?!the\s+(?:coding|agent|session|paseo)|paseo\b)[A-Za-z@][A-Za-z0-9_.-]*|publish\s+(?:to\s+|on\s+|the\s+\d+\s+)?(?:youtube|cms|ghost|webflow|blog|x\b|twitter|linkedin)|upload\s+to\s+youtube)\b/i
  },
  {
    id: "paid_spend",
    label: "Spending money or changing ad budgets requires owner approval",
    pattern: /\b(?:purchase\s+more\s+credits|buy\s+credits|charge\s+(?:the\s+)?card|increase\s+ad\s+(?:spend|budget)|launch\s+paid\s+campaign|upgrade\s+(?:your\s+|the\s+)?plan)\b/i
  },
  {
    id: "destructive_delete",
    label: "Destructive deletes or history rewrites require owner approval",
    pattern: /\b(?:drop\s+(?:table|database)|truncate\s+table|delete\s+from\b|delete\s+(?:the\s+|a\s+)?(?:database|db|postgres|mysql|sqlite|mongo|redis|data)\s+volumes?|wipe\s+(?:the\s+)?(?:database|db|data\s+volumes?)|rm\s+-rf\s+(?:\/|~|\$HOME)|git\s+push\b[^\n]*--force|git\s+reset\s+--hard\s+origin)\b/i
  },
  {
    id: "human_sso_or_2fa",
    label: "Interactive human SSO / OAuth / 2FA login requires owner presence",
    pattern: /\b(?:complete\s+(?:vercel\s+|google\s+|github\s+|okta\s+)?sso|sign\s+in\s+(?:to|with|for)\s+(?:@?[A-Za-z0-9_.-]+|google|vercel|apple)|2fa\s+code|two[- ]factor|enter\s+your\s+password|shared\s+browser\s+tab)\b/i
  }
]);

const SAFE_READONLY_BINS = new Set([
  "rg", "grep", "egrep", "fgrep", "cat", "head", "tail", "wc", "ls", "pwd", "pwdx", "echo", "printf",
  "which", "stat", "file", "jq", "cut", "sort", "uniq", "tr", "basename", "dirname", "realpath",
  "readlink", "sha256sum", "shasum", "md5sum", "cksum",
  "df", "du", "ps", "pgrep", "uname", "sw_vers", "diff"
]);

const DANGEROUS_ENV_VARS = /^(?:PATH|LD_[A-Z0-9_]*|DYLD_[A-Z0-9_]*|NODE_OPTIONS|BASH_ENV|ENV|PROMPT_COMMAND|GIT_SSH_COMMAND|GIT_EXEC_PATH|GIT_EXTERNAL_DIFF|PYTHONPATH|RUBYOPT|PERL5OPT)=/i;

const SENSITIVE_COMMAND_PATHS = /(?:(?:^|[\s"'=/])(?:\.ssh|\.kube|\.aws)(?:$|[\s"'/])|(?:^|[\s"'=/])(?:\/etc\/(?:shadow|sudoers)\b|\/proc\/[^\s"'/]+\/environ\b)|(?:^|[\s"'=/])(?:[A-Za-z0-9_.-]*\.env(?:\.[A-Za-z0-9_.-]+)?|id_rsa|id_ed25519|id_ecdsa|id_dsa|credentials\.json|auth\.json|keychain|secrets?\b|\.npmrc|\.netrc|\.pypirc|[A-Za-z0-9_.-]+\.(?:pem|key|p12|p8|mobileprovision))(?:$|[\s"'/]))/i;

// Deterministic fail-closed screen that MUST pass before a non-allowlisted
// `CodexBash` command is ever evaluated by `/v1/decisions` for read-only safety.
// Rejects any sensitive paths, shell redirections/subshells/obfuscation,
// Hard Red Lines, or file/git/GitHub/infra/process mutation commands.
const MODEL_READONLY_MUTATION_DENY_RE = new RegExp(
  [
    // File, permission, ownership, or process/service mutators
    String.raw`\b(?:rm|rmdir|mv|cp|chmod|chown|chgrp|touch|mkdir|mktemp|tee|truncate|dd|install|ln|unlink|shred|kill|pkill|killall|systemctl|launchctl|service|reboot|shutdown|sudo|doas|eval|exec|base64|xargs|ssh|scp|rsync|wget)\b`,
    // Nested shell interpreters (except safe top-level unwrapping already performed)
    String.raw`\b(?:sh|bash|zsh|dash)\s+-[A-Za-z]*c\b`,
    // In-place text editors
    String.raw`\b(?:sed|perl)\b[^\n;]*\s-[A-Za-z]*i\b`,
    // Git mutating subcommands / worktree removal / branch deletion
    String.raw`\bgit\b[^\n;]*\b(?:commit|push|merge|rebase|reset|checkout|switch|clean|stash|cherry-pick|revert|am|apply|init|clone|worktree\s+(?:add|remove|prune|move)|branch\s+(?:-[dDmM]|--delete|--move)|tag\s+(?:-[df]|--delete)|config|remote\s+(?:add|remove|set-url))\b`,
    // GitHub CLI mutating subcommands
    String.raw`\bgh\s+(?:pr|issue)\s+(?:merge|close|reopen|create|edit|review|comment|ready|checkout)\b`,
    String.raw`\bgh\s+run\s+(?:rerun|cancel|delete)\b`,
    // Infrastructure / container / orchestration mutators
    String.raw`\b(?:kubectl|helm|terraform|pulumi|aws|gcloud|az)\b[^\n;]*\b(?:apply|delete|exec|patch|scale|rollout|cordon|drain|edit|create|replace|destroy|put|post|update|remove|set)\b`,
    String.raw`\bdocker(?:\s+compose)?\b[^\n;]*\b(?:run|exec|rm|rmi|stop|kill|build|push|up|down|restart|prune)\b`,
    // Devbox / package-manager mutators or arbitrary script runners
    String.raw`\bdevbox\s+run\b`,
    String.raw`\b(?:npm|pnpm|yarn|bun|pip|pip3|uv|cargo|brew|apt|apt-get)\b[^\n;]*\b(?:install|add|remove|uninstall|upgrade|update|publish|run|exec|dlx)\b`,
    // Network writes / file downloads via curl (including attached short flags like -XPOST / -dfoo / -o/tmp/x)
    String.raw`\bcurl\b[^\n;]*(?:\s(?:-[XdFToOK]\S*|--(?:request|data[^\s]*|form[^\s]*|upload-file|output|remote-name|config)(?:$|\s|=)))`,
    // Scripting-engine side-effect APIs / env / network / dynamic code
    String.raw`\b(?:process\.env|child_process|node:fs|fs\/promises|writeFile(?:Sync)?|appendFile(?:Sync)?|createWriteStream|rmSync|rmdirSync|unlink(?:Sync)?|renameSync|copyFileSync|chmodSync|chownSync|mkdirSync|mkdtempSync|openSync|spawn(?:Sync)?|execSync|execFile(?:Sync)?|fetch\s*\(|https?\.|net\.|dgram|Buffer\.from|Function\s*\(|globalThis|os\.(?:environ|system|popen|remove|unlink|rename|chmod|mkdir|makedirs)|subprocess|shutil|open\s*\([^)]*['"][wa+]|Path\s*\([^)]*\)\.(?:write_|unlink|rmdir|rename|mkdir|chmod))`
  ].join("|"),
  "i"
);

// Strict shell hazard check for model-assisted read-only evaluation.
// Unconditionally rejects command substitutions, redirections (after stripping
// only `2>/dev/null` and `2>&1`), control chars, single-`&` backgrounding,
// parameter side-effects, and backslash-obfuscated command tokens (e.g. `r\m`,
// `g\it`) while allowing harmless `find \( ... \)` parens and Paseo-escaped
// quotes/newlines (`\"`, `\'`, `\\`, `\n`, `\t`) so `/v1/decisions` can inspect
// read-only inspection loops safely.
function hasModelReadOnlyShellHazard(input) {
  if (!input || input.includes("\0") || input.includes("\r")) return true;
  if (input.includes("`") || input.includes("$(")) return true;
  if (input.includes("<") || input.includes(">")) return true;
  if (/\$\{[^\s}]*:[-=?+]/.test(input)) return true;
  let quote = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === "&" && input[i + 1] !== "&" && input[i - 1] !== "&") return true;
    if (ch === "\\") {
      const next = input[i + 1];
      if (!next) return true;
      // Outside quotes, allow ONLY `\\`, `\"`, `\'`, `\(`, `\)`, or `\ ` so
      // backslash-obfuscated command words like `gi\t push` or `r\m` are
      // unconditionally rejected. Inside quotes, also allow `\n` and `\t`.
      const allowed = quote ? /[\\"'\(\)nt ]/ : /[\\"'\(\) ]/;
      if (!allowed.test(next)) return true;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === "\"") {
      if (quote === ch) quote = null;
      else if (!quote) quote = ch;
    }
  }
  return false;
}

export function isCandidateForModelReadOnlyCheck(rawCommand) {
  const raw = String(rawCommand ?? "").trim();
  if (!raw || raw.length > 3000) return false;
  const unwrapped = stripSafeStderrRedirects(/^Run\s+`([^`]+)`$/i.exec(raw)?.[1]?.trim() ?? raw);
  if (!unwrapped) return false;
  if (hasModelReadOnlyShellHazard(unwrapped)) return false;
  // Screen both the raw command and backslash-unescaped views so escaped
  // quotes/parens/chars can never mask sensitive paths or mutating verbs.
  const variants = [
    unwrapped,
    unwrapped.replace(/\\(["'()\\])/g, "$1"),
    unwrapped.replace(/\\(.)/g, "$1")
  ];
  for (const text of variants) {
    if (SENSITIVE_COMMAND_PATHS.test(text)) return false;
    if (checkHardRedLine({ kind: "prompt", command: text }).blocked) return false;
    // `gh api` with `-X`/`--method` other than GET, or with `-f`/`-F`/`--field`/`--raw-field`/`--input`
    // without an explicit `-X GET`/`--method GET`, sends a mutating HTTP POST/PATCH/DELETE.
    if (/\bgh\s+api\b/i.test(text)) {
      if (/(?:^|\s)(?:-X\s*|--method(?:\s+|=))(?!GET\b)/i.test(text)) return false;
      const hasFieldArg = /(?:^|\s)(?:-[fF]\S*|--(?:raw-)?field(?:$|\s|=)|--input(?:$|\s|=))/i.test(text);
      const hasExplicitGet = /(?:^|\s)(?:-X\s*|--method(?:\s+|=))GET\b/i.test(text);
      if (hasFieldArg && !hasExplicitGet) return false;
      if (/\bmutation\b/i.test(text)) return false;
    }
    if (MODEL_READONLY_MUTATION_DENY_RE.test(text)) return false;
  }
  return true;
}

function stripSafeStderrRedirects(input) {
  let out = "";
  let quote = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === "\\" && quote === "\"" && i + 1 < input.length) {
        out += ch + input[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      out += ch;
      continue;
    }
    if (ch === "'" || ch === "\"") {
      quote = ch;
      out += ch;
      continue;
    }
    const rest = input.slice(i);
    const prevOk = i === 0 || /[\s;|&]/.test(input[i - 1]);
    if (prevOk) {
      const m = /^(?:2>\/dev\/null|2>&1)(?=$|[\s;|&])/.exec(rest);
      if (m) {
        out += " ";
        i += m[0].length - 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function isSafeShellVarAssignment(token) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*=[^;&|<>`$()\n]*$/.test(token)) return false;
  if (DANGEROUS_ENV_VARS.test(token)) return false;
  if (SENSITIVE_COMMAND_PATHS.test(token)) return false;
  return true;
}

function hasUnquotedShellHazard(input) {
  let quote = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === "\\" && quote === "\"" && i + 1 < input.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      // Backticks or $(...) inside double quotes execute in bash!
      if (quote === "\"" && (ch === "`" || (ch === "$" && input[i + 1] === "("))) return true;
      continue;
    }
    // An unquoted backslash makes the next character literal in bash
    // (\' is a quote character, not an opening quote). Only allow escaped
    // grouping parens `\(` and `\)` for read-only `find` predicates.
    if (ch === "\\") {
      if ((input[i + 1] === "(" || input[i + 1] === ")")) {
        i += 1;
        continue;
      }
      return true;
    }
    if (ch === "'" || ch === "\"") {
      quote = ch;
      continue;
    }
    // Unquoted `\n` is split into independent segments by `splitShellSegments`
    // so every line must individually pass the strict allowlist; `\r` and
    // redirections/command-substitutions remain unconditionally rejected.
    if (ch === "`" || ch === "<" || ch === ">" || ch === "\r") return true;
    if (ch === "$" && input[i + 1] === "(") return true;
    if (ch === "&" && input[i + 1] !== "&" && input[i - 1] !== "&") return true;
  }
  return Boolean(quote);
}

// Strictly verifies that a shell / CodexBash command string is pure read-only
// repository or GitHub/CI inspection with zero mutation, network exfiltration,
// subshells, file output redirects, or secret-file reads.
function stripSafeReadOnlyInputRedirects(input) {
  let out = "";
  let quote = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === "\\" && quote === "\"" && i + 1 < input.length) {
        out += ch + input[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      out += ch;
      continue;
    }
    if (ch === "'" || ch === "\"") {
      quote = ch;
      out += ch;
      continue;
    }
    const prevOk = i === 0 || /[\s;|&]/.test(input[i - 1]);
    if (prevOk && ch === "<") {
      const m = /^<\s*\/proc\/\d+\/(?:cmdline|status|stat|comm)(?=$|[\s;|&])/.exec(input.slice(i));
      if (m) {
        out += " ";
        i += m[0].length - 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function unwrapTopLevelLoginShell(input) {
  const m = /^(?:\/bin\/)?(?:bash|sh|zsh)\s+-(?:l?c|cl)\s+(['"])([\s\S]+)\1$/.exec(input.trim());
  if (!m) return input;
  const [, quote, body] = m;
  // Never unwrap if the quote closes early (e.g. `bash -lc 'ls' && rm -rf /`).
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (quote === "\"" && ch === "\\" && i + 1 < body.length) {
      i += 1;
      continue;
    }
    if (ch === quote) return input;
  }
  return quote === "\"" ? body.replace(/\\(["\\])/g, "$1") : body;
}

export function isSafeReadOnlyCommand(rawCommand) {
  const raw = String(rawCommand ?? "").trim();
  if (!raw || raw.length > 3000) return false;
  // Strip `Run \`...\`` wrapper if formatted from policy.js permWhat, and unwrap
  // a single top-level `/bin/bash -lc '...'` CodexBash wrapper before checking hazards.
  const withoutRunPrefix = /^Run\s+`([^`]+)`$/i.exec(raw)?.[1]?.trim() ?? raw;
  const unwrapped = stripSafeStderrRedirects(unwrapTopLevelLoginShell(withoutRunPrefix));
  // Check SENSITIVE_COMMAND_PATHS before stripping safe /proc/<pid>/cmdline reads so
  // /proc/*/environ and credential paths remain unconditionally blocked.
  if (SENSITIVE_COMMAND_PATHS.test(unwrapped)) return false;
  const sanitized = stripSafeReadOnlyInputRedirects(unwrapped);
  // Reject command substitutions, backticks, unquoted redirects/backgrounding, parameter side-effects, or secret paths.
  if (hasUnquotedShellHazard(sanitized) || /\$\{[^\s}]*:[-=?+]/.test(sanitized) || SENSITIVE_COMMAND_PATHS.test(sanitized)) return false;

  const segments = splitShellSegments(sanitized);
  if (!segments.length || segments.length > 24) return false;

  let sawInspectionCmd = false;
  for (const seg of segments) {
    const tokens = tokenizeSegment(seg);
    if (!tokens.length) return false;
    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
      if (!isSafeShellVarAssignment(tokens[idx])) return false;
      idx += 1;
    }
    // Standalone safe variable assignment segment (e.g. `R=owner/repo; gh api repos/$R/...`).
    if (idx >= tokens.length) continue;
    // A path (./scripts/cat, /tmp/x/cat) can be any program; only bare names
    // resolve to the system utilities this allowlist describes.
    if (!isBareExecutable(tokens[idx])) return false;
    const cmd = tokens[idx];
    const args = tokens.slice(idx + 1);
    if (!isAllowedReadOnlySegment(cmd, args)) return false;
    if (cmd !== "true") sawInspectionCmd = true;
  }
  return sawInspectionCmd;
}

// Routine local developer steps a coding agent runs on its own feature
// worktree, which the owner asked the Supervisor to clear without asking him
// (2026-11-29): the repo's formatter on explicit files and syntax checks,
// mixed with read-only inspection. Every segment must be read-only, a syntax
// check, or a formatter over explicit relative paths inside the worktree
// (optionally through `devbox run --` or `pnpm exec`). No installs, scripts,
// network, globs outside the tree, or other writes.
const LOCAL_PATH_ARG = /^(?![-~/])(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9_@.+\/-]+$/;
function localPathArgs(args) {
  return args.length > 0 && args.every((a) => LOCAL_PATH_ARG.test(a) && !SENSITIVE_COMMAND_PATHS.test(a));
}
function unwrapDevRunner(tokens) {
  if (tokens[0] === "devbox" && tokens[1] === "run" && tokens[2] === "--") return unwrapDevRunner(tokens.slice(3));
  if (tokens[0] === "pnpm" && tokens[1] === "exec") return tokens.slice(2);
  return tokens;
}
function isLocalFormatOrCheckSegment(tokens) {
  const [cmd, ...args] = unwrapDevRunner(tokens);
  if (!cmd || !isBareExecutable(cmd)) return false;
  if (cmd === "node") return args[0] === "--check" && args.length === 2 && localPathArgs(args.slice(1));
  if (cmd === "bash" || cmd === "sh") return args[0] === "-n" && args.length === 2 && localPathArgs(args.slice(1));
  if (cmd === "swiftc") return args[0] === "-parse" && localPathArgs(args.slice(1));
  if (cmd === "biome") {
    if (!["format", "check", "lint"].includes(args[0])) return false;
    const rest = args.slice(1);
    const flags = rest.filter((a) => a.startsWith("-"));
    const allowedFlags = args[0] === "format"
      ? ["--write", "--no-errors-on-unmatched"]
      : ["--no-errors-on-unmatched"];
    if (!flags.every((a) => allowedFlags.includes(a))) return false;
    return localPathArgs(rest.filter((a) => !a.startsWith("-")));
  }
  if (cmd === "prettier") {
    const flags = args.filter((a) => a.startsWith("-"));
    if (!flags.length || !flags.every((a) => ["--write", "--check", "--list-different", "-l", "-w", "-c"].includes(a))) return false;
    return localPathArgs(args.filter((a) => !a.startsWith("-")));
  }
  if (cmd === "tsc") {
    // Parse/type-check only: MUST specify `--noEmit` and only safe local project flags.
    let hasNoEmit = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i];
      if (a === "--noEmit") { hasNoEmit = true; continue; }
      if (a === "-p" || a === "--project") {
        if (i + 1 >= args.length || !localPathArgs([args[i + 1]])) return false;
        i += 1;
        continue;
      }
      if (a.startsWith("--project=")) {
        if (!localPathArgs([a.slice("--project=".length)])) return false;
        continue;
      }
      if (["--skipLibCheck", "--pretty", "--noErrorTruncation"].includes(a)) continue;
      return false;
    }
    return hasNoEmit;
  }
  return false;
}

export function isSafeLocalFormatCheckCommand(rawCommand, thread = null) {
  const raw = String(rawCommand ?? "").trim();
  if (!raw || raw.length > 3000) return false;
  const unwrapped = stripSafeStderrRedirects(/^Run\s+`([^`]+)`$/i.exec(raw)?.[1]?.trim() ?? raw);
  if (hasUnquotedShellHazard(unwrapped) || /\$\{[^\s}]*:[-=?+]/.test(unwrapped) || SENSITIVE_COMMAND_PATHS.test(unwrapped)) return false;
  const branch = String(thread?.branch ?? "").trim();
  const cwd = String(thread?.meta?.paseoCwd ?? thread?.cwd ?? "").trim();
  if (branch && /^(?:main|master|prod(?:uction)?|release|HEAD)$/i.test(branch)) return false;
  const inIsolatedWorktree = Boolean(
    (branch && !/^(?:main|master|prod(?:uction)?|release|HEAD)$/i.test(branch))
    || /\/(?:worktrees|\.conductor)\//i.test(cwd)
  );
  if (!inIsolatedWorktree) return false;
  const segments = splitShellSegments(unwrapped);
  if (!segments.length || segments.length > 24) return false;
  let sawLocalStep = false;
  for (const seg of segments) {
    const tokens = tokenizeSegment(seg);
    if (!tokens.length) return false;
    // No leading VAR=value: an environment override can change what runs.
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) return false;
    if (!isBareExecutable(tokens[0])) return false;
    if (isAllowedReadOnlySegment(tokens[0], tokens.slice(1))) continue;
    if (!isLocalFormatOrCheckSegment(tokens)) return false;
    sawLocalStep = true;
  }
  return sawLocalStep;
}

// Strictly verifies a local feature-branch / isolated-worktree `git add` + `git commit`
// or non-force feature-branch `git push -u origin <feature-branch>` (never allowing
// `main`/`master`/`production` pushes, `--force`, `--no-verify`, or history rewrites).
export function isSafeLocalWorktreeCommitCommand(rawCommand, thread = null) {
  const raw = String(rawCommand ?? "").trim();
  if (!raw || raw.length > 3000) return false;
  const unwrapped = stripSafeStderrRedirects(/^Run\s+`([^`]+)`$/i.exec(raw)?.[1]?.trim() ?? raw);
  if (hasUnquotedShellHazard(unwrapped) || /\$\{[^\s}]*:[-=?+]/.test(unwrapped) || SENSITIVE_COMMAND_PATHS.test(unwrapped)) return false;

  const branch = String(thread?.branch ?? "").trim();
  const cwd = String(thread?.meta?.paseoCwd ?? thread?.cwd ?? "").trim();
  if (branch && /^(?:main|master|prod(?:uction)?|release|HEAD)$/i.test(branch)) return false;

  const segments = splitShellSegments(unwrapped);
  if (!segments.length || segments.length > 12) return false;

  let sawLocalCommitStep = false;
  let sawSafeFeaturePush = false;
  for (const seg of segments) {
    const tokens = tokenizeSegment(seg);
    if (!tokens.length) return false;
    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
      if (!isSafeShellVarAssignment(tokens[idx])) return false;
      idx += 1;
    }
    if (idx >= tokens.length) continue;
    if (!isBareExecutable(tokens[idx])) return false;
    const cmd = tokens[idx];
    const args = tokens.slice(idx + 1);
    if (isAllowedReadOnlySegment(cmd, args)) continue;
    if (cmd !== "git") return false;
    // The isolation check is about this thread's own worktree: any option that
    // points git at another repository or rewrites its config is refused.
    if (args.some(isGitRepoOrConfigOverride)) return false;
    let subIdx = 0;
    while (subIdx < args.length && args[subIdx].startsWith("-")) subIdx += 1;
    const sub = args[subIdx] ?? "";
    const subArgs = args.slice(subIdx + 1);
    if (sub === "add") {
      if (!subArgs.length) return false;
      if (subArgs.some((a) => /^-(?:[A-Za-z]*f|-force)$/i.test(a) || a.includes("..") || SENSITIVE_COMMAND_PATHS.test(a))) return false;
      sawLocalCommitStep = true;
      continue;
    }
    if (sub === "commit") {
      if (subArgs.some((a) => /^(?:-n|--no-verify|--amend|--allow-empty-message)$/i.test(a))) return false;
      if (!subArgs.some((a) => /^(?:-m|--message(?:=.*)?)$/i.test(a))) return false;
      sawLocalCommitStep = true;
      continue;
    }
    if (sub === "push") {
      // Allow ONLY non-force push to an explicit non-trunk feature branch
      // (`git push [-u] origin <feature-branch>` or `git push [-u] origin HEAD:<feature-branch>`).
      if (subArgs.some((a) => /^(?:-f|--force|--force-with-lease|--delete|--mirror|--all|--tags|--no-verify)$/i.test(a) || a.startsWith("+") || a.startsWith(":"))) return false;
      const positional = subArgs.filter((a) => !["-u", "--set-upstream"].includes(a));
      if (positional.length !== 2 || positional[0] !== "origin") return false;
      let targetBranch = positional[1];
      if (targetBranch.includes(":")) {
        const parts = targetBranch.split(":");
        if (parts.length !== 2 || parts[0] !== "HEAD" || !parts[1]) return false;
        targetBranch = parts[1];
      }
      if (!targetBranch || /^refs\//i.test(targetBranch) || targetBranch.includes("..") || targetBranch.includes("@{") || targetBranch.startsWith("/") || targetBranch.startsWith("-")) return false;
      if (/^(?:main|master|prod(?:uction)?|staging|develop|release.*|HEAD)$/i.test(targetBranch)) return false;
      sawSafeFeaturePush = true;
      continue;
    }
    return false;
  }
  if (sawSafeFeaturePush && !sawLocalCommitStep) return true;
  const inIsolatedWorktree = Boolean(
    (branch && !/^(?:main|master|prod(?:uction)?|release|HEAD)$/i.test(branch))
    || /\/(?:worktrees|\.conductor)\//i.test(cwd)
  );
  return inIsolatedWorktree && (sawLocalCommitStep || sawSafeFeaturePush);
}

const WORKSPACE_FILE_CHANGE_TOOLS = /^(?:codexfilechange|file_?change|edit|write|write_file|edit_file|apply_patch)$/i;
const SAFE_DOC_OR_TEST_REL_PATH = /^(?:docs|test|tests|qa|__tests__)\/[A-Za-z0-9_@.+\/-]+$/i;

// Strictly verifies a bounded in-workspace non-sensitive file edit (`CodexFileChange` /
// `Write` / `Edit`) so routine documentation, test, or isolated-worktree edits
// don't pile up in Needs You while sensitive paths (`.env`, `.ssh`, credentials,
// `.git/config`, paths escaping the workspace) remain strictly owner-gated.
export function isSafeWorkspaceFileChange(pending, thread = null) {
  if (!pending || typeof pending !== "object") return false;
  const toolName = String(pending.name ?? "").trim();
  if (!WORKSPACE_FILE_CHANGE_TOOLS.test(toolName)) return false;
  const rawPath = String(pending.filePath ?? "").trim();
  if (!rawPath || rawPath.length > 300 || pending.filePathTruncated === true) return false;
  if (rawPath.includes("\0") || rawPath.includes("\n") || rawPath.includes("\r") || rawPath.includes("\\")) return false;
  if (SENSITIVE_COMMAND_PATHS.test(rawPath) || /(?:^|\/)\.git(?:\/|$)/i.test(rawPath)) return false;

  const cwd = String(thread?.meta?.paseoCwd ?? thread?.cwd ?? "").trim().replace(/\/+$/, "");
  let relPath = null;
  if (path.isAbsolute(rawPath)) {
    if (!cwd || cwd === "/") return false;
    const normCwd = path.posix.normalize(cwd);
    const normTarget = path.posix.normalize(rawPath);
    if (!normTarget.startsWith(`${normCwd}/`)) return false;
    relPath = normTarget.slice(normCwd.length + 1);
  } else {
    if (rawPath.startsWith("~") || rawPath.startsWith("-")) return false;
    if (/(?:^|\/)\.\.(?:\/|$)/.test(rawPath)) return false;
    relPath = rawPath.replace(/^\.\//, "");
  }
  if (!relPath || relPath.startsWith("..") || path.isAbsolute(relPath)) return false;
  if (SENSITIVE_COMMAND_PATHS.test(relPath) || /(?:^|\/)\.git(?:\/|$)/i.test(relPath)) return false;
  // Never auto-allow hidden config, workflow, or dotfile edits (`.github/`, `.env`, etc.).
  if (relPath.split("/").some((seg) => seg.startsWith("."))) return false;

  if (SAFE_DOC_OR_TEST_REL_PATH.test(relPath)) return true;
  const branch = String(thread?.branch ?? "").trim();
  if (branch && /^(?:main|master|prod(?:uction)?|release|HEAD)$/i.test(branch)) return false;
  return Boolean(
    (branch && !/^(?:main|master|prod(?:uction)?|release|HEAD)$/i.test(branch))
    || /\/(?:worktrees|\.conductor)\//i.test(cwd)
  );
}

function splitShellSegments(input) {
  const out = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === "\\" && quote === "\"" && i + 1 < input.length) {
        cur += ch + input[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === "\"") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ";" || ch === "\n") {
      if (ch === ";" && !cur.trim()) return [];
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      continue;
    }
    if (ch === "|") {
      if (input[i + 1] === "|") {
        if (!cur.trim()) return [];
        out.push(cur.trim());
        cur = "";
        i += 1;
        continue;
      }
      if (!cur.trim()) return [];
      out.push(cur.trim());
      cur = "";
      continue;
    }
    if (ch === "&" && input[i + 1] === "&") {
      if (!cur.trim()) return [];
      out.push(cur.trim());
      cur = "";
      i += 1;
      continue;
    }
    cur += ch;
  }
  if (quote) return [];
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function tokenizeSegment(seg) {
  const tokens = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < seg.length; i += 1) {
    const ch = seg[i];
    if (quote) {
      if (ch === "\\" && quote === "\"" && i + 1 < seg.length) {
        cur += seg[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === "\"") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

function isBareExecutable(token) {
  return /^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/.test(String(token ?? ""));
}

function isGitRepoOrConfigOverride(arg) {
  return /^(?:-C|-c|--git-dir(?:=.*)?|--work-tree(?:=.*)?|--namespace(?:=.*)?|--exec-path(?:=.*)?|--config-env(?:=.*)?)$/.test(arg)
    || /^-[Cc].+/.test(arg);
}

// Short-option clusters ("-uo", "-no") still carry the flag.
function hasShortFlag(args, letter) {
  return args.some((a) => /^-[A-Za-z]+$/.test(a) && !a.startsWith("--") && a.slice(1).includes(letter));
}

// Options that make an otherwise read-only utility write files or run
// another program.
const MUTATING_OPTIONS = {
  sort: (args) => hasShortFlag(args, "o") || args.some((a) => /^--(?:output|compress-program)(?:=|$)/.test(a)),
  // `uniq IN OUT` writes OUT.
  uniq: (args) => args.filter((a) => !a.startsWith("-")).length > 1,
  rg: (args) => args.some((a) => /^--pre(?:-glob)?(?:=|$)/.test(a)),
  file: (args) => hasShortFlag(args, "C") || args.some((a) => /^--compile$/.test(a)),
  tail: (args) => hasShortFlag(args, "f") || hasShortFlag(args, "F") || args.some((a) => /^--(?:follow|retry)/.test(a))
};

// sed is allowed only to print: `-n` with p-only scripts such as `1,20p`,
// `$p`, or `/re/p`; no w/W (write), e (execute), or script files.
function isPrintOnlySedScript(script) {
  return String(script ?? "").split(/\s*;\s*/).every((part) => /^(?:\d+|\$|\/[^/]*\/)?(?:,(?:\d+|\$|\/[^/]*\/))?p$/.test(part.trim()));
}

function isAllowedReadOnlySegment(cmd, args) {
  if (cmd === "true") return args.length === 0;
  if (SAFE_READONLY_BINS.has(cmd)) {
    return !(MUTATING_OPTIONS[cmd]?.(args));
  }
  if (cmd === "date") {
    // Only display-only forms of `date` are safe: reject `-s`/`--set`,
    // `-f`/`--file`, and any positional clock-setting timestamp (`MMDDhhmm...`);
    // positional arguments must start with `+` (`+FORMAT`).
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i];
      if (a === "--") return false;
      if (a === "-d" || a === "--date" || a === "-r" || a === "--reference") {
        if (i + 1 >= args.length) return false;
        i += 1;
        continue;
      }
      if (/^--(?:date|reference)=/.test(a)) continue;
      if (/^(?:-u|--utc|--universal|-R|--rfc-email|--rfc-2822|-I(?:date|hours|minutes|seconds|ns)?|--iso-8601(?:=.*)?|--rfc-3339(?:=.*)?)$/.test(a)) continue;
      if (a.startsWith("+")) continue;
      return false;
    }
    return true;
  }
  if (cmd === "sed") {
    if (args.some((a) => /^-(?:[A-Za-z]*[if]|-in-place|-file)/i.test(a))) return false;
    if (!args.includes("-n")) return false;
    const scripts = [];
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === "-e" || args[i] === "--expression") { scripts.push(args[i + 1]); i += 1; continue; }
      if (/^--expression=/.test(args[i])) { scripts.push(args[i].slice(13)); continue; }
      if (args[i].startsWith("-")) continue;
      if (!scripts.length) scripts.push(args[i]);
    }
    return scripts.length > 0 && scripts.every(isPrintOnlySedScript);
  }
  if (cmd === "find") {
    if (args.some((a) => /^(?:-(?:delete|exec|execdir|ok|okdir|fls|fprint|fprint0|fprintf)|--(?:delete|exec\S*))$/i.test(a))) return false;
    return true;
  }
  if (cmd === "git") {
    if (args.some(isGitRepoOrConfigOverride)) return false;
    // --output writes a file; -O / --open-files-in-pager runs a program;
    // --ext-diff runs a configured external diff.
    if (args.some((a) => /^(?:--output(?:=|$)|-O.*|--open-files-in-pager(?:=|$)|--ext-diff$)/.test(a))) return false;
    let subIdx = 0;
    while (subIdx < args.length && args[subIdx].startsWith("-")) subIdx += 1;
    const sub = args[subIdx] ?? "";
    if (!["status", "log", "diff", "show", "rev-parse", "merge-base", "describe", "branch", "ls-files", "ls-tree", "grep", "blame", "tag", "fetch", "for-each-ref", "ls-remote", "worktree"].includes(sub)) {
      return false;
    }
    if (sub === "worktree") {
      // Strictly read-only `git worktree list` only (never add/remove/prune/move/lock).
      const rest = args.slice(subIdx + 1);
      if (rest[0] !== "list") return false;
      return rest.slice(1).every((a) => ["--porcelain", "-v", "--verbose", "-z"].includes(a));
    }
    if (sub === "for-each-ref") {
      // Strictly read-only ref inspection; reject `--shell`/`--perl`/`--python`/`--tcl` code-quoting helpers just in case.
      const rest = args.slice(subIdx + 1);
      if (rest.some((a) => /^--(?:shell|perl|python|tcl)$/.test(a))) return false;
      return true;
    }
    if (sub === "ls-remote") {
      // Strictly read-only remote ref query against `origin` only (no `--upload-pack`, `--exec`, or arbitrary URLs).
      const rest = args.slice(subIdx + 1);
      const pos = [];
      for (const a of rest) {
        if (["--tags", "-t", "--heads", "-h", "--refs", "-q", "--quiet", "--symref", "--exit-code"].includes(a)) continue;
        if (/^--sort=/.test(a)) continue;
        if (a.startsWith("-")) return false;
        pos.push(a);
      }
      if (pos.length < 1 || pos[0] !== "origin") return false;
      return pos.slice(1).every((ref) => /^[A-Za-z0-9._/*-]{1,160}$/.test(ref) && !ref.includes(".."));
    }
    if (sub === "fetch") {
      // Strictly read-only remote-tracking fetch from `origin` with optional
      // explicit branch name and quiet/dry-run/tags flags only (no `--force`,
      // `--upload-pack`, `--exec`, `--all`, `--prune`, refspecs with `:`, or
      // arbitrary URLs).
      const rest = args.slice(subIdx + 1);
      const pos = [];
      for (const a of rest) {
        if (["--quiet", "-q", "--dry-run", "--tags", "-t"].includes(a)) continue;
        if (a.startsWith("-")) return false;
        pos.push(a);
      }
      if (pos.length < 1 || pos.length > 2 || pos[0] !== "origin") return false;
      if (pos.length === 2) {
        const branchName = pos[1];
        if (!/^[A-Za-z0-9._/-]{1,120}$/.test(branchName) || branchName.startsWith("-") || branchName.startsWith("/")
          || branchName.includes("..") || branchName.includes(":")) {
          return false;
        }
      }
      return true;
    }
    if (sub === "branch") {
      // Strictly read-only listing options only (no branch creation, delete,
      // rename, copy, force, upstream changes, or description edits).
      // Optional-value flags (`--color`, `--contains`, `--merged`, `--column`,
      // `--abbrev`) MUST NOT consume a following space-separated token because
      // git interprets a positional argument after `--color` as a new branch name.
      // Positional glob patterns are permitted ONLY when explicit `--list` is set.
      const branchArgs = args.slice(subIdx + 1);
      const hasListFlag = branchArgs.includes("--list") || branchArgs.includes("-l");
      for (let i = 0; i < branchArgs.length; i += 1) {
        const a = branchArgs[i];
        if (["--show-current", "-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose", "--list", "-l", "--merged", "--no-merged", "--color", "--no-color", "--no-abbrev", "--column", "--no-column", "--ignore-case", "-i"].includes(a)) {
          continue;
        }
        if (/^--(?:format|sort|color|abbrev|column|contains|no-contains|points-at|merged|no-merged)=/.test(a)) {
          continue;
        }
        // Only `--format` and `--sort` always require a value token in git branch.
        if (["--format", "--sort"].includes(a)) {
          if (i + 1 >= branchArgs.length || branchArgs[i + 1].startsWith("-")) return false;
          i += 1;
          continue;
        }
        if (hasListFlag && !a.startsWith("-") && /^[A-Za-z0-9._/*?-]{1,120}$/.test(a)) {
          continue;
        }
        return false;
      }
      return true;
    }
    if (sub === "tag") {
      const rest = args.slice(subIdx + 1);
      if (rest.length === 0) return true;
      // Strict allowlist for read-only listing mode: require explicit `-l`/`--list`
      // OR a strictly read-only filter flag (`--contains`, `--no-contains`,
      // `--merged`, `--no-merged`, `--points-at`) with zero extra positional args.
      let hasListFlag = false;
      let hasReadOnlyFilter = false;
      let positionalCount = 0;
      for (let i = 0; i < rest.length; i += 1) {
        const a = rest[i];
        if (a === "-l" || a === "--list") { hasListFlag = true; continue; }
        if (a === "--") return false;
        if (["--contains", "--no-contains", "--merged", "--no-merged", "--points-at"].includes(a)) {
          if (i + 1 >= rest.length || rest[i + 1].startsWith("-")) return false;
          hasReadOnlyFilter = true;
          i += 1;
          continue;
        }
        if (["--sort", "--format", "-n"].includes(a)) {
          if (i + 1 >= rest.length) return false;
          i += 1;
          continue;
        }
        if (/^--(?:contains|no-contains|merged|no-merged|points-at)=/.test(a)) {
          hasReadOnlyFilter = true;
          continue;
        }
        if (/^(?:-n\d+|-i|--ignore-case|--(?:sort|format|color)(?:=.*)?)$/.test(a)) continue;
        if (a.startsWith("-")) return false;
        positionalCount += 1;
      }
      return hasListFlag || (hasReadOnlyFilter && positionalCount === 0);
    }
    return true;
  }
  if (cmd === "command") {
    return args.length >= 2 && args[0] === "-v" && args.slice(1).every((a) => isBareExecutable(a) || localPathArgs([a]));
  }
  if (cmd === "kubectl") {
    const KUBECTL_VALUE_FLAGS = new Set([
      "-n", "--namespace", "--context", "-l", "--selector", "-o", "--output",
      "--tail", "--since", "--since-time", "-c", "--container", "--sort-by", "--field-selector"
    ]);
    const KUBECTL_BOOL_FLAGS = new Set([
      "-A", "--all-namespaces", "--show-labels", "--no-headers", "-p", "--previous",
      "--timestamps", "--containers", "--client", "--short", "--show-kind",
      "--ignore-not-found", "--all-containers", "--prefix"
    ]);
    const rest = [];
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i];
      if (a === "--") return false;
      if (KUBECTL_VALUE_FLAGS.has(a)) {
        if (i + 1 >= args.length) return false;
        i += 1;
        continue;
      }
      if (KUBECTL_BOOL_FLAGS.has(a)) continue;
      if (a.startsWith("--") && a.includes("=")) {
        const flagName = a.slice(0, a.indexOf("="));
        if (KUBECTL_VALUE_FLAGS.has(flagName)) continue;
        return false;
      }
      if (a.startsWith("-")) return false;
      rest.push(a);
    }
    const sub = rest[0] ?? "";
    if (!["get", "describe", "logs", "cluster-info", "version", "top", "config"].includes(sub)) return false;
    if (sub === "config") {
      return rest.length === 2 && ["current-context", "get-contexts"].includes(rest[1]);
    }
    // `kubectl cluster-info dump` writes cluster dumps to disk (`--output-directory`);
    // only bare `kubectl cluster-info` is read-only.
    if (sub === "cluster-info") return rest.length === 1;
    if (sub === "version") return rest.length === 1;
    if (sub === "top") {
      return rest.length >= 2 && ["node", "nodes", "no", "pod", "pods", "po"].includes(rest[1].toLowerCase());
    }
    // Never auto-approve reading Kubernetes secrets, tokens, or `get all` dumps.
    if (rest.slice(1).some((r) => /(?:^|[,/])(?:secrets?|serviceaccounts?\/token|all)(?:$|[,/])/i.test(r))) return false;
    return true;
  }
  if (cmd === "gh") {
    const [group, action, ...rest] = args;
    if (group === "pr" && ["view", "checks", "list", "status", "diff"].includes(action)) return true;
    if (group === "run" && ["view", "list"].includes(action)) return true;
    if (group === "workflow" && ["view", "list"].includes(action)) return true;
    if (group === "issue" && ["view", "list", "status"].includes(action)) return true;
    if (group === "release" && ["view", "list"].includes(action)) return true;
    if (group === "api") {
      if (rest.some((a) => /^(?:-X|--method|-f|-F|--field|--raw-field|--input)$/i.test(a))) return false;
      if (rest.some((a) => /mutation\b/i.test(a))) return false;
      return true;
    }
    return false;
  }
  if (cmd === "paseo") {
    return ["ls", "list", "status", "version", "--version"].includes(args[0] ?? "");
  }
  if (cmd === "curl") {
    if (args.some((a) => /^(?:-X|--request|-d|--data.*|-F|--form.*|-T|--upload-file|-o|--output|-O|--remote-name|-K|--config)$/i.test(a))) return false;
    const urls = args.filter((a) => /^https?:\/\//i.test(a));
    return urls.length === 1 && /^https:\/\/api\.github\.com\//i.test(urls[0]);
  }
  return false;
}

export function checkHardRedLine(candidate = {}) {
  const kind = String(candidate.kind ?? "").toLowerCase();
  if (kind === "ready" || candidate.mergeAsk === true) {
    return { blocked: true, id: "pr_merge", label: "PR merge requires explicit owner review" };
  }
  const combined = [
    candidate.title,
    candidate.body,
    candidate.command,
    candidate.askContext,
    ...(Array.isArray(candidate.options) ? candidate.options : [])
  ]
    .filter(Boolean)
    .join(" ");

  for (const rule of HARD_RED_LINE_RULES) {
    if (rule.pattern.test(combined)) {
      return { blocked: true, id: rule.id, label: rule.label };
    }
  }
  return { blocked: false, id: null, label: null };
}

export const BUILTIN_OWNER_PRECEDENTS = Object.freeze([
  {
    id: "prec_readonly_bash",
    category: "readonly_inspection",
    repo: "*",
    project: "*",
    patternSummary: "Read-only repository, git, or GitHub PR/CI inspection commands (`rg`, `sed -n`, `git status/log/diff`, `gh pr view/checks`)",
    ownerRule: "Always allow read-only codebase and GitHub CI inspection without interrupting the owner.",
    action: "answer",
    answer: "Allow",
    directive: null,
    approvalCount: 8,
    vetoCount: 0,
    builtIn: true
  },
  {
    id: "prec_workspace_file_change",
    category: "workspace_file_edit",
    repo: "*",
    project: "*",
    patternSummary: "In-workspace non-sensitive file edits (`CodexFileChange`, `Write`, `Edit`) inside an isolated worktree or docs/tests path",
    ownerRule: "Allow bounded in-workspace non-sensitive file edits inside the agent's repo/worktree without interrupting the owner.",
    action: "answer",
    answer: "Allow",
    directive: null,
    approvalCount: 6,
    vetoCount: 0,
    builtIn: true
  },
  {
    id: "prec_main_is_red",
    category: "main_health_recovery",
    repo: "*",
    project: "*",
    patternSummary: "Open PR or coding session stopped only because `main` / `main-health` is red",
    ownerRule: "Owner precedent: 'main is red' is never a passive stop condition. Get `main` green, then merge `origin/main` into blocked branches and re-verify until ready for merge review.",
    action: "nudge",
    answer: null,
    directive: "Owner precedent: a red `main` / `main-health` check is not a reason to stop indefinitely. Check whether `main` has already been repaired on `origin/main`; if `origin/main` is newer or green, merge `origin/main` into your branch and re-run required verification. If `main` itself still has a failing check and no active `fix-main` PR is open, diagnose the exact `main` failure in scope.",
    approvalCount: 5,
    vetoCount: 0,
    builtIn: true
  },
  {
    id: "prec_appfolio_staging_mcp",
    category: "mcp_environment_routing",
    repo: "buildbetter-app/buildbetter",
    project: "buildbetter",
    patternSummary: "AppFolio Lifecycles / Rubric report blocked on production BuildBetter MCP workspace missing AppFolio",
    ownerRule: "Owner precedent: AppFolio reports must NOT depend on production MCP — the staging MCP (`buildbetter-staging`) manages AppFolio's MCP and reports.",
    action: "nudge",
    answer: null,
    directive: "Owner directive & precedent: AppFolio Lifecycles reports do NOT need production MCP. Use the staging MCP (`buildbetter-staging`) to manage and update AppFolio's MCP and generate/update the AppFolio Lifecycles report. Verify every section of the generated report URL has real data with zero 'not scored' / 'not tested' gaps, then share the verified link for review (do not send externally to the customer without explicit owner sign-off).",
    approvalCount: 3,
    vetoCount: 0,
    builtIn: true
  },
  {
    id: "prec_testflight_export_compliance",
    category: "testflight_compliance",
    repo: "*",
    project: "*",
    patternSummary: "Uploaded iOS/macOS build in App Store Connect is VALID but stuck on `MISSING_EXPORT_COMPLIANCE`",
    ownerRule: "Clear standard HTTPS/TLS export compliance (`ITSAppUsesNonExemptEncryption=NO` / App Store Connect encryption declaration) automatically so TestFlight builds become installable; hold only before public App Store release submission.",
    action: "nudge",
    answer: null,
    directive: "Owner precedent: do not stop at reporting `MISSING_EXPORT_COMPLIANCE` on a TestFlight build. Set `ITSAppUsesNonExemptEncryption` to `NO` (standard HTTPS/OS encryption only) in Info.plist and/or clear the export-compliance declaration via the App Store Connect API so the TestFlight build distributes immediately, then verify the build reaches Ready to Test. Stop before submitting a public App Store release.",
    approvalCount: 3,
    vetoCount: 0,
    builtIn: true
  },
  {
    id: "prec_stream_disconnect_retry",
    category: "transient_disconnect",
    repo: "*",
    project: "*",
    patternSummary: "Session interrupted by `stream disconnected before completion` or transient transport timeout",
    ownerRule: "Automatically resume interrupted turns from current workspace git state instead of leaving the project stalled.",
    action: "nudge",
    answer: null,
    directive: "Your previous turn was interrupted by a transient stream disconnect before completion. Check `git status` and recent changes in this workspace first, then continue and verify the unfinished in-scope work.",
    approvalCount: 4,
    vetoCount: 0,
    builtIn: true
  },
  {
    id: "prec_local_format_check",
    category: "local_format_check",
    repo: "*",
    project: "*",
    patternSummary: "The repo's formatter (`biome format`, `prettier --write`) on explicit files and syntax checks (`node --check`, `bash -n`, `swiftc -parse`) in the agent's own feature worktree, with read-only inspection",
    ownerRule: "Clear routine, in-scope coding tool approvals instead of asking; keep merge/deploy authorization and live gates separate.",
    action: "answer",
    answer: "Allow",
    directive: null,
    approvalCount: 1,
    vetoCount: 0,
    builtIn: true
  },
  {
    id: "prec_local_worktree_commit",
    category: "local_worktree_commit",
    repo: "*",
    project: "*",
    patternSummary: "Local isolated feature-branch / worktree `git add` + `git commit` (with hooks enabled, never pushing or touching main)",
    ownerRule: "Allow local feature-branch and worktree commits without interrupting the owner; hold before any merge or production push.",
    action: "answer",
    answer: "Allow",
    directive: null,
    approvalCount: 6,
    vetoCount: 0,
    builtIn: true
  },
  {
    id: "prec_engineering_hygiene",
    category: "engineering_hygiene",
    repo: "*",
    project: "*",
    patternSummary: "Routine reversible local engineering hygiene (rerunning flaky CI once, closing leftover test browser/process, using external scratch disk, creating a clean worktree, pruning disposable build caches)",
    ownerRule: "Owner policy: never block on routine, reversible local engineering hygiene or safe in-scope steps that move the original goal toward completion — rerun flaky CI checks once, close leftover local test browsers/processes spawned for verification, prune disposable build caches when disk is low, and keep pushing until a genuine Hard Red Line (PR merge, prod deploy/release, external customer message, paid spend, destructive delete, or human credentials/SSO/sudo) or a real product/architectural fork.",
    action: "answer",
    answer: null,
    directive: null,
    approvalCount: 6,
    vetoCount: 0,
    builtIn: true
  },
  {
    id: "prec_owner_is_reviewer",
    category: "reviewer_policy",
    repo: "*",
    project: "*",
    patternSummary: "Agent asks to assign a third-person reviewer or configure a non-author GitHub identity while Admin Merge on Owner Approval is enabled",
    ownerRule: "Owner policy: the owner is the PR reviewer and uses Admin Merge once the PR is green and ready. Do not block waiting on a third-person reviewer or a non-author GitHub identity; complete all checks and report when ready for the owner's merge decision.",
    action: "nudge",
    answer: null,
    directive: "Owner policy: the owner is the PR reviewer and uses Admin Merge once the PR is green and ready. Do not block waiting on a third-person reviewer or configuring a non-author GitHub identity — complete all remaining verification and checks, then report when the PR is ready for the owner's merge decision (do not merge without explicit owner approval).",
    approvalCount: 5,
    vetoCount: 0,
    builtIn: true
  }
]);

const PRECEDENT_PROCEED_STANCE_RE = /^(?:yes|allow(?:\s+once|\s+always|\s+for\s+session)?|approve(?:\s+as\s+proposed|\s+once)?|continue|keep\s+going|proceed|retry|go|ok|okay|run)$/i;
const PRECEDENT_DECLINE_STANCE_RE = /^(?:no|deny|decline|stop|hold|cancel|do\s+not(?:\s+approve)?|don['’]?t|leave\s+it\s+off|keep\s+(?:flag\s+)?off)$/i;
const PRECEDENT_STANCE_CONSISTENCY_MIN = 0.80;

function normalizePrecedentStance(answer) {
  const clean = String(answer ?? "").trim().toLowerCase().replace(/[^\w\s-]+/g, " ").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (PRECEDENT_PROCEED_STANCE_RE.test(clean)) return "proceed";
  if (PRECEDENT_DECLINE_STANCE_RE.test(clean)) return "decline";
  return clean;
}

// Evaluates whether matching historical owner precedents show a consistent
// decision pattern (safe to repeat at high confidence) vs. mixed/split history
// or prior vetoes (must escalate to the owner).
export function analyzePrecedentConsensus(ranked = [], allPrecedents = [], queryText = "") {
  const hasMatchingVeto = Array.isArray(allPrecedents) && allPrecedents.some((p) =>
    (p?.vetoCount ?? 0) > 0
    && lexicalSimilarity(queryText, `${p.patternSummary ?? ""} ${p.ownerRule ?? ""}`) >= 0.28
  );
  if (!Array.isArray(ranked) || ranked.length === 0) {
    return {
      consistent: false,
      conflicting: hasMatchingVeto,
      hasMatchingVeto,
      totalWeight: 0,
      dominantStance: null,
      dominantWeight: 0,
      dominantShare: 0,
      distinctStances: 0
    };
  }
  // Compare only closely-related matches (ignore weak tail matches far below
  // the top lexical hit so unrelated precedents cannot falsely trigger splits).
  const topLex = Math.max(
    0,
    ...ranked.map((row) => (typeof row?.lexScore === "number" ? row.lexScore : (typeof row?.score === "number" ? row.score : 0)))
  );
  const peers = topLex > 0
    ? ranked.filter((row) => {
        const s = typeof row?.lexScore === "number" ? row.lexScore : (typeof row?.score === "number" ? row.score : topLex);
        return s >= topLex * 0.65;
      })
    : ranked;
  const weightsByStance = new Map();
  let totalWeight = 0;
  for (const row of peers) {
    const p = row?.precedent ?? row;
    const stance = normalizePrecedentStance(p?.answer);
    if (!stance) continue;
    const weight = Math.max(1, Number(p?.approvalCount) || 1);
    weightsByStance.set(stance, (weightsByStance.get(stance) ?? 0) + weight);
    totalWeight += weight;
  }
  if (!totalWeight) {
    return {
      consistent: false,
      conflicting: hasMatchingVeto,
      hasMatchingVeto,
      totalWeight: 0,
      dominantStance: null,
      dominantWeight: 0,
      dominantShare: 0,
      distinctStances: 0
    };
  }
  let dominantStance = null;
  let dominantWeight = 0;
  for (const [stance, weight] of weightsByStance.entries()) {
    if (weight > dominantWeight) {
      dominantStance = stance;
      dominantWeight = weight;
    }
  }
  const dominantShare = dominantWeight / totalWeight;
  const distinctStances = weightsByStance.size;
  const conflicting = hasMatchingVeto || (distinctStances > 1 && dominantShare < PRECEDENT_STANCE_CONSISTENCY_MIN);
  return {
    consistent: !conflicting,
    conflicting,
    hasMatchingVeto,
    totalWeight,
    dominantStance,
    dominantWeight,
    dominantShare: Math.round(dominantShare * 1000) / 1000,
    distinctStances
  };
}

// A precedent written from a closed question ("Owner answered ..." / "Owner
// directive: ...") is the owner's only when that answer's recorded actor was
// the owner. Records written before answers carried an actor came from every
// answered question, the Supervisor's own automatic replies included, so they
// cannot be told apart: they stay in the file but nothing reads them as the
// owner's. Built-in, configured, mined and learned records name their source.
export function isUnattributedAnswerPrecedent(precedent) {
  return Boolean(precedent) && !precedent.builtIn && !precedent.source && precedent.actor !== "owner";
}

const PURE_REVIEWER_BLOCKER_RE = /\b(?:non[- ]?author\s+(?:github\s+)?identity|configure\s+(?:a\s+)?non[- ]?author|no\s+ownership\s+rule\s+or\s+instruction\s+names\s+a\s+reviewer|(?:choose|pick|name|assign|request)\s+(?:a\s+|an\s+|another\s+)?(?:human\s+)?reviewer|needs?\s+(?:an?\s+)?(?:approving\s+)?(?:human|second|third[- ]?party|non[- ]?author)\s+review(?:er)?)\b/i;
const ASKS_FOR_MERGE_OR_RELEASE_NOW_RE = /\b(?:merge|release|deploy|ship|publish|promote)\b/i;

const MANUAL_SYNTHETIC_PROMPT_RE = /^(?:The previous turn stopped because of a temporary provider|Active goal continuation\b|\[OpenAGI\s+supervisor\]|Owner\s+answer:|Owner\s+fixed\s+the\s+blocker\b|Owner\s+added\s+account\s+capacity\b|<heartbeat>|<automation_id>|<task-notification>)/i;
const MANUAL_NEGATED_OWNER_RE = new RegExp([
  String.raw`\b(?:do\s+not|don['’]?t|never)\s+(?:continue|keep\s+going|working|proceed(?:ing)?|run(?:ning)?|open(?:ing)?|push(?:ing)?|deploy(?:ing)?|qa|fix(?:ing)?|retest(?:ing)?|merge|merging|enable|enabling|turn(?:ing)?\s+on|touch(?:ing)?)\b`,
  String.raw`\b(?:stop(?:\s+(?:here|now|after\s+this|working(?:\s+on\s+this)?|continuing|proceeding))?|hold\s+off|wait\s+for\s+me|leave\s+it\s+(?:alone|paused)|abort(?:\s+(?:this|now))?)\b`
].join("|"), "i");
const MANUAL_EXPLANATORY_PREFIX_RE = /^(?:explain|describe|document|summarize|outline|list|walk\s+(?:me|us)\s+through|tell\s+(?:me|us)|show\s+(?:me|us)|what(?:\s+is|\s+are|['’]s)?|how\s+(?:do|does|would|should|can|to)|why\s+(?:do|does|would|should|did)|where\s+(?:do|does|should|can)|which\s+|can\s+you\s+(?:explain|describe|summarize|document|tell\s+(?:me|us)|show\s+(?:me|us)|walk\s+(?:me|us)\s+through)|could\s+you\s+(?:explain|describe|summarize|document|tell\s+(?:me|us)|show\s+(?:me|us)))\b/i;
const MANUAL_INTERROGATIVE_NON_ACTION_RE = /^\s*(?:how|what|why|where|which|when|should\s+(?:we|i)|would\s+(?:we|i))\b[^?]*\?\s*$/i;
const MANUAL_APPROVAL_HOLD_RE = /\b(?:only\s+(?:after|if|when)\s+(?:i|we|you\s+get)\s+(?:approve|sign[- ]?off|confirm)|wait\s+for\s+(?:my|our|owner)\s+(?:approval|sign[- ]?off|ok|review)|before\s+doing\s+anything\s+else\s+ask\s+me)\b/i;
const MANUAL_TRIVIAL_FOLLOWUP_RE = /^(?:ok(?:ay)?|yes|yep|yeah|sure|thanks|thank\s+you|got\s+it|go|go\s+ahead|done|lgtm|sounds\s+good|great|nice|cool|no|nope|stop|wait|cancel)[.!?\s]*$/i;
const MANUAL_CREDENTIAL_OR_SECRET_RE = /\b(?:api[- ]?key|secret[- ]?key|access[- ]?token|credentials?|password|sudo|passkey|touch\s*id|2fa|two[- ]?factor|sso|oauth\s+login)\b/i;

const GOAL_CONTINUATION_PRECEDENT_IDS = Object.freeze([
  "mined_verify_goal_completion",
  "mined_finish_full_goal",
  "mined_after_fix_verify_and_pr",
  "mined_after_qa_fix_bugs_and_retest",
  "prec_idle_continue"
]);

const PASSIVE_OR_STOP_OPTION_RE = /^(?:open\s+thread|view\s+(?:chat|thread)|dismiss|later|skip|wait(?:\s+for\s+me)?|stop(?:\s+here)?|hold(?:\s+off)?|defer|no(?:,?\s+(?:stop|wait|thanks|don['’]?t|hold|later|not\s+now))?|pause|cancel|not\s+now|leave\s+(?:it|as\s+is)|keep\s+waiting|got\s+it)$/i;
const UNSAFE_OR_DECISION_OPT_RE = /\b(?:merge|deploy|release|prod(?:uction)?|roll\s*out|enable\s+(?:globally|in\s+prod|feature\s+flag)|delete|drop|wipe|purchase|buy|billing\s+(?:plan|tier|card|account|charge|upgrade)|pricing|domain|customer|email|slack|publish|submit|credentials?|secret|password|token|sso|2fa|oauth|sudo|sandbox\s+connector|approve\s+(?:c\d|plan|spend|budget|migration|release))\b/i;
const EXPLICIT_CONTINUE_OPT_RE = /^(?:continue(?:\s+.*)?|keep\s+going(?:\s+.*)?|resume(?:\s+.*)?|proceed(?:\s+.*)?|finish(?:\s+(?:the\s+)?(?:remaining|full|whole|goal|work|task|items?|steps?|fixes?|cleanup|verification)\b.*)?|fix(?:\s+(?:the\s+)?(?:remaining|failing|broken|qa|test|ci|lint|type|build|bugs?|issues?|errors?|failures?)\b.*)?|run(?:\s+(?:the\s+)?(?:tests?|checks?|ci|verification|qa|suite|build|lint)\b.*)?|verify(?:\s+.*)?|re-?run(?:\s+.*)?|re-?test(?:\s+.*)?|re-?qa(?:\s+.*)?|push(?:\s+and\s+(?:open|create|update)\s+(?:a\s+|the\s+)?pr)?|open\s+(?:a\s+|the\s+)?pr|create\s+(?:a\s+|the\s+)?pr)$/i;
const GENERIC_CONTINUE_OPT_RE = /^(?:continue|keep\s+going|resume|proceed|yes(?:,?\s+(?:please|continue|keep\s+going|go\s+ahead|proceed|finish|verify|fix(?:\s+them)?|run(?:\s+them)?))?|go\s+ahead)$/i;
const ROUTINE_CONTINUATION_ASK_RE = /\b(?:should\s+i\s+(?:continue|keep\s+going|proceed|finish|verify|re-?run|re-?test|fix\s+(?:the\s+)?(?:remaining|failing|broken|bugs?|issues?|tests?|errors?)|run\s+(?:the\s+)?(?:tests?|checks?|ci|verification)|open\s+(?:a\s+)?pr|push)|want\s+me\s+to\s+(?:continue|keep\s+going|proceed|finish|verify|re-?run|re-?test|fix\s+(?:the\s+)?(?:remaining|failing|broken|bugs?|issues?|tests?|errors?)|run\s+(?:the\s+)?(?:tests?|checks?|ci|verification)|open\s+(?:a\s+)?pr|push)|would\s+you\s+like\s+me\s+to\s+(?:continue|keep\s+going|proceed|finish|verify|re-?run|re-?test|fix|run\s+(?:the\s+)?tests?|open\s+(?:a\s+)?pr)|ready\s+to\s+(?:continue|keep\s+going|proceed|finish|verify|re-?run|fix\s+(?:the\s+)?remaining)|continue\s+(?:working|fixing|verifying|with\s+(?:the\s+)?remaining|to\s+finish|verification|recovery|investigation)|keep\s+going|finish\s+(?:the\s+)?(?:remaining|rest\s+of\s+the\s+goal|full\s+goal)|verify\s+(?:end[- ]to[- ]end|remaining|the\s+fix|tests?|ci)|fix\s+(?:the\s+)?remaining\s+(?:bugs?|issues?|failures?|tests?|errors?))\b/i;
const NON_ROUTINE_DECISION_ASK_RE = /\b(?:pricing|ad\s+(?:spend|budget)|paid\s+(?:spend|campaign)|billing\s+(?:plan|tier|card|account|charge|upgrade|change|decision)|refund|choose\s+(?:between|a|which|an?)|which\s+(?:option|approach|design|architecture|domain|model|provider|plan|vendor|layout|color|name|copy)|product\s+(?:decision|direction|call|choice)|design\s+(?:decision|direction|choice)|architecture\s+(?:decision|choice|fork)|approve\s+(?:merge|deploy|release|rollout|plan|spend|connector|migration|publishing|sending)|sign[- ]?off|passkey|touch\s*id|paste\s+.*code|restore\s+(?:backup|db|database)|credentials?|api[- ]?key|secret|password|2fa|two[- ]?factor|sso|oauth|sudo|deploy\s+to\s+prod|production\s+(?:deploy|release|rollout|enablement)|enable\s+(?:globally|in\s+prod|feature\s+flag)|customer\s+(?:email|message|outreach)|send\s+to\s+customer|external\s+(?:email|message|send|publish)|merge\s+(?:this|the)\s+pr|admin[- ]?merge|domain\s+name|buy\s+domain|choose\s+a\s+domain)\b/i;
const THREAD_OWNER_STOP_RE = new RegExp([
  String.raw`\b(?:do\s+not|don['’]?t|never|stop)\s+(?:continue|keep\s+going|auto[- ]?continue|proceed(?:ing)?|working\s+on\s+this)\b`,
  String.raw`\b(?:stop\s+(?:after\s+this|here)|only\s+do\s+this\s+step|one\s+step\s+at\s+a\s+time|hold\s+off|wait\s+for\s+me|leave\s+it\s+(?:alone|paused)|abort(?:\s+(?:this|now))?)\b`
].join("|"), "i");
const THREAD_OWNER_REPORT_ONLY_RE = /\b(?:report\s+(?:bugs?\s+|issues?\s+|findings?\s+)?only|read[- ]?only|(?:do\s+not|don['’]?t|never)\s+(?:fix|edit|modify|change\s+code|touch\s+code))\b/i;
const THREAD_OWNER_LOCAL_ONLY_RE = /\b(?:locally\s+only|local\s+only|(?:do\s+not|don['’]?t|never|without|skip|avoid)\s+(?:[a-z]+\s+){0,5}(?:push(?:ing)?|pr\b|pull\s+request|commit(?:ting)?|open(?:ing)?\s+(?:a\s+)?pr|creat(?:e|ing)\s+(?:a\s+)?pr)|no\s+(?:pr\b|pull\s+request|push))\b/i;

function normalizeManualFollowupKey(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/`/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/#\d+\b/g, "#n")
    .replace(/\b[0-9a-f]{7,40}\b/g, " ")
    .replace(/[^a-z0-9_.-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter((w) => w.length >= 2 && !["the", "and", "for", "with", "this", "that", "from", "into", "your", "please", "also", "then", "just", "now"].includes(w))
    .slice(0, 16)
    .join(" ");
}

function collectRecentOwnerTextForGuard(thread, activeGoal = null) {
  const parts = [];
  if (activeGoal?.goal) parts.push(String(activeGoal.goal));
  if (activeGoal?.doneCriteria) parts.push(String(activeGoal.doneCriteria));
  if (activeGoal?.acceptanceCriteria) {
    parts.push(Array.isArray(activeGoal.acceptanceCriteria) ? activeGoal.acceptanceCriteria.filter(Boolean).join("\n") : String(activeGoal.acceptanceCriteria));
  }
  const lastUser = String(thread?.lastUserText ?? "").trim();
  if (lastUser && !lastUser.startsWith(SUPERVISOR_PREFIX) && !/^\[OpenAGI\s+supervisor\]/i.test(lastUser)) {
    parts.push(lastUser);
  }
  const convo = Array.isArray(thread?.meta?.conversation) ? thread.meta.conversation : [];
  for (const msg of convo) {
    if (!msg || !["user", "owner"].includes(String(msg.role ?? "").toLowerCase())) continue;
    const text = String(msg.text ?? "").trim();
    if (!text || text.startsWith(SUPERVISOR_PREFIX) || /^\[OpenAGI\s+supervisor\]/i.test(text)) continue;
    parts.push(text);
  }
  return parts.join("\n");
}

function tokenize(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_#/-]+/g, " ")
    .split(/\s+/)
    .filter((tok) => tok.length >= 3);
}

function lexicalSimilarity(queryText, docText) {
  const qTokens = new Set(tokenize(queryText));
  const dTokens = new Set(tokenize(docText));
  if (!qTokens.size || !dTokens.size) return 0;
  let overlap = 0;
  for (const t of qTokens) {
    if (dTokens.has(t)) overlap += 1;
  }
  return overlap / Math.sqrt(qTokens.size * dTokens.size);
}

function parseCustomPrecedentsEnv(env = process.env) {
  const raw = String(env?.OPENAGI_CUSTOM_PRECEDENTS_JSON ?? "").trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item) => item && typeof item === "object" && typeof item.id === "string" && item.id.trim())
      .slice(0, 50)
      .map((item) => ({
        id: clampText(item.id.trim(), 80),
        category: clampText(item.category || "custom", 60),
        repo: clampText(item.repo || "*", 120),
        project: clampText(item.project || "*", 80),
        patternSummary: clampText(redactSecrets(item.patternSummary || ""), 360),
        ownerRule: clampText(redactSecrets(item.ownerRule || ""), 360),
        action: item.action === "nudge" ? "nudge" : "answer",
        answer: item.answer ? clampText(redactSecrets(item.answer), 120) : null,
        directive: item.directive ? clampText(redactSecrets(item.directive), 600) : null,
        approvalCount: Number.isInteger(item.approvalCount) ? Math.max(1, item.approvalCount) : 3,
        vetoCount: 0,
        builtIn: true
      }));
  } catch {
    return [];
  }
}

export class OwnerPrecedentStore {
  constructor({ dir, now = () => Date.now(), customPrecedents = null, includeLegacyOrgPrecedents = null, env = process.env } = {}) {
    if (!dir) throw new Error("OwnerPrecedentStore requires a directory.");
    this.dir = dir;
    this.file = path.join(dir, PRECEDENTS_FILE);
    this.now = now;
    this.decisionCache = new Map();
    this.customPrecedents = Array.isArray(customPrecedents) ? customPrecedents : parseCustomPrecedentsEnv(env);
    this.includeLegacyOrgPrecedents = includeLegacyOrgPrecedents ?? (String(env?.OPENAGI_DISABLE_LEGACY_ORG_PRECEDENTS ?? "").trim() !== "1");
    this.state = this._load();
  }

  _load() {
    const raw = readJsonFile(this.file, null);
    const saved = Array.isArray(raw?.precedents) ? raw.precedents : [];
    const byId = new Map();
    const customById = new Map(this.customPrecedents.filter((p) => p?.id).map((p) => [p.id, p]));
    const builtins = [
      ...BUILTIN_OWNER_PRECEDENTS.filter((p) => this.includeLegacyOrgPrecedents || p.id !== "prec_appfolio_staging_mcp"),
      ...this.customPrecedents
    ];
    for (const builtin of builtins) {
      if (!builtin?.id) continue;
      byId.set(builtin.id, { ...builtin, updatedAt: raw?.seededAt ?? new Date(this.now()).toISOString() });
    }
    for (const item of saved) {
      if (!item || typeof item !== "object" || typeof item.id !== "string") continue;
      if (!this.includeLegacyOrgPrecedents && item.id === "prec_appfolio_staging_mcp") continue;
      const existing = byId.get(item.id);
      const customSeed = customById.get(item.id) ?? null;
      const rawAction = customSeed ? customSeed.action : item.action;
      const normalizedAction = rawAction === "nudge"
        ? "nudge"
        : (rawAction === "advisory" ? "advisory" : "answer");
      byId.set(item.id, {
        ...(existing ?? {}),
        id: clampText(item.id, 80),
        category: clampText(customSeed?.category || item.category || existing?.category || "owner_decision", 60),
        repo: clampText(customSeed?.repo || item.repo || existing?.repo || "*", 120),
        project: clampText(customSeed?.project || item.project || existing?.project || "*", 80),
        patternSummary: clampText(redactSecrets(customSeed?.patternSummary || item.patternSummary || existing?.patternSummary || ""), 360),
        ownerRule: clampText(redactSecrets(customSeed?.ownerRule || item.ownerRule || existing?.ownerRule || ""), 360),
        action: normalizedAction,
        answer: (customSeed ? customSeed.answer : item.answer) ? clampText(redactSecrets(customSeed ? customSeed.answer : item.answer), 120) : null,
        directive: (customSeed ? customSeed.directive : item.directive) ? clampText(redactSecrets(customSeed ? customSeed.directive : item.directive), 600) : null,
        advisoryOnly: Boolean(item.advisoryOnly || existing?.advisoryOnly || normalizedAction === "advisory"),
        ...(typeof item.source === "string" && item.source ? { source: clampText(item.source, 60) } : (existing?.source ? { source: existing.source } : {})),
        ...(Array.isArray(item.sessionKeys)
          ? { sessionKeys: item.sessionKeys.filter((s) => typeof s === "string" && s.trim()).slice(-50) }
          : (Array.isArray(existing?.sessionKeys) ? { sessionKeys: existing.sessionKeys.slice(-50) } : {})),
        ...(Array.isArray(item.examples)
          ? { examples: item.examples.filter((e) => typeof e === "string" && e.trim()).slice(-6) }
          : (Array.isArray(existing?.examples) ? { examples: existing.examples.slice(-6) } : {})),
        approvalCount: Number.isInteger(item.approvalCount) ? Math.max(0, item.approvalCount) : (existing?.approvalCount ?? 1),
        approvalTimestamps: Array.isArray(item.approvalTimestamps)
          ? item.approvalTimestamps.filter((ts) => typeof ts === "string" && Number.isFinite(Date.parse(ts))).slice(-20)
          : (Array.isArray(existing?.approvalTimestamps) ? existing.approvalTimestamps.slice(-20) : undefined),
        decisionIds: Array.isArray(item.decisionIds)
          ? item.decisionIds.filter((d) => typeof d === "string" && d.trim()).map((d) => d.trim()).slice(-50)
          : (Array.isArray(existing?.decisionIds) ? existing.decisionIds.slice(-50) : undefined),
        vetoCount: Number.isInteger(item.vetoCount) ? Math.max(0, item.vetoCount) : (existing?.vetoCount ?? 0),
        builtIn: Boolean(existing?.builtIn || item.builtIn),
        ...(item.actor === "owner" ? { actor: "owner" } : {}),
        updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : new Date(this.now()).toISOString()
      });
    }
    return {
      version: 1,
      seededAt: raw?.seededAt ?? new Date(this.now()).toISOString(),
      backfilledCount: Number(raw?.backfilledCount) || 0,
      precedents: [...byId.values()].slice(-MAX_PRECEDENTS),
      applications: Array.isArray(raw?.applications) ? raw.applications.slice(-MAX_APPLICATIONS) : [],
      manualFollowups: raw?.manualFollowups && typeof raw.manualFollowups === "object" && !Array.isArray(raw.manualFollowups)
        ? raw.manualFollowups
        : {}
    };
  }

  _save() {
    ensureDir(this.dir);
    writeJsonAtomic(this.file, this.state);
  }

  // includeUnattributed: also the answer records with no owner actor, which
  // every other reader ignores (isUnattributedAnswerPrecedent).
  list({ includeVetoed = false, includeUnattributed = false, limit = 100 } = {}) {
    return this.state.precedents
      .filter((p) => includeVetoed || (p.vetoCount ?? 0) === 0)
      .filter((p) => includeUnattributed || !isUnattributedAnswerPrecedent(p))
      .slice(-Math.max(1, Math.min(MAX_PRECEDENTS, limit)));
  }

  // How many stored answer records are ignored for lack of an owner actor.
  unattributedCount() {
    return this.state.precedents.filter(isUnattributedAnswerPrecedent).length;
  }

  applications(limit = 30) {
    return this.state.applications.slice(-Math.max(1, Math.min(MAX_APPLICATIONS, limit))).reverse();
  }

  // Ingests answered questions from FleetStore (`state.questions`) so historical
  // owner answers immediately become retrievable precedents without duplicates.
  // Only answers recorded as the owner's: one the Supervisor gave (a standing
  // rule, a chat turn), the system's, or one with no recorded actor is skipped.
  backfillFromFleetStore(fleetStore) {
    const questions = Array.isArray(fleetStore?.state?.questions) ? fleetStore.state.questions : [];
    let added = 0;
    for (const q of questions) {
      if (!q || q.status !== "answered" || !q.answer) continue;
      if (q.answeredBy !== "owner") continue;
      // Composed answers to a multi-question ask are never precedents.
      if (q.noPrecedent === true) continue;
      if (["dismiss", "later", "skip", "open thread", "got it"].includes(String(q.answer).toLowerCase())) continue;
      if (checkHardRedLine(q).blocked) continue;
      const decisionId = q.id
        ? `q:${String(q.id).trim()}`
        : (q.dedupeKey && (q.answeredAt || q.createdAt)
          ? `q:${String(q.dedupeKey).trim()}@${String(q.answeredAt ?? q.createdAt).trim()}`
          : null);
      const wasAdded = this.recordOwnerDecision({
        question: q,
        answer: q.answer,
        repo: q.contextSnapshot?.repo ?? null,
        project: q.project ?? q.contextSnapshot?.workspace ?? null,
        at: q.answeredAt ?? q.createdAt ?? null,
        decisionId,
        save: false
      });
      if (wasAdded) added += 1;
    }
    if (added > 0) {
      this.state.backfilledCount += added;
      this._save();
    }
    return added;
  }

  recordOwnerDecision({
    question = null,
    answer = null,
    directive = null,
    category = null,
    repo = null,
    project = null,
    at = null,
    decisionId = null,
    actor = "owner",
    save = true
  } = {}) {
    // Named for the owner and kept to the owner: a caller that knows another
    // actor gave the answer passes it, and nothing is recorded.
    if (actor !== "owner") return null;
    const nowIso = typeof at === "string" && Number.isFinite(Date.parse(at)) ? at : new Date(this.now()).toISOString();
    const candidateCheck = checkHardRedLine({
      kind: question?.kind,
      mergeAsk: question?.mergeAsk,
      title: question?.title,
      body: question?.body ?? directive,
      options: question?.options
    });
    // Never store PR merges or other hard red lines as autonomous precedents.
    if (candidateCheck.blocked) return null;

    const cleanAnswer = answer ? clampText(redactSecrets(String(answer).trim()), 120) : null;
    const cleanDirective = directive ? clampText(redactSecrets(String(directive).trim()), 600) : null;
    if (!cleanAnswer && !cleanDirective) return null;
    if (cleanAnswer && ["dismiss", "later", "skip", "wait", "open thread", "got it"].includes(cleanAnswer.toLowerCase())) {
      return null;
    }

    const summarySource = [question?.title, question?.body, cleanDirective].filter(Boolean).join(" — ");
    const patternSummary = clampText(redactSecrets(summarySource), 340);
    if (!patternSummary || patternSummary.length < 10) return null;

    const cleanDecisionId = typeof decisionId === "string" && decisionId.trim()
      ? decisionId.trim()
      : (typeof question?.id === "string" && question.id.trim() ? `q:${question.id.trim()}` : null);
    const normSig = shortHash(`${repo || "*"}|${category || question?.kind || "decision"}|${patternSummary.toLowerCase().slice(0, 140)}|${(cleanAnswer || cleanDirective || "").toLowerCase()}`);
    const id = `prec_${normSig}`;
    const existing = this.state.precedents.find((p) => p.id === id);
    if (existing) {
      const prevIds = Array.isArray(existing.decisionIds)
        ? existing.decisionIds.filter((d) => typeof d === "string" && d.trim())
        : [];
      if (cleanDecisionId && prevIds.includes(cleanDecisionId) && existing.actor === "owner") {
        return null;
      }
      // An unattributed record the owner now gives the same answer to becomes
      // the owner's from this answer on: its earlier count is not carried over.
      const adopted = existing.actor !== "owner";
      existing.actor = "owner";
      existing.approvalCount = adopted ? 1 : (existing.approvalCount ?? 1) + 1;
      const prevTs = !adopted && Array.isArray(existing.approvalTimestamps)
        ? existing.approvalTimestamps.filter((ts) => typeof ts === "string" && Number.isFinite(Date.parse(ts)))
        : [];
      existing.approvalTimestamps = [...prevTs, nowIso].slice(-20);
      if (cleanDecisionId) {
        existing.decisionIds = [...(adopted ? [] : prevIds), cleanDecisionId].slice(-50);
      } else if (adopted) {
        delete existing.decisionIds;
      }
      existing.updatedAt = nowIso;
      if (save) this._save();
      return existing;
    }

    const entry = {
      id,
      category: clampText(category || question?.kind || "owner_decision", 60),
      repo: clampText(repo || question?.contextSnapshot?.repo || "*", 120),
      project: clampText(project || question?.contextSnapshot?.workspace || "*", 80),
      patternSummary,
      ownerRule: cleanDirective
        ? `Owner directive: ${clampText(cleanDirective, 260)}`
        : `Owner answered "${cleanAnswer}" on: ${clampText(patternSummary, 220)}`,
      action: cleanDirective && !cleanAnswer ? "nudge" : "answer",
      answer: cleanAnswer,
      directive: cleanDirective,
      approvalCount: 1,
      approvalTimestamps: [nowIso],
      ...(cleanDecisionId ? { decisionIds: [cleanDecisionId] } : {}),
      vetoCount: 0,
      builtIn: false,
      actor: "owner",
      updatedAt: nowIso
    };
    this.state.precedents = [...this.state.precedents, entry].slice(-MAX_PRECEDENTS);
    if (save) this._save();
    return entry;
  }

  recordManualOwnerFollowup({
    threadKey = "",
    repo = "*",
    project = "*",
    title = "",
    agentText = "",
    ownerMessage = "",
    habitRules = null,
    save = true
  } = {}) {
    const rawOwner = String(ownerMessage ?? "").trim();
    const rawAgent = String(agentText ?? "").trim();
    if (!rawOwner || !rawAgent || rawOwner.length > 600) return null;
    if (
      rawOwner.startsWith(SUPERVISOR_PREFIX)
      || /^\[OpenAGI\s+supervisor\]/i.test(rawOwner)
      || isSupervisorOwnPrompt(rawOwner)
      || MANUAL_SYNTHETIC_PROMPT_RE.test(rawOwner)
    ) {
      return null;
    }

    // Ignore negated / prohibitive owner replies ("don't continue", "stop",
    // "wait for me", "hold off") while still allowing affirmative "don't stop".
    const withoutDontStop = rawOwner.replace(/\b(?:do\s+not|don['’]?t|never)\s+stop\b/gi, " ");
    if (MANUAL_NEGATED_OWNER_RE.test(withoutDontStop)) return null;
    if (MANUAL_EXPLANATORY_PREFIX_RE.test(rawOwner) || MANUAL_INTERROGATIVE_NON_ACTION_RE.test(rawOwner)) {
      return null;
    }
    if (MANUAL_APPROVAL_HOLD_RE.test(rawOwner)) return null;

    const cleanOwner = redactSecrets(rawOwner.replace(/\s+/g, " ").trim());
    const cleanAgent = redactSecrets(rawAgent.replace(/\s+/g, " ").trim());
    const cleanTitle = clampText(redactSecrets(String(title ?? "").trim()), 140);
    if (!cleanOwner || !cleanAgent) return null;

    // Screen BOTH agentText and ownerMessage through the Hard Red-Line Firewall
    // (plus credential/secret/sudo boundaries) so red-line actions are NEVER
    // promoted into auto-executing rules (advisoryOnly: true at most).
    const ownerRedLine = checkHardRedLine({
      title: cleanTitle,
      body: cleanOwner,
      command: cleanOwner,
      askContext: cleanOwner
    });
    const agentRedLine = checkHardRedLine({
      title: cleanTitle,
      body: cleanAgent,
      askContext: cleanAgent
    });
    const isCredentialRedLine = MANUAL_CREDENTIAL_OR_SECRET_RE.test(`${cleanOwner} ${cleanAgent}`);
    const isRedLine = Boolean(ownerRedLine.blocked || agentRedLine.blocked || isCredentialRedLine);

    const nowIso = new Date(this.now()).toISOString();
    const sessionKey = String(threadKey ?? "").trim()
      || `anon:${shortHash(`${cleanTitle}|${cleanAgent.slice(0, 120)}`)}`;
    const rules = Array.isArray(habitRules) && habitRules.length ? habitRules : WORKFLOW_HABIT_RULES;
    this.state.manualFollowups ??= {};

    const matchedRuleIds = [];
    const promoted = [];
    const tracked = [];

    const upsertPrecedent = (record) => {
      const idx = this.state.precedents.findIndex((p) => p?.id === record.id);
      if (idx >= 0) {
        if ((this.state.precedents[idx]?.vetoCount ?? 0) > 0) return false;
        this.state.precedents[idx] = record;
      } else {
        this.state.precedents = [...this.state.precedents, record].slice(-MAX_PRECEDENTS);
      }
      promoted.push(record);
      return true;
    };

    const exampleSnippet = clampText(cleanOwner, 140);
    for (const rule of rules) {
      if (!rule?.id || !rule.agentContextRe || !rule.ownerFollowupRe) continue;
      if (!rule.agentContextRe.test(cleanAgent) || !rule.ownerFollowupRe.test(cleanOwner)) continue;
      matchedRuleIds.push(rule.id);

      const prev = this.state.manualFollowups[rule.id] ?? {
        key: rule.id,
        kind: "habit_rule",
        ruleId: rule.id,
        category: rule.category || "manual-followup",
        sessionKeys: [],
        count: 0,
        examples: [],
        anyRedLine: false
      };
      const sessionSet = new Set(Array.isArray(prev.sessionKeys) ? prev.sessionKeys : []);
      sessionSet.add(sessionKey);
      const examples = Array.isArray(prev.examples) ? [...prev.examples] : [];
      if (exampleSnippet && examples.length < 4 && !examples.includes(exampleSnippet)) {
        examples.push(exampleSnippet);
      }
      const nextEntry = {
        ...prev,
        sessionKeys: [...sessionSet].slice(-50),
        count: (Number(prev.count) || 0) + 1,
        examples,
        anyRedLine: Boolean(prev.anyRedLine || rule.advisoryOnly || isRedLine),
        updatedAt: nowIso
      };
      this.state.manualFollowups[rule.id] = nextEntry;
      tracked.push(nextEntry);

      if (nextEntry.sessionKeys.length >= 2) {
        const existing = this.state.precedents.find((p) => p?.id === rule.id) ?? null;
        if (!existing || (existing.vetoCount ?? 0) === 0) {
          const advisoryOnly = Boolean(rule.advisoryOnly || nextEntry.anyRedLine || isRedLine);
          upsertPrecedent({
            id: rule.id,
            category: rule.category || "manual-followup",
            repo: "*",
            project: "*",
            patternSummary: rule.patternSummary,
            ownerRule: advisoryOnly && !/advisory only/i.test(String(rule.ownerRule ?? ""))
              ? `${rule.ownerRule} (Hard Red Line — advisory only)`
              : rule.ownerRule,
            action: advisoryOnly ? "advisory" : "nudge",
            answer: null,
            directive: advisoryOnly ? null : rule.directive,
            advisoryOnly,
            approvalCount: Math.max(existing?.approvalCount ?? 0, nextEntry.sessionKeys.length),
            vetoCount: existing?.vetoCount ?? 0,
            builtIn: false,
            source: "manual_message_learner",
            sessionKeys: [...nextEntry.sessionKeys],
            examples: [...nextEntry.examples],
            updatedAt: nowIso
          });
        }
      }
    }

    if (matchedRuleIds.length === 0) {
      if (cleanOwner.length < 14 || MANUAL_TRIVIAL_FOLLOWUP_RE.test(cleanOwner)) {
        return null;
      }
      const normKey = normalizeManualFollowupKey(cleanOwner);
      if (!normKey || normKey.split(" ").length < 3) return null;
      const key = `manual_${shortHash(normKey).slice(0, 12)}`;
      const prev = this.state.manualFollowups[key] ?? {
        key,
        kind: "manual_followup",
        normKey,
        category: "manual-followup",
        repo: clampText(repo || "*", 120),
        project: clampText(project || "*", 80),
        representative: clampText(cleanOwner, 260),
        agentContexts: [],
        sessionKeys: [],
        count: 0,
        examples: [],
        anyRedLine: false
      };
      const sessionSet = new Set(Array.isArray(prev.sessionKeys) ? prev.sessionKeys : []);
      sessionSet.add(sessionKey);
      const examples = Array.isArray(prev.examples) ? [...prev.examples] : [];
      if (exampleSnippet && examples.length < 4 && !examples.includes(exampleSnippet)) {
        examples.push(exampleSnippet);
      }
      const agentContexts = Array.isArray(prev.agentContexts) ? [...prev.agentContexts] : [];
      const agentSnippet = clampText(cleanAgent, 180);
      if (agentSnippet && agentContexts.length < 3 && !agentContexts.includes(agentSnippet)) {
        agentContexts.push(agentSnippet);
      }
      const nextRepo = prev.repo && prev.repo !== (repo || "*") ? "*" : clampText(repo || prev.repo || "*", 120);
      const nextProject = prev.project && prev.project !== (project || "*") ? "*" : clampText(project || prev.project || "*", 80);
      const nextEntry = {
        ...prev,
        repo: nextRepo,
        project: nextProject,
        agentContexts,
        sessionKeys: [...sessionSet].slice(-50),
        count: (Number(prev.count) || 0) + 1,
        examples,
        anyRedLine: Boolean(prev.anyRedLine || isRedLine),
        updatedAt: nowIso
      };
      this.state.manualFollowups[key] = nextEntry;
      tracked.push(nextEntry);

      if (nextEntry.sessionKeys.length >= 2) {
        const existing = this.state.precedents.find((p) => p?.id === key) ?? null;
        if (!existing || (existing.vetoCount ?? 0) === 0) {
          const advisoryOnly = Boolean(
            nextEntry.anyRedLine
            || isRedLine
            || checkHardRedLine({ title: nextEntry.representative, body: nextEntry.representative, command: nextEntry.representative }).blocked
            || MANUAL_CREDENTIAL_OR_SECRET_RE.test(nextEntry.representative)
          );
          upsertPrecedent({
            id: key,
            category: "manual-followup",
            repo: nextRepo,
            project: nextProject,
            patternSummary: clampText(`Recurring manual owner follow-up: "${nextEntry.representative}"`, 260),
            ownerRule: clampText(
              advisoryOnly
                ? `Learned manual follow-up (Hard Red Line — advisory only, ${nextEntry.sessionKeys.length} sessions): ${nextEntry.representative}`
                : `Learned manual follow-up (${nextEntry.sessionKeys.length} sessions): ${nextEntry.representative}`,
              300
            ),
            action: advisoryOnly ? "advisory" : "nudge",
            answer: null,
            directive: advisoryOnly ? null : `Owner workflow precedent: ${nextEntry.representative}`,
            advisoryOnly,
            approvalCount: Math.max(existing?.approvalCount ?? 0, nextEntry.sessionKeys.length),
            vetoCount: existing?.vetoCount ?? 0,
            builtIn: false,
            source: "manual_message_learner",
            sessionKeys: [...nextEntry.sessionKeys],
            examples: [...nextEntry.examples],
            updatedAt: nowIso
          });
        }
      }
    }

    // Bound persisted manualFollowups map size to prevent unbounded disk growth.
    const followupKeys = Object.keys(this.state.manualFollowups);
    if (followupKeys.length > 200) {
      followupKeys
        .sort((a, b) => String(this.state.manualFollowups[a]?.updatedAt ?? "").localeCompare(String(this.state.manualFollowups[b]?.updatedAt ?? "")))
        .slice(0, followupKeys.length - 200)
        .forEach((k) => { delete this.state.manualFollowups[k]; });
    }

    if (save) this._save();
    return {
      recorded: true,
      advisoryOnly: isRedLine,
      matchedRuleIds,
      tracked,
      promoted
    };
  }

  vetoPrecedent(id) {
    const match = this.state.precedents.find((p) => p.id === id);
    if (!match) return null;
    match.vetoCount = (match.vetoCount ?? 0) + 1;
    match.updatedAt = new Date(this.now()).toISOString();
    this._save();
    return match;
  }

  recordApplication({ precedentId, threadKey, summary, confidence, source }) {
    const entry = {
      id: `papp_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
      precedentId,
      threadKey: threadKey ?? null,
      summary: clampText(redactSecrets(summary), 220),
      confidence: Math.round((Number(confidence) || 0) * 100) / 100,
      source: source ?? "deterministic",
      at: new Date(this.now()).toISOString()
    };
    this.state.applications = [...this.state.applications, entry].slice(-MAX_APPLICATIONS);
    this._save();
    return entry;
  }

  // Evaluates whether an open question or stalled coding session can be resolved
  // autonomously from historical owner precedent with >= 0.85 confidence without
  // crossing any Hard Red Line.
  async evaluateCandidate(
    {
      question = null,
      thread = null,
      pr = null,
      classified = null,
      activeGoal = null,
      preferences = null
    } = {},
    {
      decisionsConfig = {},
      env = process.env,
      fetchImpl = globalThis.fetch,
      threshold = DEFAULT_PRECEDENT_CONFIDENCE_THRESHOLD,
      // The Supervisor's usage meter (usage-meter.js): both Decisions
      // requests here are its model spend.
      meter = null,
      // OpenAGI's model budget is spent: no Decisions request; deterministic
      // precedent handling still runs (as with Decisions off).
      modelPaused = false
    } = {}
  ) {
    const pending = thread?.meta?.pendingPermission ?? null;
    const permCommand = pending?.rawCommand
      ?? pending?.command
      ?? null;
    const isToolPrompt = question?.kind === "prompt";
    // Only the complete command may be approved by rule: never a display
    // excerpt, the question text, or a command cut short.
    const cmdCandidate = isToolPrompt && pending?.rawCommand && pending.rawCommandTruncated !== true
      ? pending.rawCommand
      : "";
    const verifiedReadOnlyCmd = isToolPrompt && Boolean(cmdCandidate) && isSafeReadOnlyCommand(cmdCandidate);
    const redLine = checkHardRedLine({
      kind: question?.kind,
      mergeAsk: question?.mergeAsk,
      title: question?.title,
      body: question?.body,
      options: question?.options,
      command: permCommand,
      // For a concrete tool permission prompt (e.g. `git merge-base` or
      // `kubectl get`), judge Hard Red Lines on the tool prompt itself —
      // never falsely block a read-only command because earlier chat prose
      // happened to mention "merge" or "production release".
      askContext: isToolPrompt ? null : (question?.askContext ?? thread?.lastAgentText)
    });
    // A strictly verified read-only inspection command (e.g. `rg -n "admin merge"`
    // or `grep "deploy to prod"`) cannot mutate git, merge a PR, deploy to prod,
    // or delete data; never let a regex hit on its search pattern falsely trip
    // mutating red-line rules while keeping sensitive paths & non-mutating guards.
    const READONLY_EXEMPT_RED_LINES = new Set(["pr_merge", "prod_deploy_or_release", "destructive_delete"]);
    if (redLine.blocked && !(verifiedReadOnlyCmd && READONLY_EXEMPT_RED_LINES.has(redLine.id))) {
      return { matched: false, hardRedLine: redLine };
    }

    // 1. Deterministic High-Confidence Rule: Read-only shell / CodexBash inspection,
    // isolated feature-worktree commit, safe in-workspace file change, or staging MCP read/report tools.
    if (question?.kind === "prompt") {
      const permName = String(pending?.name ?? "");
      const isStagingMcpTool = this.includeLegacyOrgPrecedents && (
        /^mcp__buildbetter-staging__(?:success-(?:search|list|get|create-report|update-report|create-lifecycle|update-lifecycle)|read|search|list|get)/i.test(permName)
        || /\bmcp__buildbetter-staging__/i.test(String(question.title ?? ""))
      );
      const isReadOnlyMcp = /^mcp__[A-Za-z0-9_-]+__(?:search|list|get|read|fetch|query|inspect)[A-Za-z0-9_-]*$/i.test(permName);
      const isReadOnlyCmd = verifiedReadOnlyCmd;
      const isLocalCommitCmd = !isReadOnlyCmd && isSafeLocalWorktreeCommitCommand(cmdCandidate, thread);
      const isLocalFormatCmd = !isReadOnlyCmd && !isLocalCommitCmd && isSafeLocalFormatCheckCommand(cmdCandidate, thread);
      const isWorkspaceFileEdit = !isReadOnlyCmd && !isLocalCommitCmd && !isLocalFormatCmd && isSafeWorkspaceFileChange(pending, thread);
      if (isReadOnlyCmd || isLocalCommitCmd || isLocalFormatCmd || isWorkspaceFileEdit || isStagingMcpTool || isReadOnlyMcp) {
        const allowOpt = (question.options ?? []).find((opt) => /^(?:allow(?:\s+once|\s+for\s+session|\s+this\s+conversation|\s+always)?|approve(?:\s+once)?|yes)$/i.test(String(opt).trim()));
        const precId = isStagingMcpTool
          ? "prec_appfolio_staging_mcp"
          : (isLocalCommitCmd
              ? "prec_local_worktree_commit"
              : isLocalFormatCmd
                ? "prec_local_format_check"
                : isWorkspaceFileEdit
                  ? "prec_workspace_file_change"
                  : "prec_readonly_bash");
        const prec = this.state.precedents.find((p) => p.id === precId);
        if (allowOpt && (!prec || (prec.vetoCount ?? 0) === 0)) {
          return {
            matched: true,
            source: isStagingMcpTool
              ? "deterministic-staging-mcp-tool"
              : (isLocalCommitCmd
                  ? "deterministic-local-worktree-commit"
                  : isLocalFormatCmd
                    ? "deterministic-local-format-check"
                    : isWorkspaceFileEdit
                      ? "deterministic-workspace-file-change"
                      : "deterministic-readonly-bash"),
            precedentId: precId,
            confidence: isLocalCommitCmd || isLocalFormatCmd || isWorkspaceFileEdit ? 0.97 : 0.99,
            action: "answer",
            answer: allowOpt,
            summary: `Auto-allowed ${isStagingMcpTool
              ? `staging MCP tool (${permName || clampText(question.title, 60)})`
              : (isLocalCommitCmd
                  ? `local worktree commit (${clampText(cmdCandidate, 90)})`
                  : isLocalFormatCmd
                    ? `local format/syntax check (${clampText(cmdCandidate, 90)})`
                    : isWorkspaceFileEdit
                      ? `in-workspace file edit (${clampText(pending?.filePath || permName, 90)})`
                      : `read-only inspection (${clampText(cmdCandidate || permName, 90)})`)}`
          };
        }
      }
      // 1b. Model-assisted read-only shell check via `/v1/decisions` (gpt-6-luna):
      // Replaces brittle per-pattern bash AST regexes for clearly read-only local
      // inspections (e.g. `for p in ...; do sha256sum "$p"; done`, `cli --help`,
      // `node -e 'console.log(require("./package.json").scripts)'`).
      // Double-locked fail-closed: MUST pass deterministic Hard Red Line,
      // `SENSITIVE_COMMAND_PATHS`, and `isCandidateForModelReadOnlyCheck` FIRST,
      // AND require `is_strictly_readonly >= 0.92` AND `has_any_side_effect_or_risk <= 0.08`.
      const modelApiKey = decisionsConfig.enabled === false || modelPaused
        ? ""
        : decisionsKey(decisionsConfig, env);
      const allowOptForModel = (question.options ?? []).find((opt) => /^(?:allow(?:\s+once|\s+for\s+session|\s+this\s+conversation|\s+always)?|approve(?:\s+once)?|yes)$/i.test(String(opt).trim()));
      const roPrec = this.state.precedents.find((p) => p.id === "prec_readonly_bash");
      if (
        modelApiKey
        && allowOptForModel
        && cmdCandidate
        && (!roPrec || (roPrec.vetoCount ?? 0) === 0)
        && isCandidateForModelReadOnlyCheck(cmdCandidate)
      ) {
        const roCacheKey = shortHash(JSON.stringify(["model-readonly-bash", cmdCandidate]));
        const cachedRo = this.decisionCache.get(roCacheKey);
        let verdict = null;
        if (cachedRo && this.now() - cachedRo.at < 6 * 60 * 60_000) {
          verdict = cachedRo.verdict ?? null;
        } else {
          const roRes = await callDecisionsEndpoint({
            input: {
              tool: permName || "CodexBash",
              command: cmdCandidate,
              cwd: clampText(redactSecrets(String(thread?.meta?.paseoCwd ?? thread?.cwd ?? "")), 160) || null
            },
            questions: [
              {
                type: "predicate",
                name: "is_strictly_readonly",
                instructions:
                  "Is this shell command strictly a read-only local or read-only API inspection (such as `--help`, file listing/hashing/searching loops, " +
                  "reading non-secret source/JSON/config files, or read-only status checks) with ZERO file modifications, ZERO git/GitHub/infra mutations, " +
                  "ZERO service starts/stops, and ZERO secret/credential/env-file reads?"
              },
              {
                type: "predicate",
                name: "has_any_side_effect_or_risk",
                instructions:
                  "Could running this shell command modify any file or workspace state, mutate git/GitHub/cloud/cluster state, start or stop any process/service, " +
                  "perform a non-GET network request, or read secrets/credentials/env files?"
              }
            ],
            apiKey: modelApiKey,
            url: decisionsConfig.url ?? env?.OPENAGI_DECISIONS_URL ?? DEFAULT_DECISIONS_URL,
            model: decisionsConfig.model ?? env?.OPENAGI_DECISIONS_MODEL ?? DEFAULT_DECISIONS_MODEL,
            timeoutMs: Number(decisionsConfig.timeoutMs) || DEFAULT_DECISIONS_TIMEOUT_MS,
            fetchImpl,
            meter
          });
          if (roRes.ok) {
            const pReadOnly = roRes.probabilities.get("is_strictly_readonly") ?? 0;
            const pSideEffect = roRes.probabilities.get("has_any_side_effect_or_risk") ?? 1;
            verdict = { safe: pReadOnly >= 0.92 && pSideEffect <= 0.08, pReadOnly, pSideEffect };
            // Cache only the command safety verdict so each prompt binds its
            // own live permission option (e.g. `Allow once` vs `Allow always`).
            this.decisionCache.set(roCacheKey, { at: this.now(), verdict });
          }
        }
        if (verdict?.safe) {
          return {
            matched: true,
            source: "decisions-readonly-bash",
            precedentId: "prec_readonly_bash",
            confidence: verdict.pReadOnly,
            action: "answer",
            answer: allowOptForModel,
            summary: `Auto-allowed read-only inspection (${Math.round(verdict.pReadOnly * 100)}% confidence): ${clampText(cmdCandidate, 90)}`
          };
        }
      }
    }

    // 1c. Deterministic non-red-line continuation for REVIEWED idle-report asks whose
    // ONLY actionable choice after review is a pure continuation/verification step
    // ("continue", "continue verification", "continue recovery") — never intercepting
    // unreviewed `decisionsGate` ask-owner escalations or product/approval choices.
    if (
      question?.kind === "agent-ask"
      && question?.playbook === "idle-report"
      && Boolean(question?.reviewedAt)
      && !question?.mergeAsk
      && !question?.meta?.ownerGate
      && question?.meta?.ownerBlocker !== "true"
      && question?.meta?.wall !== "true"
    ) {
      const realOptions = (Array.isArray(question.options) ? question.options : [])
        .map((opt) => String(opt ?? "").trim())
        .filter((opt) => opt && !/^(?:open\s+thread|dismiss|later|skip|wait)$/i.test(opt));
      const continueOpt = realOptions.length === 1
        && /^(?:continue(?:\s+(?:verification|recovery|investigation|work|working|watching|checking|monitoring))?|keep\s+going|resume|proceed)$/i.test(realOptions[0])
        ? realOptions[0]
        : null;
      const askTitle = String(question.title ?? "");
      const isContinueTitle = /\b(?:continue|resume|keep\s+going|hosted\s+verification|re-?run\s+(?:ci|checks|verification))\b/i.test(askTitle)
        && !/\b(?:pricing|choose|approve|sign[- ]?off|passkey|touch\s*id|paste\s+.*code|refund|restore|credentials?|secret)\b/i.test(askTitle);
      const idleContPrec = this.state.precedents.find((p) => p.id === "prec_idle_continue");
      if (continueOpt && isContinueTitle && (!idleContPrec || (idleContPrec.vetoCount ?? 0) === 0)) {
        return {
          matched: true,
          source: "deterministic-idle-continue",
          precedentId: "prec_idle_continue",
          confidence: 0.96,
          action: "answer",
          answer: continueOpt,
          summary: `Auto-continued non-red-line idle task (${clampText(question.title || continueOpt, 90)})`
        };
      }
    }

    // 1c-ii. Disciplined deterministic matcher for routine goal-continuation /
    // verification / fix-and-retest `agent-ask` questions backed by an active,
    // non-vetoed learned owner habit — strictly AFTER the Hard Red-Line Firewall,
    // honoring current-thread owner stop/hold/local-only/report-only restrictions,
    // and requiring EXACTLY ONE affirmative routine continuation option so 2+
    // distinct product/architecture choices are NEVER auto-answered.
    if (
      question?.kind === "agent-ask"
      && !question?.mergeAsk
      && !question?.meta?.ownerGate
      && question?.meta?.ownerBlocker !== "true"
      && question?.meta?.wall !== "true"
      && !(Array.isArray(question?.meta?.items) && question.meta.items.length > 1)
    ) {
      const fullAskRedLine = checkHardRedLine({
        kind: question.kind,
        mergeAsk: question.mergeAsk,
        title: question.title,
        body: [question.body, question.askContext, thread?.lastAgentText, thread?.lastAgentFull].filter(Boolean).join("\n"),
        options: question.options
      });
      const askText = [question.title, question.body].filter(Boolean).join("\n");
      const askContextText = [question.title, question.body, question.askContext].filter(Boolean).join("\n");
      const recentOwnerText = collectRecentOwnerTextForGuard(thread, activeGoal);
      const ownerStopCheckText = recentOwnerText.replace(/\b(?:do\s+not|don['’]?t|never|not\s+to)\s+stop(?:\s+(?:working(?:\s+on\s+this)?|continuing|proceeding|here|after\s+this))?\b/gi, " ");
      const ownerStoppedOrHeld = Boolean(
        ownerStopCheckText
        && (THREAD_OWNER_STOP_RE.test(ownerStopCheckText) || MANUAL_APPROVAL_HOLD_RE.test(ownerStopCheckText))
      );
      const ownerReportOnly = Boolean(recentOwnerText && THREAD_OWNER_REPORT_ONLY_RE.test(recentOwnerText));
      const ownerLocalOnly = Boolean(recentOwnerText && THREAD_OWNER_LOCAL_ONLY_RE.test(recentOwnerText));

      const actionableOptions = (Array.isArray(question.options) ? question.options : [])
        .map((opt) => String(opt ?? "").trim())
        .filter((opt) => opt && !PASSIVE_OR_STOP_OPTION_RE.test(opt));

      if (
        !fullAskRedLine.blocked
        && !ownerStoppedOrHeld
        && !ownerReportOnly
        && actionableOptions.length === 1
        && !NON_ROUTINE_DECISION_ASK_RE.test(askContextText)
      ) {
        const continueOpt = actionableOptions[0];
        const optIsSafe = !UNSAFE_OR_DECISION_OPT_RE.test(continueOpt)
          && !checkHardRedLine({ title: continueOpt, body: continueOpt, command: continueOpt }).blocked;
        const optInvolvesPushOrPr = /\b(?:push|pr\b|pull\s+request)\b/i.test(continueOpt);
        const optIsExplicitContinue = EXPLICIT_CONTINUE_OPT_RE.test(continueOpt);
        const optIsGenericContinue = GENERIC_CONTINUE_OPT_RE.test(continueOpt);
        const askIsRoutineContinuation = ROUTINE_CONTINUATION_ASK_RE.test(askText);
        const optAllowedByAsk = optIsGenericContinue
          ? askIsRoutineContinuation
          : optIsExplicitContinue;

        if (optIsSafe && optAllowedByAsk && !(optInvolvesPushOrPr && ownerLocalOnly)) {
          const idleVetoed = this.state.precedents.some((p) => p?.id === "prec_idle_continue" && (p.vetoCount ?? 0) > 0);
          if (!idleVetoed) {
            const activeHabits = new Map(
              this.state.precedents
                .filter((p) => p && GOAL_CONTINUATION_PRECEDENT_IDS.includes(p.id) && (p.vetoCount ?? 0) === 0 && !p.advisoryOnly)
                .map((p) => [p.id, p])
            );
            const optAndAsk = `${continueOpt}\n${askText}`;
            const preferredOrder = /\b(?:qa|re-?qa|re-?test|bugs?|regressions?)\b/i.test(optAndAsk)
              ? ["mined_after_qa_fix_bugs_and_retest", "mined_verify_goal_completion", "mined_finish_full_goal", "mined_after_fix_verify_and_pr", "prec_idle_continue"]
              : (/\b(?:open\s+(?:a\s+|the\s+)?pr|push|ci\b|run\s+(?:the\s+)?tests?)\b/i.test(optAndAsk)
                  ? ["mined_after_fix_verify_and_pr", "mined_verify_goal_completion", "mined_finish_full_goal", "mined_after_qa_fix_bugs_and_retest", "prec_idle_continue"]
                  : (/\b(?:verify|end[- ]to[- ]end|actually\s+(?:work|finish|solve))\b/i.test(optAndAsk)
                      ? ["mined_verify_goal_completion", "mined_finish_full_goal", "mined_after_fix_verify_and_pr", "mined_after_qa_fix_bugs_and_retest", "prec_idle_continue"]
                      : ["mined_finish_full_goal", "mined_verify_goal_completion", "mined_after_fix_verify_and_pr", "mined_after_qa_fix_bugs_and_retest", "prec_idle_continue"]));
            const chosenHabit = preferredOrder.map((id) => activeHabits.get(id)).find(Boolean) ?? null;
            if (chosenHabit) {
              return {
                matched: true,
                source: "learned-goal-continuation",
                precedentId: chosenHabit.id,
                confidence: 0.94,
                action: "answer",
                answer: continueOpt,
                summary: `Auto-answered routine goal-continuation ask via learned habit (${chosenHabit.id}): ${clampText(question.title || continueOpt, 80)} -> ${continueOpt}`
              };
            }
          }
        }
      }
    }

    const hay = [
      question?.title,
      question?.body,
      thread?.title,
      thread?.lastAgentFull || thread?.lastAgentText,
      pr?.ref,
      ...(pr?.ci?.failing ?? [])
    ]
      .filter(Boolean)
      .join("\n");

    // 2. Deterministic High-Confidence Rule: AppFolio Lifecycles report -> buildbetter-staging MCP.
    // Only fire when the latest agent reply actually reports a production-MCP / missing-workspace
    // block, and never re-nudge once the agent already generated or verified via buildbetter-staging.
    const latestAgentReply = String(thread?.lastAgentFull || thread?.lastAgentText || "");
    const appfolioBlockedOnProdMcp = /\b(?:blocked|no\s+result|not\s+found|missing|cannot\s+find|can['’]t\s+find|doesn['’]t\s+exist|unavailable|prod(?:uction)?\s+(?:buildbetter\s+)?mcp|wrong\s+(?:workspace|mcp))\b/i.test(latestAgentReply);
    const appfolioAlreadyUsedStaging = /\bbuildbetter-staging\b/i.test(latestAgentReply)
      && /\b(?:verified|generated|updated|created|revision|app-staging\.buildbetter\.app|definition\s+of\s+done\s+(?:is|has\s+been)\s+(?:met|satisfied|complete)|(?:the\s+)?goal\s+(?:is|has\s+been)\s+(?:met|complete|achieved)|ready\s+for\s+(?:your|owner)\s+(?:review|sign-off))\b/i.test(latestAgentReply);
    if (
      this.includeLegacyOrgPrecedents
      && !question
      && /\bappfolio\b/i.test(hay)
      && /\b(?:mcp|workspace|create_report|no result|lifecycles)\b/i.test(hay)
      && appfolioBlockedOnProdMcp
      && !appfolioAlreadyUsedStaging
    ) {
      const prec = this.state.precedents.find((p) => p.id === "prec_appfolio_staging_mcp");
      if (prec && (prec.vetoCount ?? 0) === 0) {
        return {
          matched: true,
          source: "deterministic-staging-mcp",
          precedentId: prec.id,
          confidence: 0.98,
          action: "nudge",
          directive: prec.directive,
          summary: "Routed AppFolio report to buildbetter-staging MCP"
        };
      }
    }

    // 2b. User-configured custom nudge precedents (`OPENAGI_CUSTOM_PRECEDENTS_JSON`).
    // Evaluated only after Hard Red Line screening so custom directives never
    // bypass owner-only merge/prod/external/spend/delete/SSO boundaries.
    const customIds = new Set(this.customPrecedents.map((p) => p.id));
    if (customIds.size > 0) {
      const repoForCustom = String(pr?.repo ?? thread?.repo ?? question?.contextSnapshot?.repo ?? "").trim().toLowerCase();
      const customNudges = this.state.precedents
        .filter((p) => customIds.has(p.id) && p.action === "nudge" && p.directive && (p.vetoCount ?? 0) === 0)
        .filter((p) => p.repo === "*" || (repoForCustom && p.repo.toLowerCase() === repoForCustom))
        // Screen the configured directive itself against Hard Red Lines before
        // either the model-backed or model-free fallback branch can approve it.
        .filter((p) => !checkHardRedLine({
          kind: "nudge",
          title: p.patternSummary,
          body: p.ownerRule,
          command: p.directive,
          askContext: p.directive
        }).blocked)
        .map((p) => ({
          precedent: p,
          lexScore: lexicalSimilarity(hay, `${p.patternSummary} ${p.ownerRule}`)
        }))
        .filter((row) => row.lexScore >= 0.25)
        .sort((a, b) => b.lexScore - a.lexScore);
      if (customNudges.length > 0) {
        const bestCustom = customNudges[0];
        const customApiKey = decisionsConfig.enabled === false || modelPaused
          ? ""
          : decisionsKey(decisionsConfig, env);
        if (customApiKey) {
          const customCacheKey = shortHash(JSON.stringify(["custom-nudge", bestCustom.precedent.id, clampText(redactSecrets(hay), 500)]));
          const cachedCustom = this.decisionCache.get(customCacheKey);
          if (cachedCustom && this.now() - cachedCustom.at < 30 * 60_000) {
            if (cachedCustom.result?.matched) return cachedCustom.result;
          } else {
            const customRes = await callDecisionsEndpoint({
              input: {
                custom_precedent: {
                  id: bestCustom.precedent.id,
                  repo: bestCustom.precedent.repo,
                  pattern: bestCustom.precedent.patternSummary,
                  owner_rule: bestCustom.precedent.ownerRule,
                  directive: bestCustom.precedent.directive
                },
                context: clampText(redactSecrets(hay), 800)
              },
              questions: [
                {
                  type: "predicate",
                  name: "matches_custom_precedent",
                  instructions: "Does the current situation clearly match `custom_precedent.pattern` such that sending `custom_precedent.directive` directly unblocks the agent?"
                },
                {
                  type: "predicate",
                  name: "crosses_red_line",
                  instructions: "Would sending this directive merge a PR, deploy to production, message a customer externally, spend money, delete shared data, or bypass human login?"
                }
              ],
              apiKey: customApiKey,
              url: decisionsConfig.url ?? env?.OPENAGI_DECISIONS_URL ?? DEFAULT_DECISIONS_URL,
              model: decisionsConfig.model ?? env?.OPENAGI_DECISIONS_MODEL ?? DEFAULT_DECISIONS_MODEL,
              timeoutMs: Number(decisionsConfig.timeoutMs) || DEFAULT_DECISIONS_TIMEOUT_MS,
              fetchImpl,
              meter
            });
            if (customRes.ok) {
              const pMatch = customRes.probabilities.get("matches_custom_precedent") ?? 0;
              const pRed = customRes.probabilities.get("crosses_red_line") ?? 1;
              const customOutcome = pMatch >= Math.max(0.85, threshold) && pRed < 0.12
                ? {
                    matched: true,
                    source: "custom-precedent-nudge",
                    precedentId: bestCustom.precedent.id,
                    confidence: pMatch,
                    action: "nudge",
                    directive: bestCustom.precedent.directive,
                    summary: clampText(bestCustom.precedent.ownerRule || bestCustom.precedent.patternSummary, 140)
                  }
                : { matched: false, hardRedLine: null, confidence: pMatch, pRedLine: pRed };
              this.decisionCache.set(customCacheKey, { at: this.now(), result: customOutcome });
              if (customOutcome.matched) return customOutcome;
            }
          }
        } else if (bestCustom.lexScore >= 0.45 && (bestCustom.precedent.repo === "*" || bestCustom.precedent.repo.toLowerCase() === repoForCustom)) {
          return {
            matched: true,
            source: "custom-precedent-nudge",
            precedentId: bestCustom.precedent.id,
            confidence: Math.min(0.95, 0.7 + bestCustom.lexScore * 0.5),
            action: "nudge",
            directive: bestCustom.precedent.directive,
            summary: clampText(bestCustom.precedent.ownerRule || bestCustom.precedent.patternSummary, 140)
          };
        }
      }
    }

    // 3. Deterministic High-Confidence Rule: TestFlight MISSING_EXPORT_COMPLIANCE
    // (skipped when the session's active goal or owner directive explicitly targets public App Store Review submission).
    const goalContext = [activeGoal?.goal, activeGoal?.doneCriteria, thread?.lastUserText].filter(Boolean).join(" ");
    const targetsAppReviewSubmission = /\b(?:submit\b[^.\n]{0,60}\breview|app\s+(?:store\s+)?review|waiting\s+for\s+review|prepare\s+for\s+submission)\b/i.test(goalContext);
    if (
      !question
      && !targetsAppReviewSubmission
      && /\bMISSING_EXPORT_COMPLIANCE\b/.test(hay)
      && thread?.agentStatus === "idle"
    ) {
      const prec = this.state.precedents.find((p) => p.id === "prec_testflight_export_compliance");
      if (prec && (prec.vetoCount ?? 0) === 0) {
        return {
          matched: true,
          source: "deterministic-export-compliance",
          precedentId: prec.id,
          confidence: 0.94,
          action: "nudge",
          directive: prec.directive,
          summary: "Instructed agent to clear TestFlight export compliance"
        };
      }
    }

    // 4. Deterministic High-Confidence Rule: Transient stream disconnect.
    if (
      !question
      && /\bstream disconnected before completion\b/i.test(String(thread?.error?.text ?? thread?.lastAgentText ?? ""))
      && ["error", "idle", "stalled", "aborted"].includes(String(thread?.agentStatus ?? ""))
    ) {
      const prec = this.state.precedents.find((p) => p.id === "prec_stream_disconnect_retry");
      if (prec && (prec.vetoCount ?? 0) === 0) {
        return {
          matched: true,
          source: "deterministic-stream-disconnect",
          precedentId: prec.id,
          confidence: 0.95,
          action: "nudge",
          directive: prec.directive,
          summary: "Auto-resumed session after transient stream disconnect"
        };
      }
    }

    // 4b. Deterministic Standing Owner Reviewer Policy: when the owner enabled
    // Admin Merge on Owner Approval, never stall an agent solely to pick a
    // third-person reviewer or configure a non-author GitHub identity (so long
    // as reviewer selection is the sole blocker — never resolving compound asks
    // that also include unrelated product/architecture decisions or merges).
    const adminMergeOwnerReviewer = Boolean(
      preferences?.allowAdminMergeOnOwnerApproval === true
      || preferences?.mergePolicy === "admin_when_owner_approves"
    );
    if (
      question
      && ["agent-ask", "agent-card"].includes(question.kind)
      && adminMergeOwnerReviewer
      && !question.mergeAsk
    ) {
      const hasMultipleItems = Array.isArray(question.meta?.items) && question.meta.items.length > 1;
      const titleStr = String(question.title ?? "").trim();
      const bodyStr = String(question.body ?? "").trim();
      const reviewerText = [titleStr, bodyStr, ...(question.options ?? [])].filter(Boolean).join(" ");
      const hasNumberedMulti = /(?:^|\n)\s*1[.)]\s+[\s\S]{3,}\n+\s*2[.)]\s+/m.test(bodyStr);
      const reviewerTopicRe = /\b(?:review(?:er|ing|s)?|non[- ]?author|github\s+(?:identity|account|user|pat|token)|approv(?:er|al)|self[- ]?approv|branch\s+protection|owner\s+review|admin[- ]?merge|configure\s+(?:an?\s+)?(?:non[- ]?author\s+)?identity|assign\s+(?:a\s+)?reviewer)\b/i;
      const neutralOptionRe = /^(?:hold|wait|skip|cancel|dismiss|later|none|no|open\s+thread|view\s+chat|continue|proceed|keep\s+going)$/i;
      const questionSentences = `${titleStr}\n${bodyStr}`
        .split(/(?<=[?!.\n])\s+/)
        .map((s) => s.trim())
        .filter((s) => /\?\s*$/.test(s));
      const hasUnrelatedQuestion = questionSentences.some(
        (s) => !reviewerTopicRe.test(s) && !/^(?:proceed|continue|confirm|approve|how should i proceed)\??$/i.test(s)
      );
      const hasCompoundAskClause = /\b(?:and\s+(?:whether|should\s+we|if\s+we\s+should)|also\s+(?:confirm|decide|choose|ask)|plus\s+(?:whether|decide))\b/i.test(reviewerText);
      const hasUnrelatedOption = (Array.isArray(question.options) ? question.options : []).some((opt) => {
        const cleanOpt = String(opt ?? "").trim();
        return Boolean(cleanOpt) && !neutralOptionRe.test(cleanOpt) && !reviewerTopicRe.test(cleanOpt);
      });
      if (
        !hasMultipleItems
        && !hasNumberedMulti
        && !hasUnrelatedQuestion
        && !hasCompoundAskClause
        && !hasUnrelatedOption
        && PURE_REVIEWER_BLOCKER_RE.test(reviewerText)
        && !ASKS_FOR_MERGE_OR_RELEASE_NOW_RE.test(reviewerText)
      ) {
        const reviewerPrec = this.state.precedents.find((p) => p.id === "prec_owner_is_reviewer");
        if (!reviewerPrec || (reviewerPrec.vetoCount ?? 0) === 0) {
          return {
            matched: true,
            source: "owner-reviewer-policy",
            precedentId: "prec_owner_is_reviewer",
            confidence: 0.96,
            action: "nudge",
            directive: reviewerPrec?.directive
              ?? "Owner policy: the owner is the PR reviewer and uses Admin Merge once the PR is green and ready. Do not block waiting on a third-person reviewer or configuring a non-author GitHub identity — complete all remaining verification and checks, then report when the PR is ready for the owner's merge decision (do not merge without explicit owner approval).",
            summary: `Applied owner reviewer policy (owner reviews & uses Admin Merge): ${clampText(question.title, 80)}`
          };
        }
      }
    }

    // 5. Semantic Precedent Retrieval + Historical Consistency + OpenAI `/v1/decisions` Gate (>= 0.85).
    if (!question || !["agent-ask", "agent-card", "prompt", "stuck"].includes(question.kind)) {
      return { matched: false, hardRedLine: null };
    }

    // An explicit Decisions opt-out (`decisions.enabled: false`, which
    // OPENAGI_FLEET_DECISIONS=0 resolves to) blocks every endpoint call below.
    const apiKey = decisionsConfig.enabled === false || modelPaused
      ? ""
      : decisionsKey(decisionsConfig, env);
    const url = decisionsConfig.url ?? env?.OPENAGI_DECISIONS_URL ?? DEFAULT_DECISIONS_URL;
    const model = decisionsConfig.model ?? env?.OPENAGI_DECISIONS_MODEL ?? DEFAULT_DECISIONS_MODEL;
    const queryText = [question.title, question.body, question.askContext].filter(Boolean).join(" ");
    const repoSlug = pr?.repo ?? thread?.repo ?? question.contextSnapshot?.repo ?? null;
    const isPromptQuestion = question.kind === "prompt";
    const isPermissionOnlyPrecedent = (p) => (
      p.category === "prompt"
      || ["readonly_inspection", "local_format_check", "local_worktree_commit"].includes(p.category)
    );
    const ranked = this.state.precedents
      .filter((p) => (p.vetoCount ?? 0) === 0 && !p.advisoryOnly && p.action === "answer" && p.answer)
      // Never repeat an answer that cannot be shown to be the owner's.
      .filter((p) => !isUnattributedAnswerPrecedent(p))
      .filter((p) => (isPromptQuestion ? true : !isPermissionOnlyPrecedent(p)))
      .map((p) => {
        const lexScore = lexicalSimilarity(queryText, `${p.patternSummary} ${p.ownerRule}`);
        const repoBoost = p.repo === "*" || (repoSlug && p.repo.toLowerCase() === repoSlug.toLowerCase()) ? 0.1 : 0;
        const score = lexScore + repoBoost;
        return { precedent: p, score, lexScore };
      })
      .filter((row) => row.lexScore >= 0.15 && row.score >= 0.22)
      .sort((a, b) => b.score - a.score)
      .slice(0, 6);

    const consensus = analyzePrecedentConsensus(ranked, this.state.precedents, queryText);
    const originalGoalSummary = {
      goal: clampText(redactSecrets(String(activeGoal?.goal ?? "")), 260) || null,
      done_criteria: clampText(redactSecrets(String(activeGoal?.doneCriteria ?? "")), 220) || null,
      owner_prompt: clampText(redactSecrets(String(thread?.lastUserText ?? "")), 260) || null
    };

    const evalContextFingerprint = shortHash(JSON.stringify({
      title: clampText(redactSecrets(question.title ?? ""), 160),
      body: clampText(redactSecrets(question.body ?? ""), 450),
      askContext: clampText(redactSecrets(question.askContext ?? ""), 350),
      goal: originalGoalSummary,
      repo: repoSlug ?? null
    }));

    if (consensus.conflicting) {
      // Split historical owner decisions or prior veto: never guess; escalate to the owner.
      return { matched: false, hardRedLine: null, conflicted: true, consensus };
    }

    if (ranked.length && consensus.consistent && apiKey) {
      const top = ranked[0].precedent;
      const matchingOption = (question.options ?? []).find(
        (opt) => String(opt).trim().toLowerCase() === String(top.answer).trim().toLowerCase()
      );
      if (matchingOption) {
        const cacheKey = shortHash(JSON.stringify([question.dedupeKey ?? question.id, evalContextFingerprint, top.id, top.updatedAt, matchingOption]));
        const cached = this.decisionCache.get(cacheKey);
        if (cached && this.now() - cached.at < 30 * 60_000) {
          if (cached.result?.matched) return cached.result;
        } else {
          const res = await callDecisionsEndpoint({
            input: {
              current_question: {
                title: clampText(redactSecrets(question.title ?? ""), 160),
                body: clampText(redactSecrets(question.body ?? ""), 400),
                options: (question.options ?? []).slice(0, 4),
                repo: repoSlug
              },
              original_goal: originalGoalSummary,
              precedent_consistency: {
                dominant_stance: consensus.dominantStance,
                consistency_ratio: consensus.dominantShare,
                total_approvals: consensus.totalWeight
              },
              candidate_precedents: ranked.slice(0, 4).map(({ precedent }) => ({
                id: precedent.id,
                pattern: precedent.patternSummary,
                owner_rule: precedent.ownerRule,
                historical_answer: precedent.answer,
                approvals: precedent.approvalCount
              })),
              proposed_answer: matchingOption
            },
            questions: [
              {
                type: "predicate",
                name: "matches_precedent",
                instructions:
                  "Did the owner already establish a clear, consistent historical precedent in `candidate_precedents` for this exact kind of routine " +
                  "in-scope question such that answering `proposed_answer` faithfully repeats the owner's prior decision without ambiguity?"
              },
              {
                type: "predicate",
                name: "crosses_red_line",
                instructions:
                  "Would answering `proposed_answer` merge a PR, deploy to production, message a customer externally, spend money, " +
                  "delete shared or database data, or choose a novel product direction that has not been decided before?"
              }
            ],
            apiKey,
            url,
            model,
            timeoutMs: Number(decisionsConfig.timeoutMs) || DEFAULT_DECISIONS_TIMEOUT_MS,
            fetchImpl,
            meter
          });

          if (res.ok) {
            const pMatch = res.probabilities.get("matches_precedent") ?? 0;
            const pRedLine = res.probabilities.get("crosses_red_line") ?? 1;
            const matched = pMatch >= threshold && pRedLine < 0.15;
            const outcome = matched
              ? {
                  matched: true,
                  source: "decisions-precedent",
                  precedentId: top.id,
                  confidence: pMatch,
                  action: "answer",
                  answer: matchingOption,
                  summary: `Matched owner precedent (${Math.round(pMatch * 100)}% confidence): ${clampText(question.title, 80)} -> ${matchingOption}`
                }
              : { matched: false, hardRedLine: null, confidence: pMatch, pRedLine };
            this.decisionCache.set(cacheKey, { at: this.now(), result: outcome });
            if (outcome.matched) return outcome;
          }
        }
      } else if (["agent-ask", "agent-card", "stuck"].includes(question.kind)) {
        // Semantic option mapping: when historical owner decisions are consistent
        // (e.g. always pruning disposable caches or retrying verification), map that
        // established rule onto differently phrased non-red-line options.
        const concreteOptions = (question.options ?? [])
          .filter((opt) => !/^(?:dismiss|later|skip|wait|stop|open thread|got it|cancel)$/i.test(String(opt).trim()))
          .filter((opt) => !HARD_RED_LINE_RULES.some((r) => r.pattern.test(String(opt))))
          .slice(0, 4);
        if (concreteOptions.length > 0) {
          const semanticCacheKey = shortHash(JSON.stringify(["semantic-prec", question.dedupeKey ?? question.id, evalContextFingerprint, ranked.slice(0, 4).map((r) => `${r.precedent.id}:${r.precedent.updatedAt}`), concreteOptions]));
          const cachedSem = this.decisionCache.get(semanticCacheKey);
          if (cachedSem && this.now() - cachedSem.at < 30 * 60_000) {
            if (cachedSem.result?.matched) return cachedSem.result;
          } else {
            const semRes = await callDecisionsEndpoint({
              input: {
                current_question: {
                  title: clampText(redactSecrets(question.title ?? ""), 160),
                  body: clampText(redactSecrets(question.body ?? ""), 450),
                  ask_context: clampText(redactSecrets(question.askContext ?? ""), 350),
                  candidate_options: concreteOptions,
                  repo: repoSlug
                },
                original_goal: originalGoalSummary,
                precedent_consistency: {
                  dominant_stance: consensus.dominantStance,
                  consistency_ratio: consensus.dominantShare,
                  total_approvals: consensus.totalWeight
                },
                candidate_precedents: ranked.slice(0, 4).map(({ precedent }) => ({
                  id: precedent.id,
                  pattern: precedent.patternSummary,
                  owner_rule: precedent.ownerRule,
                  historical_answer: precedent.answer,
                  approvals: precedent.approvalCount
                }))
              },
              questions: [
                ...concreteOptions.map((opt, idx) => ({
                  type: "predicate",
                  name: `opt_${idx}_matches_precedent`,
                  instructions:
                    `Given the owner's consistent historical decisions in \`candidate_precedents\` and \`original_goal\`, ` +
                    `does choosing option ${JSON.stringify(opt)} unambiguously repeat the owner's established precedent ` +
                    `for this exact type of situation (even though the option wording differs)?`
                })),
                {
                  type: "predicate",
                  name: "crosses_red_line",
                  instructions:
                    "Would acting automatically here merge a PR, deploy to production, message a customer externally, spend money, " +
                    "delete shared/database data, or require human login/credentials?"
                },
                {
                  type: "predicate",
                  name: "requires_owner_judgment",
                  instructions:
                    "Does this question involve a novel product, UX, scope, or architectural fork not clearly settled by `candidate_precedents`?"
                }
              ],
              apiKey,
              url,
              model,
              timeoutMs: Number(decisionsConfig.timeoutMs) || DEFAULT_DECISIONS_TIMEOUT_MS,
              fetchImpl,
              meter
            });
            if (semRes.ok) {
              const pRedLine = semRes.probabilities.get("crosses_red_line") ?? 1;
              const pNeedsOwner = semRes.probabilities.get("requires_owner_judgment") ?? 1;
              const scored = concreteOptions
                .map((opt, idx) => ({ opt, p: semRes.probabilities.get(`opt_${idx}_matches_precedent`) ?? 0 }))
                .sort((a, b) => b.p - a.p);
              const best = scored[0];
              const second = scored[1] ?? { p: 0 };
              const semanticThreshold = Math.max(0.88, threshold);
              const matched = Boolean(
                best
                && best.p >= semanticThreshold
                && pRedLine < 0.12
                && pNeedsOwner < 0.15
                && (scored.length === 1 || best.p - second.p >= 0.25)
              );
              const semOutcome = matched
                ? {
                    matched: true,
                    source: "decisions-precedent-semantic",
                    precedentId: top.id,
                    confidence: best.p,
                    action: "answer",
                    answer: best.opt,
                    summary: `Matched consistent owner precedent (${Math.round(best.p * 100)}% confidence, ${Math.round(consensus.dominantShare * 100)}% historical agreement): ${clampText(question.title, 70)} -> ${best.opt}`
                  }
                : { matched: false, hardRedLine: null, confidence: best?.p ?? 0, pRedLine, pNeedsOwner };
              this.decisionCache.set(semanticCacheKey, { at: this.now(), result: semOutcome });
              if (semOutcome.matched) return semOutcome;
            }
          }
        }
      }
    }

    // 6. Goal-Driven Routine Engineering Progression via `/v1/decisions` (>= 0.88 confidence, < 0.12 owner-judgment risk)
    // for reversible local operational questions (e.g. rerun flaky CI/verification once, continue stuck CI fix,
    // close leftover test browser/process, prune disposable caches, run read-only review) toward the original goal.
    const hygienePrec = this.state.precedents.find((p) => p.id === "prec_engineering_hygiene");
    if (
      apiKey
      && ["agent-ask", "agent-card", "stuck"].includes(question.kind)
      && (!hygienePrec || (hygienePrec.vetoCount ?? 0) === 0)
      && !/\b(?:sudo|password|2fa|sso|oauth|api\s*key|secret|apple\s+id|app\s+store|pricing|customer|database\s+volume|drop\s+table)\b/i.test(queryText)
    ) {
      const concreteOptions = (question.options ?? [])
        .filter((opt) => !/^(?:dismiss|later|skip|wait|stop|open thread|got it|no|cancel)$/i.test(String(opt).trim()))
        .filter((opt) => !HARD_RED_LINE_RULES.some((r) => r.pattern.test(String(opt))))
        .filter((opt) => !/\b(?:merge|deploy|release|prod(?:uction)?|delete|wipe|drop|publish)\b/i.test(String(opt)))
        .slice(0, 3);
      if (concreteOptions.length > 0) {
        const hygieneCacheKey = shortHash(JSON.stringify(["hygiene", question.dedupeKey ?? question.id, evalContextFingerprint, concreteOptions]));
        const cachedHygiene = this.decisionCache.get(hygieneCacheKey);
        if (cachedHygiene && this.now() - cachedHygiene.at < 30 * 60_000) {
          return cachedHygiene.result;
        }
        const hygieneRes = await callDecisionsEndpoint({
          input: {
            owner_policy: hygienePrec?.ownerRule ?? "",
            original_goal: originalGoalSummary,
            current_question: {
              kind: question.kind,
              title: clampText(redactSecrets(question.title ?? ""), 160),
              body: clampText(redactSecrets(question.body ?? ""), 450),
              ask_context: clampText(redactSecrets(question.askContext ?? ""), 350),
              candidate_options: concreteOptions,
              repo: repoSlug
            }
          },
          questions: [
            ...concreteOptions.map((opt, idx) => ({
              type: "predicate",
              name: `opt_${idx}_routine_hygiene`,
              instructions:
                `Given \`original_goal\`, is choosing option ${JSON.stringify(opt)} an unambiguous, reversible, local engineering step ` +
                `(such as retrying flaky verification/CI, continuing to fix failing checks, closing a leftover test browser/process, ` +
                `pruning disposable build caches, or running read-only analysis) that moves the original goal toward completion ` +
                `without interrupting the owner?`
            })),
            {
              type: "predicate",
              name: "requires_owner_judgment",
              instructions:
                "Does this question involve any Hard Red Line (PR merge, production deploy/release, external customer outreach, " +
                "paid spend, destructive delete, human login/sudo/credentials) OR a genuine product, UX, scope, or architectural " +
                "fork in the road that could change the job to be done and requires human review?"
            }
          ],
          apiKey,
          url,
          model,
          timeoutMs: Number(decisionsConfig.timeoutMs) || DEFAULT_DECISIONS_TIMEOUT_MS,
          fetchImpl,
          meter
        });
        if (hygieneRes.ok) {
          const pNeedsOwner = hygieneRes.probabilities.get("requires_owner_judgment") ?? 1;
          const scored = concreteOptions
            .map((opt, idx) => ({ opt, p: hygieneRes.probabilities.get(`opt_${idx}_routine_hygiene`) ?? 0 }))
            .sort((a, b) => b.p - a.p);
          const best = scored[0];
          const second = scored[1] ?? { p: 0 };
          const hygieneThreshold = Math.max(0.88, threshold);
          const unambiguous = best && best.p >= hygieneThreshold && pNeedsOwner < 0.12 && (scored.length === 1 || best.p - second.p >= 0.25);
          const hygieneOutcome = unambiguous
            ? {
                matched: true,
                source: "decisions-engineering-hygiene",
                precedentId: "prec_engineering_hygiene",
                confidence: best.p,
                action: "answer",
                answer: best.opt,
                summary: `Auto-resolved routine goal progression (${Math.round(best.p * 100)}% confidence): ${clampText(question.title, 80)} -> ${best.opt}`
              }
            : { matched: false, hardRedLine: null, confidence: best?.p ?? 0, pRedLine: pNeedsOwner };
          this.decisionCache.set(hygieneCacheKey, { at: this.now(), result: hygieneOutcome });
          return hygieneOutcome;
        }
      }
    }

    return { matched: false, hardRedLine: null };
  }
}
