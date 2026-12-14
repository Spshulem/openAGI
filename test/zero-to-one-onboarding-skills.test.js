import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { DEFAULT_SUPERVISOR_SKILLS, seedSupervisorSkills } from "../src/supervisor-skills.js";
import { SkillRegistry } from "../src/skills.js";
import { GET_STARTED_FLOWS, GET_STARTED_GUIDANCE } from "../src/get-started.js";
import { renderModelSetup } from "../src/model-setup-ui.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("supervisor-onboarding is seeded in DEFAULT_SUPERVISOR_SKILLS and all 5 skills have zero hardcoded Spencer leaks", (t) => {
  const names = DEFAULT_SUPERVISOR_SKILLS.map((s) => s.name);
  assert.equal(DEFAULT_SUPERVISOR_SKILLS.length, 5);
  assert.ok(names.includes("supervisor-onboarding"));

  for (const skill of DEFAULT_SUPERVISOR_SKILLS) {
    assert.doesNotMatch(skill.description, /\bSpencer\b/i, `${skill.name} description leaked Spencer`);
    assert.doesNotMatch(skill.instructions, /\bSpencer\b/i, `${skill.name} instructions leaked Spencer`);
  }

  const onboarding = DEFAULT_SUPERVISOR_SKILLS.find((s) => s.name === "supervisor-onboarding");
  assert.match(onboarding.description, /Zero-to-one/i);
  assert.match(onboarding.instructions, /POST \/fleet\/api\/bootstrap/);
  assert.match(onboarding.instructions, /fleet_portfolio/);
  assert.match(onboarding.instructions, /GET \/coding\/api\/discover/);
  for (const harness of ["paseo", "codex", "claude", "cursor", "conductor", "antigravity", "opencode"]) {
    assert.ok(onboarding.instructions.includes(harness), `supervisor-onboarding missing harness: ${harness}`);
  }
  assert.match(onboarding.instructions, /fleet_organize_project/);
  assert.match(onboarding.instructions, /--prefix ~\/\.local/);
  assert.match(onboarding.instructions, /NEVER.*secrets|keys in chat/i);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-z2o-skills-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const skills = new SkillRegistry({ dirs: [path.join(dir, "skills")] });
  const report = seedSupervisorSkills(dir, { skillsRegistry: skills });
  assert.equal(report.length, 5);
  assert.ok(report.every((entry) => entry.status === "created" && entry.loaded === true));
  assert.equal(skills.has("supervisor-onboarding"), true);
});

test("examples/skills/onboarding-setup/SKILL.md covers all 7 harnesses, Day-1 bootstrap, $0 CLI credits, and zero-to-one playbooks", () => {
  const text = fs.readFileSync(path.join(REPO, "examples", "skills", "onboarding-setup", "SKILL.md"), "utf8");
  for (const harness of ["paseo", "codex", "claude", "cursor", "conductor", "antigravity", "opencode"]) {
    assert.ok(text.toLowerCase().includes(harness), `onboarding-setup/SKILL.md missing harness: ${harness}`);
  }
  assert.match(text, /POST \/fleet\/api\/bootstrap/);
  assert.match(text, /GET \/coding\/api\/discover/);
  assert.match(text, /\$0/);
  assert.match(text, /--prefix ~\/\.local/);
  assert.match(text, /Zero-to-One Onboarding Playbooks/i);
  assert.match(text, /Audit & Map Projects/i);
  assert.match(text, /Learn How I Work/i);
  assert.match(text, /Set Up Workspace & Daily Briefs/i);
  assert.match(text, /Import Agent Chats/i);
  assert.match(text, /Single-Writer/i);
});

test("skills/openagi-setup/SKILL.md is v1.1.0 with matching body version, --prefix ~/.local guidance, and zero-to-one handback options", () => {
  const skill = fs.readFileSync(path.join(REPO, "skills", "openagi-setup", "SKILL.md"), "utf8");
  const front = /^---\n([\s\S]*?)\n---\n/.exec(skill);
  assert.ok(front, "frontmatter required");
  assert.match(front[1], /^\s+version: 1\.1\.0$/m);
  assert.ok(skill.includes("Skill version: 1.1.0"), "body version must match 1.1.0");
  assert.match(skill, /--prefix ~\/\.local/);
  assert.match(skill, /Keychain/i);
  assert.match(skill, /POST \/fleet\/api\/bootstrap/);
  assert.match(skill, /Audit & map/i);
  assert.match(skill, /Learn how you work/i);
  assert.match(skill, /daily briefs/i);
  assert.match(skill, /Import existing agent chats/i);
  assert.match(skill, /Cursor/i);
});

test("GET_STARTED_FLOWS includes audit-projects and workspace-briefs alongside all existing flows", () => {
  const ids = GET_STARTED_FLOWS.map((f) => f.id);
  for (const id of ["chat", "audit-projects", "workspace-briefs", "memory", "agents", "screen", "devices", "build"]) {
    assert.ok(ids.includes(id), `GET_STARTED_FLOWS missing flow: ${id}`);
  }
  assert.equal(ids.indexOf("audit-projects"), ids.indexOf("chat") + 1);
  assert.equal(ids.indexOf("workspace-briefs"), ids.indexOf("chat") + 2);
  assert.match(GET_STARTED_GUIDANCE, /POST \/fleet\/api\/bootstrap/);
  assert.match(GET_STARTED_GUIDANCE, /Cursor/);
  assert.match(GET_STARTED_GUIDANCE, /\$0 API-key/);
});

test("renderModelSetup shows Installed · sign in for unsigned CLIs, zero-sudo install guidance, and zero-to-one quick starts on Step 2", (t) => {
  // 1. Installed-but-unsigned CLI detection via real temp PATH + empty HOME
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-z2o-setup-ui-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  for (const binName of ["claude", "codex"]) {
    fs.writeFileSync(path.join(binDir, binName), "#!/bin/sh\necho ok\n", { mode: 0o755 });
  }

  const installedHtml = renderModelSetup({
    proposedToken: "tok_installed",
    existingEnv: { PATH: binDir, HOME: dir }
  });
  assert.equal((installedHtml.match(/Installed · sign in/g) ?? []).length, 2);
  assert.match(installedHtml, /Claude Code CLI is installed/);
  assert.match(installedHtml, /Codex CLI is installed/);
  assert.match(installedHtml, /<code>claude auth login<\/code>/);
  assert.match(installedHtml, /<code>codex login<\/code>/);

  // 2. Not-installed CLI shows Subscription ($0 API) and user-local --prefix ~/.local Codex guidance
  const freshHtml = renderModelSetup({
    proposedToken: "tok_fresh",
    existingEnv: {},
    detectedProviders: { claudeCli: false, claudeInstalled: false, codexCli: false, codexInstalled: false, chatgpt: false }
  });
  assert.equal((freshHtml.match(/Subscription \(\$0 API\)/g) ?? []).length, 2);
  assert.match(freshHtml, /npm install --prefix ~\/\.local -g @openai\/codex/);
  assert.match(freshHtml, /data-switch-provider="chatgpt"/);

  // 3. Step 2 includes 4 zero-to-one quick-start buttons and preserves primary "Meet your agent →" link
  assert.match(freshHtml, /Zero-to-one quick starts/);
  assert.match(freshHtml, /data-quickstart="audit-projects"/);
  assert.match(freshHtml, /data-quickstart="learn-how-i-work"/);
  assert.match(freshHtml, /data-quickstart="workspace-briefs"/);
  assert.match(freshHtml, /data-quickstart="first-check-in"/);
  assert.match(freshHtml, /<a class="primary-link" href="\/\?tab=chat&onboarding=1">Meet your agent →<\/a>/);
  assert.doesNotThrow(() => new vm.Script(freshHtml.match(/<script>([\s\S]*?)<\/script>/)[1]));

  // 4. Clicking a quick-start button saves openagi.setupDraft to sessionStorage and navigates to /?tab=chat&onboarding=1
  const quickBtn = { dataset: { quickstart: "audit-projects", prompt: "Audit and map all my projects." } };
  const stored = new Map();
  const win = { location: { search: "", href: "/setup" }, open() { return null; } };
  const elements = new Map();
  const el = (id) => {
    if (!elements.has(id)) elements.set(id, { hidden: true, focus() {} });
    return elements.get(id);
  };
  Object.assign(el("form"), {
    dataset: { hasAuth: "true" },
    querySelector: (s) => (s.endsWith(":checked") ? { value: "anthropic" } : el(s)),
    querySelectorAll: (s) => (s === "[data-quickstart]" ? [quickBtn] : [])
  });
  vm.runInNewContext(freshHtml.match(/<script>([\s\S]*?)<\/script>/)[1], {
    document: { getElementById: el, querySelectorAll: () => [], cookie: "" },
    URLSearchParams,
    window: win,
    sessionStorage: { setItem: (k, v) => stored.set(k, v) },
    fetch: async () => ({ ok: true, json: async () => ({}) })
  });
  quickBtn.onclick();
  assert.equal(stored.get("openagi.setupDraft"), "Audit and map all my projects.");
  assert.equal(win.location.href, "/?tab=chat&onboarding=1");
});
