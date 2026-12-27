import assert from "node:assert/strict";
import test from "node:test";
import { reconcileLiveDecisionCards } from "../src/shared-conversations.js";

test("reconcileLiveDecisionCards uses remote fleetState when fleetStore is absent", () => {
  const cards = [
    { id: "q-open", kind: "choice", title: "Open Q", questionId: "fq_open", badges: [] },
    { id: "q-ans", kind: "choice", title: "Answered Q", questionId: "fq_ans", badges: [] },
    { id: "q-dis", kind: "choice", title: "Dismissed Q", questionId: "fq_dis", badges: [] },
    { id: "q-gone", kind: "choice", title: "Gone Q", questionId: "fq_gone", badges: [] }
  ];
  const fleetState = {
    questionsAuthoritative: true,
    questions: [
      { id: "fq_open", status: "open", needsYou: true },
      { id: "fq_ans", status: "answered", needsYou: false },
      { id: "fq_dis", status: "dismissed", needsYou: false }
    ],
    cards: [{ id: "q-open", questionId: "fq_open", needsYou: true }]
  };
  const out = reconcileLiveDecisionCards(cards, [], null, null, fleetState);
  assert.equal(out[0].resolvedStatus, undefined);
  assert.equal(out[1].resolvedStatus, "answered");
  assert.equal(out[2].resolvedStatus, "dismissed");
  assert.equal(out[3].resolvedStatus, "closed");
});

test("reconcileLiveDecisionCards resolves syn- and ac- pointer cards without questionId", () => {
  const cards = [
    {
      id: "syn-5497ac8c3d2d",
      kind: "choice",
      title: "Bob unified chat experience (#12930)",
      questionId: null,
      targetThreadKey: "paseo:srv.12930",
      badges: [],
      options: [{ label: "Done", reply: "done" }]
    },
    {
      id: "ac-still-open",
      kind: "choice",
      title: "Still open via id",
      questionId: null,
      targetThreadKey: "paseo:srv.open-id",
      badges: []
    },
    {
      id: "syn-open-thread",
      kind: "choice",
      title: "Still open via threadKey",
      questionId: null,
      targetThreadKey: "paseo:srv.shared",
      badges: []
    }
  ];
  const fleetState = {
    questionsAuthoritative: true,
    questions: [],
    cards: [
      { id: "ac-still-open", needsYou: true, threadKey: "paseo:srv.open-id" },
      { id: "other-card", needsYou: true, threadKey: "paseo:srv.shared" }
    ]
  };
  const out = reconcileLiveDecisionCards(cards, [], null, null, fleetState);
  assert.equal(out[0].resolvedStatus, "closed");
  assert.equal(out[0].options, undefined);
  assert.deepEqual(out[0].badges, [{ label: "Handled", tone: "neutral" }]);
  assert.equal(out[1].resolvedStatus, undefined);
  assert.equal(out[2].resolvedStatus, undefined);
});

test("reconcileLiveDecisionCards leaves cards open when remote fleetState is not authoritative", () => {
  const cards = [
    { id: "syn-offline", kind: "choice", title: "Offline", questionId: null, targetThreadKey: "paseo:srv.1", badges: [] },
    { id: "q-offline", kind: "choice", title: "Offline Q", questionId: "fq_1", badges: [] }
  ];
  const out = reconcileLiveDecisionCards(cards, [], null, null, {
    questionsAuthoritative: false,
    questions: [],
    cards: []
  });
  assert.equal(out[0].resolvedStatus, undefined);
  assert.equal(out[1].resolvedStatus, undefined);
});
