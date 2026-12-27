import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ActiveWorkManager, isGoalCompatibleWithThread } from "../src/fleet/active-work.js";
import { buildContextRequestMessage } from "../src/fleet/decision-context.js";
import { withPrefix } from "../src/fleet/executor.js";
import { isExternalBillingOrQuotaCiBlock } from "../src/fleet/supervisor.js";
import { SUPERVISOR_PREFIX } from "../src/fleet/contracts.js";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "openagi-splitbrain-test-"));
}

test("isGoalCompatibleWithThread rejects cross-project corrupted goal bindings", () => {
  const corrupted = {
    project: "recorder-app",
    repo: "acme/sites",
    prRef: "acme/sites#13",
    goal: "Uploading audio recording is still failing on the latest TestFlight build and needs a source filter.",
    owner: { threadKey: "paseo:srv_1.sites" }
  };
  assert.equal(
    isGoalCompatibleWithThread(corrupted, { repo: "acme/sites", prRef: "acme/sites#13", title: "Sites — sister sites" }),
    false
  );

  const differentRepo = {
    project: "sites",
    repo: "acme/other-app",
    prRef: "acme/other-app#9",
    goal: "Update sites navigation."
  };
  assert.equal(
    isGoalCompatibleWithThread(differentRepo, { repo: "acme/sites", prRef: "acme/sites#13", title: "Sites" }),
    false
  );

  const valid = {
    project: "sites-brand",
    repo: "acme/sites",
    prRef: "acme/sites#13",
    goal: "Publish 12 draft guides after review."
  };
  assert.equal(
    isGoalCompatibleWithThread(valid, { repo: "acme/sites", prRef: "acme/sites#13", title: "Sites — sister sites" }),
    true
  );

  const generalProject = {
    project: "general",
    repo: "acme/sites",
    prRef: "acme/sites#13",
    goal: "Fix footer contrast on sites."
  };
  assert.equal(
    isGoalCompatibleWithThread(generalProject, { repo: "acme/sites", prRef: "acme/sites#13", title: "Sites" }),
    true
  );
});

test("findActiveGoalForThread skips incompatible goals even when owner threadKey matches", () => {
  const dir = makeTempDir();
  try {
    const aw = new ActiveWorkManager({ dir });
    aw.state.items.push(
      {
        id: "tw_corrupt",
        state: "blocked",
        project: "recorder-app",
        repo: "acme/sites",
        prRef: "acme/sites#13",
        owner: { kind: "session", threadKey: "paseo:srv_1.sites" },
        goal: "TestFlight audio upload filter bug"
      },
      {
        id: "tw_valid",
        state: "active",
        project: "sites-brand",
        repo: "acme/sites",
        prRef: "acme/sites#13",
        owner: { kind: "session", threadKey: "paseo:srv_1.sites" },
        goal: "Draft guides for sister sites"
      }
    );
    const matched = aw.findActiveGoalForThread("paseo:srv_1.sites", "acme/sites#13", {
      repo: "acme/sites",
      title: "Sites — sister sites"
    });
    assert.equal(matched?.id, "tw_valid");

    // When only the corrupted record exists, return null rather than poisoning a respawn prompt.
    aw.state.items = [aw.state.items[0]];
    assert.equal(
      aw.findActiveGoalForThread("paseo:srv_1.sites", "acme/sites#13", {
        repo: "acme/sites",
        title: "Sites — sister sites"
      }),
      null
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("isExternalBillingOrQuotaCiBlock catches GitHub Actions billing/payment limits and ignores normal CI failures", () => {
  assert.equal(
    isExternalBillingOrQuotaCiBlock("The job was not started because recent account payments have failed or your spending limit needs to be increased."),
    true
  );
  assert.equal(
    isExternalBillingOrQuotaCiBlock("Latest content-review-scripts attempt ran zero steps: GitHub blocked it because of a failed payment or spending limit."),
    true
  );
  assert.equal(
    isExternalBillingOrQuotaCiBlock("Review GitHub Billing & plans settings so checks can run."),
    true
  );
  assert.equal(
    isExternalBillingOrQuotaCiBlock("GitHub stopped the website check before assigning a computer to run it."),
    true
  );
  assert.equal(
    isExternalBillingOrQuotaCiBlock("CI failed", {
      ci: { checks: [{ name: "build", output: { summary: "Actions billing block: failed payment" } }] }
    }),
    true
  );
  assert.equal(
    isExternalBillingOrQuotaCiBlock("TypeScript compilation failed on line 42: property foo does not exist on type Bar."),
    false
  );
  assert.equal(
    isExternalBillingOrQuotaCiBlock("Unit test failed: expected 200, got 500.", {
      ci: { checks: [{ name: "unit-tests", description: "1 test failed" }] }
    }),
    false
  );
});

test("withPrefix never double-prefixes any casing of [OpenAGI supervisor] and context-request uses canonical prefix", () => {
  const msg = buildContextRequestMessage({ missing: ["assignment"] });
  assert.ok(msg.startsWith(SUPERVISOR_PREFIX));
  assert.equal(withPrefix(msg), msg);
  assert.equal(withPrefix("[OpenAGI Supervisor] Needs context"), "[OpenAGI Supervisor] Needs context");
  assert.equal(withPrefix("Plain message"), `${SUPERVISOR_PREFIX} Plain message`);
  assert.equal((withPrefix(msg).match(/\[OpenAGI\s+supervisor\]/gi) || []).length, 1);
});
