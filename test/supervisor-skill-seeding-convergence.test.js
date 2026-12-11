import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { _resetDataDirCache } from "../src/data-dir.js";
import { createDurableRuntime, createHostedInterface } from "../src/index.js";
import { SkillRegistry } from "../src/skills.js";
import { createSkillFromPrompt, createSkillFromSuggestion, createSkillFromCandidate } from "../src/skill-materialize.js";
import { DEFAULT_SUPERVISOR_SKILLS, formatSupervisorSkillSeedSummary, seedSupervisorSkills } from "../src/supervisor-skills.js";
import { supervisorSkills } from "../src/owner-guidance.js";
import { ownerPrincipal } from "../src/owner-authority.js";

test("skill-materialize writes a newline after closing frontmatter so SkillRegistry loads created skills immediately (2-dir production layout)", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-skill-mat-"));
  const bundledDir = path.join(dir, "bundled");
  const userDir = path.join(dir, "user-skills");
  fs.mkdirSync(bundledDir, { recursive: true });
  fs.mkdirSync(userDir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const skills = new SkillRegistry({ dirs: [bundledDir, userDir] });
  const runtime = { skills };

  const fromPrompt = createSkillFromPrompt({
    runtime,
    name: "supervisor-merge-review",
    description: "Review and merge PRs after owner approval.",
    instructions: "Use for Supervisor PR review and owner-approved merges."
  });
  const fromSuggestion = createSkillFromSuggestion({
    runtime,
    suggestion: {
      id: "sug_1",
      title: "Morning Standup Digest",
      rationale: "Summarize yesterday's work every morning.",
      draftBody: "# Morning Standup\nCheck merged PRs and open blockers."
    }
  });
  const fromCandidate = createSkillFromCandidate({
    runtime,
    candidate: {
      id: "cand_1",
      source: "session-miner",
      proposal: {
        name: "Release Smoke Check",
        description: "Verify health after deploy.",
        body: "- Check /health\n- Check /nodes"
      },
      sequence: { count: 4 }
    }
  });

  // Verify the raw file has a newline after closing `---`
  const promptRaw = fs.readFileSync(fromPrompt.path, "utf8");
  assert.match(promptRaw, /\n---\n\nUse for Supervisor PR review/);

  skills.reload();
  assert.equal(skills.has(fromPrompt.slug), true, "createSkillFromPrompt skill must load after reload");
  assert.equal(skills.has(fromSuggestion.slug), true, "createSkillFromSuggestion skill must load after reload");
  assert.equal(skills.has(fromCandidate.slug), true, "createSkillFromCandidate skill must load after reload");
  assert.equal(skills.skills.get(fromPrompt.slug).body, "Use for Supervisor PR review and owner-approved merges.");

  // Also test the live create_skill tool with overwrite: false (production 2-dir runtime)
  const rtDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-skill-tool-"));
  t.after(() => fs.rmSync(rtDir, { recursive: true, force: true }));
  const rt = createDurableRuntime({ dataDir: rtDir, fleet: false, seedSupervisorSkills: false });
  const created = await rt.tools.invoke(
    "create_skill",
    {
      name: "supervisor-merge-review",
      description: "Owner merge procedure.",
      instructions: "Review diff and checks before owner-approved merge.",
      overwrite: false
    },
    { __owner: ownerPrincipal("owner", "owner"), __turn: { untrusted: false, intent: "save supervisor-merge-review skill", supervisorAutoApprove: true } }
  );
  assert.equal(created.ok, true);
  assert.equal(created.result.verified, true);
  assert.equal(rt.skills.has("supervisor-merge-review"), true);
});

test("legacy skill-materialize files missing the newline after --- recover cleanly without overwriting owner instructions on boot", async (t) => {
  const savedDataDir = process.env.OPENAGI_DATA_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-skill-legacy-"));
  process.env.OPENAGI_DATA_DIR = dir;
  _resetDataDirCache();

  // Reproduce distiller's exact on-disk state:
  // - supervisor-briefing written cleanly via update_skill
  // - supervisor-merge-review, supervisor-follow-through, openagi-ios-duo-design written by legacy create_skill (`---<bodyText>`)
  const writeRaw = (slug, content) => {
    const p = path.join(dir, "skills", slug, "SKILL.md");
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, "utf8");
  };
  writeRaw(
    "supervisor-briefing",
    '---\nname: supervisor-briefing\ndescription: "Phone-friendly Markdown."\ncreatedBy: owner\n---\n\nAlways write clean Markdown.\n'
  );
  writeRaw(
    "supervisor-merge-review",
    '---\nname: supervisor-merge-review\ndescription: "Review and merge pull requests after specific owner approval."\ncreatedBy: user-prompt\ncreatedAt: 2026-11-28T21:42:28.184Z\n---Use for Supervisor PR review and owner-approved merges.\n'
  );
  writeRaw(
    "supervisor-follow-through",
    '---\nname: supervisor-follow-through\ndescription: "Carry owner commitments to verified outcomes."\ncreatedBy: user-prompt\ncreatedAt: 2026-11-29T20:48:02.368Z\n---For each owner-directed commitment, identify its existing owner/session.\n'
  );
  writeRaw(
    "openagi-ios-duo-design",
    '---\nname: openagi-ios-duo-design\ndescription: "Audit OpenAGI iOS and Duo."\ncreatedBy: user-prompt\ncreatedAt: 2026-11-22T21:19:48.713Z\n---# OpenAGI iOS / Duo Design Audit\nStart with Duo cover mode.\n'
  );

  const runtime = createDurableRuntime({ dataDir: dir, fleet: false, seedSupervisorSkills: true });
  const AUTH_TOKEN = "test-legacy-skill-token";
  const app = createHostedInterface(runtime, {
    host: "127.0.0.1",
    port: 0,
    tickerMs: 0,
    dataDir: dir,
    authToken: AUTH_TOKEN
  });
  const listened = await app.listen();
  t.after(async () => {
    await app.close();
    if (savedDataDir === undefined) delete process.env.OPENAGI_DATA_DIR;
    else process.env.OPENAGI_DATA_DIR = savedDataDir;
    _resetDataDirCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const base = listened.url ?? `http://127.0.0.1:${listened.port}`;
  const getSkill = async (slug) => {
    const res = await fetch(`${base}/workspace/skills/${slug}`, {
      headers: { authorization: `Bearer ${AUTH_TOKEN}` }
    });
    return { status: res.status, body: await res.json() };
  };

  // All 3 supervisor-* skills + the custom legacy skill return 200 with owner's exact text preserved
  const briefing = await getSkill("supervisor-briefing");
  const mergeReview = await getSkill("supervisor-merge-review");
  const followThrough = await getSkill("supervisor-follow-through");
  const duoDesign = await getSkill("openagi-ios-duo-design");

  assert.equal(briefing.status, 200);
  assert.equal(mergeReview.status, 200);
  assert.equal(followThrough.status, 200);
  assert.equal(duoDesign.status, 200);

  assert.equal(mergeReview.body.instructions, "Use for Supervisor PR review and owner-approved merges.");
  assert.equal(followThrough.body.instructions, "For each owner-directed commitment, identify its existing owner/session.");
  assert.match(duoDesign.body.instructions, /^# OpenAGI iOS \/ Duo Design Audit/);

  // #397 Supervisor procedures section now includes all default supervisor-* skills
  const guidance = supervisorSkills(runtime.skills, dir);
  assert.deepEqual(
    guidance.procedures.map((p) => p.name),
    [
      "supervisor-briefing",
      "supervisor-follow-through",
      "supervisor-merge-review",
      "supervisor-onboarding",
      "supervisor-strategic-management"
    ]
  );

  // Boot seed report explicitly records the 3 pre-existing legacy skills as kept/already_loaded (never clobbered)
  // and seeds any newly added default skills (supervisor-strategic-management, supervisor-onboarding) cleanly.
  assert.equal(runtime.supervisorSkillSeedReport.length, DEFAULT_SUPERVISOR_SKILLS.length);
  for (const entry of runtime.supervisorSkillSeedReport) {
    assert.equal(entry.loaded, true);
    if (entry.name === "supervisor-strategic-management" || entry.name === "supervisor-onboarding") {
      assert.equal(entry.status, "created");
      assert.equal(entry.reason, "missing");
    } else {
      assert.equal(entry.status, "kept");
      assert.equal(entry.reason, "already_loaded");
    }
  }
});

test("seedSupervisorSkills converges idempotently across corrupt files, per-skill write failures, name mismatches, and symlinks", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-skill-conv-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Corrupt unparseable SKILL.md for supervisor-merge-review + valid custom supervisor-briefing + missing supervisor-follow-through
  const briefingPath = path.join(dir, "skills", "supervisor-briefing", "SKILL.md");
  fs.mkdirSync(path.dirname(briefingPath), { recursive: true });
  const customBriefing = '---\nname: supervisor-briefing\ndescription: "Custom"\n---\n\nOwner custom briefing.\n';
  fs.writeFileSync(briefingPath, customBriefing, "utf8");

  const corruptPath = path.join(dir, "skills", "supervisor-merge-review", "SKILL.md");
  fs.mkdirSync(path.dirname(corruptPath), { recursive: true });
  fs.writeFileSync(corruptPath, "truncated corrupt content with no frontmatter", "utf8");

  const skills = new SkillRegistry({ dirs: [path.join(dir, "skills")] });
  assert.equal(skills.has("supervisor-briefing"), true);
  assert.equal(skills.has("supervisor-merge-review"), false);
  assert.equal(skills.has("supervisor-follow-through"), false);

  const first = seedSupervisorSkills(dir, { skillsRegistry: skills });
  const byName = (list, name) => list.find((r) => r.name === name);

  const rBriefing = byName(first, "supervisor-briefing");
  const rMerge = byName(first, "supervisor-merge-review");
  const rFollow = byName(first, "supervisor-follow-through");

  assert.equal(rBriefing.status, "kept");
  assert.equal(rBriefing.reason, "already_loaded");
  assert.equal(rBriefing.loaded, true);
  assert.equal(fs.readFileSync(briefingPath, "utf8"), customBriefing);

  assert.equal(rMerge.status, "created");
  assert.equal(rMerge.reason, "recovered_unparseable_file");
  assert.equal(rMerge.loaded, true);
  assert.ok(rMerge.quarantinedPath && fs.existsSync(rMerge.quarantinedPath));
  assert.equal(fs.readFileSync(rMerge.quarantinedPath, "utf8"), "truncated corrupt content with no frontmatter");

  assert.equal(rFollow.status, "created");
  assert.equal(rFollow.reason, "missing");
  assert.equal(rFollow.loaded, true);

  assert.equal(skills.has("supervisor-merge-review"), true);
  assert.equal(skills.has("supervisor-follow-through"), true);

  // Re-seeding is strictly idempotent (no new writes, no extra quarantine files)
  const second = seedSupervisorSkills(dir, { skillsRegistry: skills });
  assert.ok(second.every((r) => r.status === "kept" && r.reason === "already_loaded" && r.loaded === true));
  const summary = formatSupervisorSkillSeedSummary(second);
  assert.equal(summary.status, "ok");
  assert.equal(summary.failed.length, 0);
  assert.equal(summary.kept.length, DEFAULT_SUPERVISOR_SKILLS.length);

  // 2. Per-skill failure isolation: a regular file blocking skills/supervisor-merge-review never blocks the other two
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-skill-iso-"));
  t.after(() => fs.rmSync(dir2, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir2, "skills"), { recursive: true });
  fs.writeFileSync(path.join(dir2, "skills", "supervisor-merge-review"), "not-a-directory", "utf8");

  const skills2 = new SkillRegistry({ dirs: [path.join(dir2, "skills")] });
  const isolated = seedSupervisorSkills(dir2, { skillsRegistry: skills2 });

  assert.equal(byName(isolated, "supervisor-briefing").status, "created");
  assert.equal(byName(isolated, "supervisor-briefing").loaded, true);
  assert.equal(byName(isolated, "supervisor-merge-review").status, "failed");
  assert.equal(byName(isolated, "supervisor-merge-review").loaded, false);
  assert.ok(byName(isolated, "supervisor-merge-review").reason);
  assert.equal(byName(isolated, "supervisor-follow-through").status, "created");
  assert.equal(byName(isolated, "supervisor-follow-through").loaded, true);
  assert.equal(skills2.has("supervisor-briefing"), true);
  assert.equal(skills2.has("supervisor-follow-through"), true);
  assert.equal(formatSupervisorSkillSeedSummary(isolated).status, "partial");

  // 3. Valid file with mismatched frontmatter name & unparseable symlink are preserved and reported accurately
  const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-skill-edge-"));
  t.after(() => fs.rmSync(dir3, { recursive: true, force: true }));
  const mismatchPath = path.join(dir3, "skills", "supervisor-merge-review", "SKILL.md");
  fs.mkdirSync(path.dirname(mismatchPath), { recursive: true });
  const mismatchRaw = '---\nname: custom-merge-slug\ndescription: "Custom slug"\n---\n\nCustom body.\n';
  fs.writeFileSync(mismatchPath, mismatchRaw, "utf8");

  const symlinkDir = path.join(dir3, "skills", "supervisor-follow-through");
  fs.mkdirSync(symlinkDir, { recursive: true });
  fs.symlinkSync(path.join(dir3, "does-not-exist.md"), path.join(symlinkDir, "SKILL.md"));

  const skills3 = new SkillRegistry({ dirs: [path.join(dir3, "skills")] });
  const edge = seedSupervisorSkills(dir3, { skillsRegistry: skills3 });
  assert.equal(byName(edge, "supervisor-briefing").status, "created");
  assert.equal(byName(edge, "supervisor-briefing").loaded, true);
  assert.equal(byName(edge, "supervisor-merge-review").status, "kept");
  assert.equal(byName(edge, "supervisor-merge-review").reason, "frontmatter_name_mismatch");
  assert.equal(byName(edge, "supervisor-merge-review").declaredName, "custom-merge-slug");
  assert.equal(fs.readFileSync(mismatchPath, "utf8"), mismatchRaw);
  assert.equal(byName(edge, "supervisor-follow-through").status, "kept");
  assert.equal(byName(edge, "supervisor-follow-through").reason, "unparseable_symlink");

  // 4. Directory symlink to an external skill dir with an unparseable SKILL.md is never quarantined or overwritten
  const dir4 = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-skill-symdir-"));
  const externalDir = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-skill-ext-"));
  t.after(() => {
    fs.rmSync(dir4, { recursive: true, force: true });
    fs.rmSync(externalDir, { recursive: true, force: true });
  });
  const extSkillFile = path.join(externalDir, "SKILL.md");
  fs.writeFileSync(extSkillFile, "externally managed unparseable draft", "utf8");
  fs.mkdirSync(path.join(dir4, "skills"), { recursive: true });
  fs.symlinkSync(externalDir, path.join(dir4, "skills", "supervisor-merge-review"));

  const skills4 = new SkillRegistry({ dirs: [path.join(dir4, "skills")] });
  const symRes = seedSupervisorSkills(dir4, { skillsRegistry: skills4 });
  assert.equal(byName(symRes, "supervisor-merge-review").status, "kept");
  assert.equal(byName(symRes, "supervisor-merge-review").reason, "symlink_ancestor");
  assert.equal(byName(symRes, "supervisor-merge-review").loaded, false);
  assert.equal(fs.readFileSync(extSkillFile, "utf8"), "externally managed unparseable draft");
  assert.deepEqual(fs.readdirSync(externalDir), ["SKILL.md"], "external symlinked directory must not have quarantine files created");
  assert.equal(byName(symRes, "supervisor-briefing").status, "created");
  assert.equal(byName(symRes, "supervisor-follow-through").status, "created");

  // 5. Transient filesystem read error (EIO) never quarantines or replaces a valid owner skill, and parses from a single read
  const dir5 = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-skill-eio-"));
  t.after(() => fs.rmSync(dir5, { recursive: true, force: true }));
  const validMergePath = path.join(dir5, "skills", "supervisor-merge-review", "SKILL.md");
  fs.mkdirSync(path.dirname(validMergePath), { recursive: true });
  const ownerMergeBody = '---\nname: supervisor-merge-review\ndescription: "Owner policy"\n---\n\nOwner merge instructions.\n';
  fs.writeFileSync(validMergePath, ownerMergeBody, "utf8");

  let mergeReadCalls = 0;
  const eioRes = seedSupervisorSkills(dir5, {
    skillsRegistry: null,
    readFileSync: (p, enc) => {
      if (p === validMergePath) {
        mergeReadCalls += 1;
        throw Object.assign(new Error("transient I/O error"), { code: "EIO" });
      }
      return fs.readFileSync(p, enc);
    }
  });
  assert.equal(mergeReadCalls, 1, "must read skill file once and never double-read");
  assert.equal(byName(eioRes, "supervisor-merge-review").status, "failed");
  assert.equal(byName(eioRes, "supervisor-merge-review").reason, "EIO");
  assert.equal(fs.readFileSync(validMergePath, "utf8"), ownerMergeBody, "EIO must never quarantine or overwrite valid skill");
  assert.deepEqual(fs.readdirSync(path.dirname(validMergePath)), ["SKILL.md"]);
  assert.equal(byName(eioRes, "supervisor-briefing").status, "created");
  assert.equal(byName(eioRes, "supervisor-follow-through").status, "created");

  // 6. Transient lstatSync failure (stat_error) stops seeding that skill and never overwrites an existing owner file
  const dir6 = fs.mkdtempSync(path.join(os.tmpdir(), "openagi-skill-lstat-"));
  t.after(() => fs.rmSync(dir6, { recursive: true, force: true }));
  const statMergePath = path.join(dir6, "skills", "supervisor-merge-review", "SKILL.md");
  fs.mkdirSync(path.dirname(statMergePath), { recursive: true });
  fs.writeFileSync(statMergePath, ownerMergeBody, "utf8");

  const lstatRes = seedSupervisorSkills(dir6, {
    skillsRegistry: null,
    lstatSync: (p) => {
      if (p === statMergePath) {
        throw Object.assign(new Error("transient lstat error"), { code: "EIO" });
      }
      return fs.lstatSync(p);
    }
  });
  assert.equal(byName(lstatRes, "supervisor-merge-review").status, "failed");
  assert.equal(byName(lstatRes, "supervisor-merge-review").reason, "EIO");
  assert.equal(fs.readFileSync(statMergePath, "utf8"), ownerMergeBody, "stat_error must never overwrite existing skill");
  assert.deepEqual(fs.readdirSync(path.dirname(statMergePath)), ["SKILL.md"]);
  assert.equal(byName(lstatRes, "supervisor-briefing").status, "created");
  assert.equal(byName(lstatRes, "supervisor-follow-through").status, "created");
});
