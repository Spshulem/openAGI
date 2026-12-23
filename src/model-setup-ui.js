import { designTokens } from "./app-shell.js";
import { DEFAULT_OPENAI_MODEL } from "./model-router.js";
import { parseAutoSlicesEnv } from "./fleet/preferences.js";
import { claudeCliStatus, codexCliStatus } from "./cli-subscription-providers.js";
import { status as chatgptStatus } from "./chatgpt-auth.js";
import { resolveDataDir } from "./data-dir.js";

const escape = value => String(value ?? "").replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c]);

function detectSubscriptionProviders({ existingEnv = {}, dataDir = null, detectedProviders = null } = {}) {
  const inTest = Boolean(process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === "test");
  const isLiveProcessEnv = existingEnv === process.env;
  const env = isLiveProcessEnv ? process.env : { ...existingEnv };
  const homeDir = typeof existingEnv?.HOME === "string" && existingEnv.HOME.trim()
    ? existingEnv.HOME.trim()
    : undefined;

  const claudeStatus = typeof detectedProviders?.claudeCli === "boolean"
    ? {
        available: detectedProviders.claudeCli,
        installed: typeof detectedProviders?.claudeInstalled === "boolean"
          ? detectedProviders.claudeInstalled
          : detectedProviders.claudeCli
      }
    : (() => {
        try {
          const hasCliEnv = isLiveProcessEnv || Boolean(existingEnv?.PATH || existingEnv?.HOME || existingEnv?.CLAUDE_CONFIG_DIR);
          if (inTest && !hasCliEnv) {
            return {
              available: false,
              installed: typeof detectedProviders?.claudeInstalled === "boolean" ? detectedProviders.claudeInstalled : false
            };
          }
          const st = claudeCliStatus({ env, ...(homeDir ? { homeDir } : {}) });
          return {
            available: Boolean(st?.available),
            installed: typeof detectedProviders?.claudeInstalled === "boolean"
              ? detectedProviders.claudeInstalled
              : Boolean(st?.installed)
          };
        } catch {
          return { available: false, installed: false };
        }
      })();
  const claudeReady = Boolean(claudeStatus.available);
  const claudeInstalled = Boolean(claudeStatus.installed || claudeReady);

  const codexStatus = typeof detectedProviders?.codexCli === "boolean"
    ? {
        available: detectedProviders.codexCli,
        installed: typeof detectedProviders?.codexInstalled === "boolean"
          ? detectedProviders.codexInstalled
          : detectedProviders.codexCli
      }
    : (() => {
        try {
          const hasCliEnv = isLiveProcessEnv || Boolean(existingEnv?.PATH || existingEnv?.HOME || existingEnv?.CODEX_HOME || existingEnv?.CCODEX_HOME);
          if (inTest && !hasCliEnv) {
            return {
              available: false,
              installed: typeof detectedProviders?.codexInstalled === "boolean" ? detectedProviders.codexInstalled : false
            };
          }
          const st = codexCliStatus({ env, ...(homeDir ? { homeDir } : {}) });
          return {
            available: Boolean(st?.available),
            installed: typeof detectedProviders?.codexInstalled === "boolean"
              ? detectedProviders.codexInstalled
              : Boolean(st?.installed)
          };
        } catch {
          return { available: false, installed: false };
        }
      })();
  const codexReady = Boolean(codexStatus.available);
  const codexInstalled = Boolean(codexStatus.installed || codexReady);

  const chatgptReady = typeof detectedProviders?.chatgpt === "boolean"
    ? detectedProviders.chatgpt
    : (() => {
        try {
          const dir = dataDir ?? existingEnv?.OPENAGI_DATA_DIR ?? (inTest && !isLiveProcessEnv ? null : resolveDataDir());
          if (!dir) return false;
          const st = chatgptStatus({ dataDir: dir });
          return Boolean(st?.signedIn && st?.planEnabled);
        } catch { return false; }
      })();

  return { claudeReady, claudeInstalled, codexReady, codexInstalled, chatgptReady };
}

export function renderModelSetup({ proposedToken, existingEnv = {}, existingFleet = null, dataDir = null, detectedProviders = null }) {
  const value = (key, fallback = "") => escape(existingEnv[key] ?? fallback);
  const saved = key => existingEnv[key] ? '<span class="saved">Saved key · leave blank to keep</span>' : '';
  const plans = ['claude-cli', 'codex-cli', 'chatgpt'];
  const providers = [...plans, 'anthropic', 'openai', 'local', 'on-device'];
  const { claudeReady, claudeInstalled, codexReady, codexInstalled, chatgptReady } = detectSubscriptionProviders({ existingEnv, dataDir, detectedProviders });
  const selected = providers.includes(existingEnv.OPENAGI_PROVIDER) ? existingEnv.OPENAGI_PROVIDER
    : existingEnv.ANTHROPIC_API_KEY ? 'anthropic'
    : existingEnv.OPENAI_API_KEY ? 'openai'
    : existingEnv.OPENAGI_LOCAL_MODEL ? 'local'
    : claudeReady ? 'claude-cli' : codexReady ? 'codex-cli' : chatgptReady ? 'chatgpt' : 'anthropic';
  const planDefault = !providers.includes(existingEnv.OPENAGI_PROVIDER)
    && !existingEnv.ANTHROPIC_API_KEY && !existingEnv.OPENAI_API_KEY && !existingEnv.OPENAGI_LOCAL_MODEL;
  const guidesNewInstall = planDefault && !existingFleet && ![
    'OPENAGI_FLEET_MODE', 'OPENAGI_SUPERVISOR_AUTO_APPROVE', 'OPENAGI_SUPERVISOR_AUTO_SLICES',
    'OPENAGI_SUPERVISOR_CADENCE', 'OPENAGI_SUPERVISOR_NUDGES', 'OPENAGI_DEFAULT_AGENT_LOCATION', 'OPENAGI_VOICE'
  ].some(key => String(existingEnv[key] ?? '').trim());
  const usePlanPreset = planDefault && plans.includes(selected);
  const hasExistingInstall = Boolean((existingEnv.OPENAGI_AUTH_TOKEN ?? '').trim() || existingFleet);
  const savedPrefs = existingFleet?.preferences ?? null;
  const savedMode = typeof existingFleet?.mode === 'string' && ['observe', 'propose', 'auto'].includes(existingFleet.mode) ? existingFleet.mode : null;
  const envFleetMode = ['observe', 'propose', 'auto'].includes(String(existingEnv.OPENAGI_FLEET_MODE ?? '').trim().toLowerCase())
    ? String(existingEnv.OPENAGI_FLEET_MODE).trim().toLowerCase() : null;
  const initialFleetMode = savedMode ?? envFleetMode ?? (usePlanPreset ? 'propose' : 'auto');
  const rawAutoApprove = String(existingEnv.OPENAGI_SUPERVISOR_AUTO_APPROVE ?? '').trim().toLowerCase();
  const initialAutoApprove = typeof savedPrefs?.autoApprove === 'boolean'
    ? (savedPrefs.autoApprove ? 'true' : 'false')
    : String(['true', '1', 'yes', 'on'].includes(rawAutoApprove)
      || (!usePlanPreset && !['false', '0', 'no', 'off', 'ask'].includes(rawAutoApprove)));
  const sliceMap = savedPrefs?.autoSlices && typeof savedPrefs.autoSlices === 'object'
    ? savedPrefs.autoSlices
    : parseAutoSlicesEnv(existingEnv.OPENAGI_SUPERVISOR_AUTO_SLICES);
  const sliceKeys = ['in_scope_test_fix', 'pr_review_followup', 'lockfile_rebase'];
  const enabledSlices = sliceMap
    ? sliceKeys.filter(k => sliceMap[k] === 'auto')
    : (usePlanPreset || hasExistingInstall ? [] : sliceKeys);
  const initialAutoSlices = enabledSlices.length === sliceKeys.length
    ? 'all'
    : (enabledSlices.length === 0 ? 'none' : enabledSlices.join(','));
  const savedCadence = typeof savedPrefs?.cadence === 'string' && ['off', 'quiet_until_ready', 'balanced', 'detailed'].includes(savedPrefs.cadence)
    ? savedPrefs.cadence : null;
  const envCadence = ['off', 'quiet_until_ready', 'balanced', 'detailed'].includes(String(existingEnv.OPENAGI_SUPERVISOR_CADENCE ?? '').trim().toLowerCase())
    ? String(existingEnv.OPENAGI_SUPERVISOR_CADENCE).trim().toLowerCase() : null;
  const initialCadence = savedCadence ?? envCadence ?? (hasExistingInstall ? 'balanced' : 'quiet_until_ready');
  const savedNudges = typeof savedPrefs?.defaultPermittedNudges === 'string' && ['none', 'propose_only', 'resume_owner'].includes(savedPrefs.defaultPermittedNudges)
    ? savedPrefs.defaultPermittedNudges : null;
  const envNudges = ['none', 'propose_only', 'resume_owner'].includes(String(existingEnv.OPENAGI_SUPERVISOR_NUDGES ?? '').trim().toLowerCase())
    ? String(existingEnv.OPENAGI_SUPERVISOR_NUDGES).trim().toLowerCase() : null;
  const initialNudges = savedNudges ?? envNudges ?? (usePlanPreset || hasExistingInstall ? 'propose_only' : 'resume_owner');
  const savedAgentLocation = typeof savedPrefs?.defaultAgentLocation === 'string' ? savedPrefs.defaultAgentLocation.trim().toLowerCase() : '';
  const envAgentLocation = String(existingEnv.OPENAGI_DEFAULT_AGENT_LOCATION ?? '').trim().toLowerCase();
  const initialAgentLocation = ['openagi', 'paseo'].includes(savedAgentLocation)
    ? savedAgentLocation
    : (['openagi', 'paseo'].includes(envAgentLocation) ? envAgentLocation : 'openagi');
  const rawVoice = String(existingEnv.OPENAGI_VOICE ?? '').trim().toLowerCase();
  const initialVoice = rawVoice === ''
    ? (usePlanPreset || hasExistingInstall ? '0' : '1')
    : (['1', 'true', 'on', 'yes'].includes(rawVoice) ? '1' : '0');
  const isConservative = initialFleetMode !== 'auto' && initialAutoApprove === 'false' && initialAutoSlices === 'none';
  const claudeBadge = claudeReady ? 'Ready ($0 API key)' : claudeInstalled ? 'Installed · sign in' : 'Subscription ($0 API)';
  const codexBadge = codexReady ? 'Ready ($0 API key)' : codexInstalled ? 'Installed · sign in' : 'Subscription ($0 API)';
  const claudeConnectNote = claudeReady
    ? '<strong>Claude Code is detected and ready ($0 API key).</strong> Choose <strong>Connect &amp; verify</strong> below to run one quick test prompt and save your dashboard login. Need to switch accounts? Run <code>claude auth login</code> in a terminal.'
    : claudeInstalled
      ? '<strong>Claude Code CLI is installed</strong> — one quick sign-in left ($0 API key). In a terminal, as the same user OpenAGI runs as, run <code>claude auth login</code>, then choose <strong>Connect &amp; verify</strong>. Your plan’s usage limits apply.'
      : '<strong>Use your Claude subscription with zero API key.</strong> Install Claude Code and run <code>claude auth login</code> in your terminal, then choose <strong>Connect &amp; verify</strong>. Prefer another option? <button type="button" class="inline-switch" data-switch-provider="chatgpt">Switch to ChatGPT plan</button> or <button type="button" class="inline-switch" data-switch-provider="anthropic">use Anthropic instead</button> in one click.';
  const codexConnectNote = codexReady
    ? '<strong>Codex CLI is detected and ready ($0 API key).</strong> Choose <strong>Connect &amp; verify</strong> below to run one quick test prompt and save your dashboard login. Need to switch accounts? Run <code>codex login</code> in a terminal.'
    : codexInstalled
      ? '<strong>Codex CLI is installed</strong> — one quick sign-in left ($0 API key). In a terminal, as the same user OpenAGI runs as, run <code>codex login</code>, then choose <strong>Connect &amp; verify</strong>. Your plan’s usage limits apply.'
      : '<strong>Use your ChatGPT / Codex subscription with zero API key.</strong> Install Codex in your user folder (no <code>sudo</code> needed) and sign in: <code>mkdir -p ~/.local &amp;&amp; npm install --prefix ~/.local -g @openai/codex &amp;&amp; ~/.local/bin/codex login</code> (or run <code>codex login</code> if already installed), then choose <strong>Connect &amp; verify</strong>. Prefer another option? <button type="button" class="inline-switch" data-switch-provider="chatgpt">Switch to ChatGPT plan</button> or <button type="button" class="inline-switch" data-switch-provider="openai">use OpenAI instead</button> in one click.';
  const quickStarts = [
    {
      id: "audit-projects",
      title: "Audit & map my projects",
      subtitle: "See active work, blockers, and which projects to pin",
      prompt: "Review the coding work you can see. Tell me what is active, blocked, or needs a decision and suggest what to pin. Ask before importing history, changing settings, or sending anything to an agent."
    },
    {
      id: "learn-how-i-work",
      title: "Learn how I work",
      subtitle: "Save your top goals, cadence & Hard Red Lines in 3 questions",
      prompt: "Learn how I work. Ask me 3 crisp questions one at a time about my top active projects and goals, my preferred check-in cadence and safe autonomy, and my Hard Red Lines, then save them into memory and project charters."
    },
    {
      id: "workspace-briefs",
      title: "Set up workspace & daily briefs",
      subtitle: "Configure pinned projects, 3×/day Chief-of-Staff briefs & quiet hours",
      prompt: "Help me set up my workspace and daily briefs. Ask one question at a time to configure my pinned projects, Morning/Midday/Evening Chief-of-Staff brief schedule, quiet hours, and safe autonomy defaults."
    },
    {
      id: "first-check-in",
      title: "Get a first Supervisor check-in",
      subtitle: "Review what’s active, blocked, or waiting for you",
      prompt: "Give me a first Supervisor check-in: which coding conversations are active, which need my decision, and what should I look at next? Read only. Ask before making changes or contacting an agent."
    }
  ];
  const cliModelOptions = (provider, models, chosen) => {
    const claude = provider === 'claude';
    const id = claude ? 'claudeCliModel' : 'codexCliModel';
    const name = claude ? 'CLAUDE_CLI_MODEL' : 'CODEX_CLI_MODEL';
    const defaultId = claude ? 'default' : 'auto';
    const items = models?.length ? models : [{ id: defaultId, label: claude ? 'Claude Code default' : 'Codex default' }];
    const model = existingEnv[name] || chosen || defaultId;
    const options = items.some(item => item.id === model) ? items : [{ id: model, label: model }, ...items];
    return `<label class="field" for="${id}">Model</label><select id="${id}" name="${name}">${options.map(({id, label}) =>
      `<option value="${escape(id)}"${id === model ? ' selected' : ''}>${escape(label)}</option>`).join('')}</select><p class="hint">Choices come from the CLI on your OpenAGI hub. The connection test verifies access.</p>`;
  };
  const choice = (id, name, description, badge, ready = false) => `<label class="model-choice"><input type="radio" name="OPENAGI_PROVIDER" value="${id}" ${id === selected ? 'checked' : ''}><span><strong>${name}</strong><small>${description}</small></span><span class="choice-badge${ready ? ' ready' : ''}">${badge}</span></label>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect your model · OpenAGI</title><style>
${designTokens}
body { margin:0; background:var(--panel); color:var(--text); font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; }
a { color:var(--accent); text-decoration:none; } a:hover { text-decoration:underline; }
.setup-top { display:flex; align-items:center; justify-content:flex-end; max-width:1160px; margin:auto; padding:28px 32px; }
.setup-top>a { color:var(--muted); font-size:12px; }
.setup-layout { max-width:1000px; margin:52px auto; padding:0 32px; display:grid; grid-template-columns:270px minmax(0,1fr); gap:72px; }
.setup-context { padding-top:24px; }
.eyebrow { color:var(--accent); font-size:12px; font-weight:600; margin:0 0 16px; }
.setup-context h1 { font-size:34px; line-height:1.15; letter-spacing:-1.1px; font-weight:600; margin:0 0 20px; }
.setup-context p { color:var(--muted); line-height:1.7; }
.setup-steps { list-style:none; padding:0; margin:36px 0; display:grid; gap:20px; }
.setup-steps li { display:flex; align-items:center; gap:12px; color:var(--muted); font-size:13px; }
.setup-steps span { display:grid; place-items:center; height:26px; width:26px; border:1px solid var(--line); border-radius:50%; font-size:11px; }
.setup-steps li[aria-current="step"] { color:var(--text); font-weight:600; }
.setup-steps li[aria-current="step"] span { background:var(--accent); border-color:var(--accent); color:var(--primary-foreground); }
.setup-card { padding:36px; background:var(--bg); border:1px solid var(--line); border-radius:16px; box-shadow:var(--shadow-sm); min-width:0; }
.setup-card h2 { font-size:23px; line-height:1.3; letter-spacing:-.6px; font-weight:600; margin:0 0 8px; }
.subtext { color:var(--muted); margin:0 0 24px; font-size:13px; }
.model-options { display:grid; gap:10px; }
.model-choice { display:flex; gap:12px; align-items:center; border:1px solid var(--line); border-radius:9px; padding:15px; cursor:pointer; }
.model-choice:has(input:checked) { border-color:var(--accent); background:var(--accent-soft); }
.model-choice input { accent-color:var(--accent); margin:0; flex-shrink:0; }
.model-choice strong { display:block; font-size:13px; font-weight:600; }
.model-choice small { display:block; color:var(--muted); font-size:12px; margin-top:3px; }
.choice-badge { font-size:10px; color:var(--muted); margin-left:auto; white-space:nowrap; }
.choice-badge.ready { color:var(--accent); font-weight:600; }
.field { display:block; font-size:12px; font-weight:600; margin:20px 0 7px; }
input[type=password],input[type=text],input[type=url],input[type=number],select { width:100%; background:var(--bg); border:1px solid var(--line); border-radius:7px; padding:11px 12px; color:var(--text); font-size:13px; }
.saved { color:var(--muted); display:block; font-size:11px; font-weight:400; margin:4px 0; }
.hint { color:var(--muted); font-size:12px; margin:8px 0; }
.note { background:var(--panel); border-radius:8px; padding:16px; margin:20px 0; color:var(--muted); font-size:12px; line-height:1.7; }
.note strong { color:var(--text); } .note code { font-size:11px; color:var(--text); overflow-wrap:anywhere; }
fieldset { border:0; padding:0; margin:0; min-width:0; }
details { margin-top:22px; font-size:12px; color:var(--muted); } summary { cursor:pointer; }
.actions { display:flex; align-items:center; justify-content:space-between; gap:12px; margin-top:28px; padding-top:22px; border-top:1px solid var(--line); }
button,.primary-link { border:1px solid var(--line); background:var(--bg); color:var(--text); border-radius:7px; padding:10px 16px; cursor:pointer; font-weight:550; font-size:13px; display:inline-block; text-align:center; }
button.primary,.primary-link { background:var(--accent); border-color:var(--accent); color:var(--primary-foreground); }
button:disabled { opacity:.55; cursor:wait; } .actions .back { border:0; padding-left:0; color:var(--muted); }
.footnote { text-align:center; color:var(--muted); font-size:11px; margin:18px 0 0; }
#output { margin-top:20px; padding:14px; background:var(--panel); border:1px solid var(--line); border-radius:8px; font-size:12px; overflow-wrap:anywhere; }
#output.error { color:var(--err); } .ready-mark { color:var(--accent); display:grid; place-items:center; width:44px; height:44px; border-radius:50%; background:var(--accent-soft); font-size:22px; margin-bottom:20px; }
.ready-list { display:grid; gap:16px; margin:28px 0; color:var(--muted); font-size:13px; }
.ready-list strong { color:var(--text); display:block; font-weight:550; margin-bottom:3px; }
.inline-switch { border:0; background:transparent; color:var(--accent); padding:0; font:inherit; font-weight:600; text-decoration:underline; cursor:pointer; }
.quick-starts { margin:24px 0; }
.quick-starts h3 { font-size:12px; font-weight:600; color:var(--muted); text-transform:uppercase; letter-spacing:.04em; margin:0 0 10px; }
.quick-start-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:10px; }
.quick-start-btn { text-align:left; padding:12px 14px; border:1px solid var(--line); border-radius:9px; background:var(--panel); color:var(--text); cursor:pointer; display:block; width:100%; }
.quick-start-btn:hover { border-color:var(--accent); background:var(--accent-soft); }
.quick-start-btn strong { display:block; font-size:13px; font-weight:600; margin-bottom:3px; }
.history-actions { display:flex; align-items:center; flex-wrap:wrap; gap:12px; margin-top:12px; }
.history-sources { display:flex; flex-wrap:wrap; gap:8px 14px; margin:8px 0; }
.history-sources label { display:inline-flex; align-items:center; gap:5px; }
.quick-start-btn small { display:block; font-size:11px; color:var(--muted); font-weight:400; line-height:1.45; }
.token-actions { display:flex; gap:8px; align-items:center; margin-top:8px; } .token-actions button { flex-shrink:0; }
@media(max-width:760px) { .setup-top { padding:20px; } .setup-layout { margin:12px auto 32px; grid-template-columns:1fr; gap:16px; padding:0 20px; max-width:600px; } .setup-context { padding:0; } .setup-context h1 { font-size:28px; margin-bottom:12px; } .setup-context>p:not(.eyebrow) { display:none; } .setup-steps { display:flex; margin:22px 0 12px; gap:20px; } .setup-steps li { gap:7px; font-size:12px; } .setup-steps span { height:22px; width:22px; } .setup-card { padding:24px; } .choice-badge { display:none; } .quick-start-grid { grid-template-columns:1fr; } }
</style></head><body>
<header class="setup-top"><a href="https://github.com/Spshulem/openAGI/blob/main/docs/INSTALL.md" target="_blank" rel="noopener noreferrer">Setup guide ↗</a></header>
<main class="setup-layout"><aside class="setup-context"><p class="eyebrow">A little setup. A lot of possibility.</p><h1>Your agent.<br>Your choice of model.</h1><p>Start with a model that works for you. Then we’ll help you put it to work, one conversation at a time.</p>
<ol class="setup-steps" aria-label="Setup progress"><li aria-current="step"><span>1</span>Choose</li><li><span>2</span>Connect</li><li><span>3</span>Start</li></ol><p class="hint">Keys stay on your agent’s host. Requests go to the model you choose.</p></aside>
<div><form class="setup-card" id="form" data-selected="${selected}" data-new-plan="${planDefault}" data-guide-preset="${guidesNewInstall}" data-has-auth="${Boolean(existingEnv.OPENAGI_AUTH_TOKEN)}"><input type="hidden" name="OPENAGI_AUTH_TOKEN" id="tokenInput" value="${escape(proposedToken)}">
<section data-step="0"><h2>Choose your model</h2><p class="subtext">Use a subscription already signed in on your OpenAGI hub, an API key, or a local model.</p><div class="model-options">
${choice('claude-cli','Claude Code',claudeReady ? 'Signed in on your hub · uses your Claude plan' : 'Sign in to the Claude CLI on your hub',claudeBadge,claudeReady)}${choice('codex-cli','Codex',codexReady ? 'Signed in on your hub · uses your ChatGPT plan' : 'Sign in to the Codex CLI on your hub',codexBadge,codexReady)}${choice('chatgpt','ChatGPT plan','Connect an eligible ChatGPT account',chatgptReady ? 'Ready ($0 API key)' : 'Sign in',chatgptReady)}${choice('anthropic','Anthropic','Claude with your API key','Cloud')}${choice('openai','OpenAI','GPT with your API key','Cloud')}${choice('local','Local model','Ollama, LM Studio, or a compatible server','Your computer')}${choice('on-device','Apple Intelligence','Built-in model on a compatible Mac or iPhone','No API key')}
</div>${planDefault && (claudeReady || codexReady || chatgptReady) ? '<p class="hint">A signed-in plan is selected. No paid API fallback is enabled.</p>' : ''}<div class="actions"><span class="hint">You can change this later.</span><button class="primary" type="button" id="chooseNext">Continue →</button></div></section>
<section data-step="1" hidden><h2 id="connectTitle">Connect your model</h2><p class="subtext" id="connectDescription">We’ll check the connection before you start chatting.</p>
<fieldset data-provider="anthropic" disabled hidden><label class="field" for="anthropicKey">Anthropic API key ${saved('ANTHROPIC_API_KEY')}</label><input id="anthropicKey" data-saved-key="${Boolean(existingEnv.ANTHROPIC_API_KEY)}" aria-describedby="output" name="ANTHROPIC_API_KEY" type="password" autocomplete="off" placeholder="sk-ant-…"><p class="hint">Get a key at <a href="https://console.anthropic.com/" target="_blank" rel="noopener noreferrer">console.anthropic.com ↗</a>. API usage is billed separately from a Claude subscription.</p><details><summary>Model options</summary><label class="field" for="anthropicModel">Model</label><input id="anthropicModel" name="ANTHROPIC_MODEL" type="text" value="${value('ANTHROPIC_MODEL','claude-opus-5-6')}"></details></fieldset>
<fieldset data-provider="openai" disabled hidden><label class="field" for="openaiKey">OpenAI API key ${saved('OPENAI_API_KEY')}</label><input id="openaiKey" data-saved-key="${Boolean(existingEnv.OPENAI_API_KEY)}" aria-describedby="output" name="OPENAI_API_KEY" type="password" autocomplete="off" placeholder="sk-…"><p class="hint">Get a key at <a href="https://platform.openai.com/api-keys" target="_blank" rel="noopener noreferrer">platform.openai.com ↗</a>. API usage is billed separately from ChatGPT. To use an eligible ChatGPT subscription, choose ChatGPT plan instead.</p><details><summary>Model options</summary><label class="field" for="openaiModel">Model</label><input id="openaiModel" name="OPENAI_MODEL" type="text" value="${value('OPENAI_MODEL',DEFAULT_OPENAI_MODEL)}"><label class="field" for="openaiBaseUrl">Responses-compatible base URL</label><input id="openaiBaseUrl" name="OPENAI_BASE_URL" type="url" value="${value('OPENAI_BASE_URL','https://api.openai.com/v1')}"><p class="hint">Use the endpoint and model supplied by your provider. An OpenRouter key cannot use the default OpenAI endpoint.</p></details></fieldset>
<fieldset data-provider="local" disabled hidden><label class="field" for="localUrl">Model server URL</label><input id="localUrl" name="OPENAGI_LOCAL_BASE_URL" type="url" value="${value('OPENAGI_LOCAL_BASE_URL','http://localhost:11434/v1')}" required><label class="field" for="localModel">Installed model name</label><input id="localModel" name="OPENAGI_LOCAL_MODEL" type="text" value="${value('OPENAGI_LOCAL_MODEL')}" placeholder="e.g. llama3.2" required><div class="note"><strong>Using Ollama?</strong><br>Start <a href="https://ollama.com/download" target="_blank" rel="noopener noreferrer">Ollama</a>, run <code>ollama pull llama3.2</code>, then enter <code>llama3.2</code> above. For LM Studio, start its local server and use its URL ending in <code>/v1</code>.<br>Choose a model with tool support to let your agent take actions. Screen tools also require a model with vision support.</div><details><summary>Server authentication (optional)</summary><label class="field" for="localKey">Server API key ${saved('OPENAGI_LOCAL_API_KEY')}</label><input id="localKey" name="OPENAGI_LOCAL_API_KEY" type="password" autocomplete="off" placeholder="Only if your server requires one"></details></fieldset>
<fieldset data-provider="on-device" disabled hidden><div class="note"><strong>Apple Intelligence</strong><p id="appleAvailability">Checking the native model connection…</p>Requires the OpenAGI Mac or iPhone app, macOS 26 or iOS 26, a compatible device, and Apple Intelligence enabled with its model downloaded. Small on-device models have a shorter context and a smaller tool set.</div><p class="hint">No API key or cloud model account is required.</p></fieldset>
<fieldset data-provider="claude-cli" disabled hidden><div class="note" id="claudePlanNote">${claudeConnectNote}</div><button type="button" data-recheck-plan="claude">Re-check sign-in</button>${cliModelOptions('claude', detectedProviders?.claudeModels, detectedProviders?.claudeModel)}<p class="hint">Already set up with <code>openagi provider use claude-cli</code>? Connect &amp; verify checks it again and saves your dashboard login.</p></fieldset>
<fieldset data-provider="codex-cli" disabled hidden><div class="note" id="codexPlanNote">${codexConnectNote}</div><button type="button" data-recheck-plan="codex">Re-check sign-in</button>${cliModelOptions('codex', detectedProviders?.codexModels, detectedProviders?.codexModel)}<p class="hint">Already set up with <code>openagi provider use codex-cli</code>? Connect &amp; verify checks it again and saves your dashboard login.</p></fieldset>
<fieldset data-provider="chatgpt" disabled hidden><div class="note">Sign in to connect your eligible ChatGPT plan. No API key required. Your plan’s usage limits apply.</div><button type="button" id="chatgptSignIn">Continue with ChatGPT</button><p class="hint" id="signInStatus">Return here after signing in, then check the connection.</p></fieldset>
${!existingEnv.OPENAGI_AUTH_TOKEN ? `<details id="bootstrapAccess" hidden open><summary>Save your dashboard login</summary><p class="hint">Native models and ChatGPT sign-in need a dashboard login before model verification. Copy this token now so you can return even if the connection fails. Keep it private.</p><div class="token-actions"><input type="password" readonly value="${escape(proposedToken)}" aria-label="Dashboard access token"><button type="button" data-copy-token>Copy</button></div></details>` : ''}
<div class="note"><strong>Supervisor autonomy &amp; shared Hub Voice</strong><br>Choose how much routine work runs automatically and whether Voice is shared across all paired Macs, phones, and Even G2 glasses. <strong>Hard Red Lines</strong> (PR merges, deploys, external sends, spend, destructive deletes, credentials) always ask first.<label class="field" for="setupPreset" style="margin-top:12px;">Default profile</label><select id="setupPreset"><option value="recommended" ${!isConservative ? 'selected' : ''}>Automate routine fixes and enable shared Hub Voice</option><option value="conservative" ${isConservative ? 'selected' : ''}>Plan only (recommended) — Ask before follow-ups</option></select><label class="field" for="setupAgentLocation">Default runtime for new coding sessions</label><select id="setupAgentLocation" name="OPENAGI_DEFAULT_AGENT_LOCATION"><option value="openagi" ${initialAgentLocation === 'openagi' ? 'selected' : ''}>OpenAGI native (recommended)</option><option value="paseo" ${initialAgentLocation === 'paseo' ? 'selected' : ''}>Paseo (linked coding daemon)</option></select><p class="hint">Paseo must be installed and running on the coding host. Existing chats and imported history are unchanged.</p><details style="margin-top:12px;"><summary>Customize autonomy &amp; voice options</summary><label class="field" for="setupFleetMode">Background scans</label><select id="setupFleetMode" name="OPENAGI_FLEET_MODE"><option value="auto" ${initialFleetMode === 'auto' ? 'selected' : ''}>Auto</option><option value="propose" ${initialFleetMode === 'propose' ? 'selected' : ''}>Propose</option><option value="observe" ${initialFleetMode === 'observe' ? 'selected' : ''}>Observe (read-only)</option></select><label class="field" for="setupAutoApprove">Direct chat actions</label><select id="setupAutoApprove" name="OPENAGI_SUPERVISOR_AUTO_APPROVE"><option value="true" ${initialAutoApprove === 'true' ? 'selected' : ''}>Auto</option><option value="false" ${initialAutoApprove === 'false' ? 'selected' : ''}>Ask ('yes NN' confirmation)</option></select><label class="field" for="setupAutoSlices">Routine auto-fixes (CI/tests, PR review, lockfile rebases)</label><select id="setupAutoSlices" name="OPENAGI_SUPERVISOR_AUTO_SLICES"><option value="all" ${initialAutoSlices === 'all' ? 'selected' : ''}>Auto for all 3 routine slices</option>${!['all', 'none'].includes(initialAutoSlices) ? `<option value="${escape(initialAutoSlices)}" selected>Custom (${escape(initialAutoSlices)})</option>` : ''}<option value="none" ${initialAutoSlices === 'none' ? 'selected' : ''}>Ask before routine fixes</option></select><label class="field" for="setupNudges">Default nudges for new goals</label><select id="setupNudges" name="OPENAGI_SUPERVISOR_NUDGES"><option value="resume_owner" ${initialNudges === 'resume_owner' ? 'selected' : ''}>Auto-resume new goals</option><option value="propose_only" ${initialNudges === 'propose_only' ? 'selected' : ''}>Propose only for new goals</option><option value="none" ${initialNudges === 'none' ? 'selected' : ''}>Off for new goals (existing goals keep their setting)</option></select><label class="field" for="setupCadence">Check-in cadence</label><select id="setupCadence" name="OPENAGI_SUPERVISOR_CADENCE"><option value="quiet_until_ready" ${initialCadence === 'quiet_until_ready' ? 'selected' : ''}>Quiet until ready</option><option value="balanced" ${initialCadence === 'balanced' ? 'selected' : ''}>Balanced</option><option value="detailed" ${initialCadence === 'detailed' ? 'selected' : ''}>Detailed</option><option value="off" ${initialCadence === 'off' ? 'selected' : ''}>Off</option></select><label class="field" for="setupHubVoice">Shared Hub Voice (Mac, iPhone, Android &amp; Even G2)</label><select id="setupHubVoice" name="OPENAGI_VOICE"><option value="1" ${initialVoice === '1' ? 'selected' : ''}>On</option><option value="0" ${initialVoice === '0' ? 'selected' : ''}>Off</option></select></details></div>
<div class="actions"><button class="back" type="button" id="connectBack">← Back</button><button class="primary" type="submit" id="saveBtn">Connect & verify →</button></div><p class="hint">Verification sends one short test message to your selected model.</p></section>
<section data-step="2" hidden><div class="ready-mark" aria-hidden="true">✓</div><h2>Your agent is ready.</h2><p class="subtext" id="verifiedModel"></p><div class="ready-list"><div><strong>Start with one useful result</strong>Open Supervisor, choose Scan now, and review Needs you. Ask what’s active, blocked, or waiting for your decision.</div><div><strong>Make it yours over time</strong>Add memory, tools, coding agents, or other devices when you need them.</div></div><div class="quick-starts"><h3>Existing coding conversations</h3>
<div class="note"><strong>Watch in place</strong><p>See recent work from supported coding apps in Supervisor. Your conversations stay with their original apps; there is no history import.</p><a href="/fleet#otherH">Open Supervisor</a></div>
<details><summary>Import a copy of history instead</summary><p class="hint">Choose sources, preview what will be copied, then confirm. OpenAGI strips known secrets and leaves the source histories intact.</p>
<div class="history-sources">${[['paseo','Paseo'],['codex','Codex'],['claude','Claude Code'],['cursor','Cursor'],['conductor','Conductor'],['antigravity','Antigravity'],['opencode','OpenCode']].map(([id,label])=>`<label><input type="checkbox" data-history-source value="${id}" checked> ${label}</label>`).join('')}</div>
<label><input id="archivedHistory" type="checkbox"> Include archived conversations</label>
<p id="historyStatus" class="hint" role="status" aria-live="polite"></p>
<div class="history-actions"><button id="previewHistory" type="button">Preview import</button><button id="runHistory" type="button" hidden>Import previewed history</button></div>
</details></div><div class="quick-starts"><h3>Zero-to-one quick starts</h3><div class="quick-start-grid">${quickStarts.map(q => `<button type="button" class="quick-start-btn" data-quickstart="${escape(q.id)}" data-prompt="${escape(q.prompt)}"><strong>${escape(q.title)}</strong><small>${escape(q.subtitle)}</small></button>`).join('')}</div></div><details open><summary>Save your dashboard access</summary><p class="hint">We auto-generated a strong one for this dashboard. Save this token to sign in from another browser. Keep it private; don’t paste it into chat. You can find it again in Model &amp; settings while signed in.</p><div class="token-actions"><input id="tokenView" type="password" readonly value="${escape(proposedToken)}" aria-label="Dashboard access token"><button id="copyToken" data-copy-token type="button">Copy</button></div></details><div class="actions"><button class="back" type="button" id="readyBack">← Change model</button><a class="primary-link" href="/?tab=chat&onboarding=1">Meet your agent →</a></div></section>
<div id="output" role="status" aria-live="polite" hidden></div></form><p class="footnote">Screen access and connected accounts are optional.</p>${existingEnv.OPENAGI_AUTH_TOKEN ? '<p class="footnote"><a href="/">Back to workspace</a> · <a href="/setup?advanced=1">Advanced settings</a></p>' : ''}</div></main>
<script>(${setupClient.toString()})();</script></body></html>`;
}

function setupClient() {
  const form = document.getElementById('form');
  const output = document.getElementById('output');
  const button = document.getElementById('saveBtn');
  let busy = false;
  const provider = () => form.querySelector('input[name="OPENAGI_PROVIDER"]:checked').value;
  const selectedValues = () => Object.fromEntries([...new FormData(form)].filter(([, v]) => v !== ''));
  const show = step => {
    form.querySelectorAll('[data-step]').forEach(el => { el.hidden = Number(el.dataset.step) !== step; });
    document.querySelectorAll('.setup-steps li').forEach((el, i) => {
      if (i === step) el.setAttribute('aria-current', 'step'); else el.removeAttribute('aria-current');
    });
    output.hidden = true;
    form.querySelector('[data-step="' + step + '"] h2').focus({ preventScroll: true });
  };
  const message = (text, error = false) => { output.hidden = false; output.textContent = text; output.className = error ? 'error' : ''; };
  const post = async (path, body) => {
    const res = await fetch(path, { method:'POST', headers:{ 'content-type':'application/json' }, body:JSON.stringify(body) });
    const data = await res.json();
    if (!res.ok || data.ok === false) throw new Error(data.message || data.error || 'Could not connect. Check your settings and try again.');
    return data;
  };
  const save = async () => {
    const values = selectedValues();
    const planDefaults = form.dataset.newPlan === 'true' && ['claude-cli','codex-cli','chatgpt'].includes(values.OPENAGI_PROVIDER)
      ? { OPENAGI_FALLBACK_PROVIDERS: 'none' } : {};
    await post('/setup/save', { ...values, ...planDefaults, setupModel: true });
    document.cookie = 'openagi_token=' + encodeURIComponent(values.OPENAGI_AUTH_TOKEN) + '; path=/; max-age=2592000; SameSite=Strict';
  };
  const bootstrapAuth = async () => {
    if (form.dataset.hasAuth === 'true') return;
    const token = document.getElementById('tokenInput').value;
    await post('/setup/save', { OPENAGI_AUTH_TOKEN: token });
    document.cookie = 'openagi_token=' + encodeURIComponent(token) + '; path=/; max-age=2592000; SameSite=Strict';
    form.dataset.hasAuth = 'true';
  };
  const configure = async () => {
    const p = provider();
    const access = document.getElementById('bootstrapAccess');
    if (access) access.hidden = !['on-device','chatgpt'].includes(p);
    if (form.dataset.guidePreset === 'true' && !autonomyCustomized) applyPreset(['claude-cli','codex-cli','chatgpt'].includes(p), true);
    const names = { anthropic:'Anthropic', openai:'OpenAI', local:'your local model', 'on-device':'Apple Intelligence', chatgpt:'your ChatGPT plan', 'claude-cli':'Claude Code', 'codex-cli':'Codex' };
    document.getElementById('connectTitle').textContent = 'Connect ' + names[p];
    form.querySelectorAll('[data-provider]').forEach(el => { el.hidden = el.dataset.provider !== p; el.disabled = el.hidden; });
    show(1);
    if (p === 'on-device') {
      try {
        const r = await fetch('/setup/status'); const s = await r.json();
        const unavailable = { 'not-enabled': 'Enable Apple Intelligence in System Settings, then retry.', downloading: 'Apple Intelligence is downloading its model. Let it finish, then retry.', unsupported: 'This device or OS does not support Apple Intelligence. Choose an API or local model instead.' };
        document.getElementById('appleAvailability').textContent = s.onDevice
          ? 'The native model is connected. Ready to verify.'
          : unavailable[s.availability] || 'No native model connected yet. Open the OpenAGI app on this host and enable Apple Intelligence. Connecting below will retry after saving setup.';
      } catch { document.getElementById('appleAvailability').textContent = 'Could not check availability. Open the native app and try connecting.'; }
    }
  };
  document.getElementById('chooseNext').onclick = configure;
  document.getElementById('connectBack').onclick = () => { if (!busy) show(0); };
  document.getElementById('readyBack').onclick = () => show(0);
  const setupPreset = document.getElementById('setupPreset');
  const autonomyFields = ['setupFleetMode', 'setupAutoApprove', 'setupAutoSlices', 'setupNudges', 'setupCadence', 'setupHubVoice'];
  let autonomyCustomized = false;
  const applyPreset = (planOnly, automatic = false) => {
    setupPreset.value = planOnly ? 'conservative' : 'recommended';
    const values = planOnly
      ? ['propose', 'false', 'none', 'propose_only', automatic ? 'quiet_until_ready' : 'balanced', '0']
      : ['auto', 'true', 'all', 'resume_owner', 'quiet_until_ready', '1'];
    autonomyFields.forEach((id, index) => { document.getElementById(id).value = values[index]; });
  };
  setupPreset.onchange = () => {
    autonomyCustomized = true;
    applyPreset(setupPreset.value === 'conservative');
  };
  autonomyFields.forEach(id => {
    document.getElementById(id).onchange = () => { autonomyCustomized = true; };
  });
  form.querySelectorAll('h2').forEach(el => { el.tabIndex = -1; });
  form.onsubmit = async event => {
    event.preventDefault(); if (busy) return;
    const key = document.getElementById(provider() === 'openai' ? 'openaiKey' : provider() === 'anthropic' ? 'anthropicKey' : 'noKeyRequired');
    if (key && !key.value.trim() && key.dataset.savedKey !== 'true') {
      message('Enter your ' + (provider() === 'openai' ? 'OpenAI' : 'Anthropic') + ' API key to continue.', true);
      key.setAttribute('aria-invalid', 'true'); key.focus(); return;
    }
    if (key) key.removeAttribute('aria-invalid');
    busy = true; button.disabled = true;
    document.getElementById('connectBack').disabled = true;
    message('Checking the model connection. This can take a moment…');
    try {
      if (['on-device','chatgpt'].includes(provider())) await bootstrapAuth();
      const result = await post('/setup/test', { ...selectedValues(), setupModel: true });
      await save();
      document.getElementById('verifiedModel').textContent = result.model + ' answered successfully. You’re connected.';
      show(2);
    } catch (error) { message(error.message + ' You can edit these settings and retry.', true); }
    finally { busy = false; button.disabled = false; document.getElementById('connectBack').disabled = false; }
  };
  document.getElementById('chatgptSignIn').onclick = async () => {
    const signIn = document.getElementById('chatgptSignIn');
    const popup = window.open('about:blank','_blank');
    try {
      signIn.disabled = true; await bootstrapAuth();
      const auth = await post('/auth/chatgpt/start', { returnTo:'setup' });
      if (!auth.authorizeUrl) throw new Error('Sign-in could not start.');
      if (popup) { popup.opener = null; popup.location.href = auth.authorizeUrl; }
      else {
        const link = document.createElement('a'); link.href = auth.authorizeUrl; link.target = '_blank'; link.rel = 'noopener noreferrer'; link.textContent = 'Open ChatGPT sign-in';
        document.getElementById('signInStatus').replaceChildren(link);
      }
    } catch (error) { popup?.close(); message(error.message, true); }
    finally { signIn.disabled = false; }
  };
  const query = new URLSearchParams(window.location.search);
  if (query.get('provider') === 'chatgpt') {
    form.querySelector('input[name="OPENAGI_PROVIDER"][value="chatgpt"]').checked = true;
    void configure();
    if (query.has('error')) {
      message('ChatGPT sign-in did not finish. Continue with ChatGPT to try again, or choose another model.', true);
    } else if (form.dataset.hasAuth === 'true') {
      fetch('/auth/chatgpt/status').then(r => r.ok ? r.json() : null).then(status => {
        if (status?.signedIn && status?.planEnabled) {
          document.getElementById('signInStatus').textContent = 'ChatGPT is connected. Connect & verify below to finish setting up your agent.';
        }
      }).catch(() => {});
    }
  }
  form.querySelectorAll('[data-copy-token]').forEach(copy => { copy.onclick = async () => {
    try { await navigator.clipboard.writeText(document.getElementById('tokenInput').value); copy.textContent = 'Copied'; }
    catch { const input = copy.parentElement.querySelector('input'); input.type = 'text'; input.select(); }
  }; });
  form.querySelectorAll('[data-recheck-plan]').forEach(btn => {
    btn.onclick = async () => {
      const id = btn.dataset.recheckPlan;
      btn.disabled = true;
      try {
        const response = await fetch('/setup/status', { cache: 'no-store' });
        if (!response.ok) throw new Error('Could not check sign-in on the hub.');
        const status = (await response.json())[id + 'Cli'];
        const name = id === 'claude' ? 'Claude Code' : 'Codex';
        if (!status?.available) {
          message('No signed-in ' + name + ' plan found on the hub yet. Follow the sign-in steps above, then re-check.', true);
          return;
        }
        document.getElementById(id + 'PlanNote').textContent = name + ' is signed in on your hub. Your plan limits apply.';
        const select = document.getElementById(id + 'CliModel');
        const current = select.value;
        const options = status.models || [];
        if (options.length) {
          select.replaceChildren(...options.map(model => new Option(model.label, model.id)));
          select.value = options.some(model => model.id === current) ? current : status.model;
        }
        message('Sign-in confirmed. Connect & verify to use this plan.');
      } catch (error) { message(error.message, true); }
      finally { btn.disabled = false; }
    };
  });
  form.querySelectorAll('[data-switch-provider]').forEach(btn => {
    btn.onclick = () => {
      const target = btn.dataset.switchProvider;
      const radio = form.querySelector('input[name="OPENAGI_PROVIDER"][value="' + target + '"]');
      if (radio) { radio.checked = true; void configure(); }
    };
  });
  const sources = [...form.querySelectorAll('[data-history-source]')];
  const archived = document.getElementById('archivedHistory');
  const previewButton = document.getElementById('previewHistory');
  const importButton = document.getElementById('runHistory');
  const historyStatus = document.getElementById('historyStatus');
  let previewed = null;
  const resetPreview = () => {
    previewed = null;
    importButton.hidden = true;
    historyStatus.textContent = '';
  };
  for (const control of [...sources, archived]) control.onchange = resetPreview;
  const withHistoryControlsDisabled = async action => {
    const controls = [...sources, archived, previewButton, importButton];
    controls.forEach(control => { control.disabled = true; });
    try { await action(); }
    catch (error) { historyStatus.textContent = error.message; }
    finally { controls.forEach(control => { control.disabled = false; }); }
  };
  previewButton.onclick = () => withHistoryControlsDisabled(async () => {
    resetPreview();
    const chosen = sources.filter(control => control.checked).map(control => control.value);
    if (!chosen.length) { historyStatus.textContent = 'Select at least one source.'; return; }
    const request = { sources: chosen, selection: { includeArchived: archived.checked } };
    historyStatus.textContent = 'Scanning selected sources…';
    const { preview } = await post('/coding/api/import/preview', request);
    const { newChats = 0, updatedChats = 0, dedupedAliases = 0 } = preview.counts;
    historyStatus.textContent = newChats || updatedChats || dedupedAliases
      ? newChats + ' new, ' + updatedChats + ' updated, ' + dedupedAliases + ' duplicates matched. Review before importing.'
      : 'No conversations to import from these sources.';
    if (newChats || updatedChats || dedupedAliases) {
      previewed = { ...request, jobId: preview.jobId };
      importButton.hidden = false;
    }
  });
  importButton.onclick = () => withHistoryControlsDisabled(async () => {
    if (!previewed) return;
    historyStatus.textContent = 'Importing selected history…';
    const request = previewed;
    previewed = null;
    importButton.hidden = true;
    const { job } = await post('/coding/api/import/run', request);
    if (job.status !== 'completed') throw new Error('Import did not complete. Preview the sources again to retry.');
    const count = (job.counts?.newChats || 0) + (job.counts?.updatedChats || 0);
    historyStatus.textContent = 'Imported ' + count + (count === 1 ? ' conversation.' : ' conversations.');
  });
  form.querySelectorAll('[data-quickstart]').forEach(btn => {
    btn.onclick = () => {
      const prompt = btn.dataset.prompt || '';
      try { if (prompt) sessionStorage.setItem('openagi.setupDraft', prompt); } catch {}
      window.location.href = '/?tab=chat&onboarding=1';
    };
  });
}
