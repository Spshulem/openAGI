import Foundation
import XCTest
@testable import SupervisorChannelsKit

final class CompiledDecisionTests: XCTestCase {
    func testDecodesFullCompiledDecisionPayloadAndRoundTrips() throws {
        let json = """
        {
          "version": 3,
          "questionId": "fq_cd9efb6157d54f9c",
          "threadKey": "paseo:thr_13113",
          "status": "ready",
          "verdict": "needs_owner",
          "compiledAt": "2026-12-28T04:10:00Z",
          "sourceHash": "a1b2c3d4e5f6",
          "project": "buildbetter",
          "subchannel": "electron",
          "title": "Admin merge PR #13113 or wait for required review?",
          "situation": "Electron comparison screenshots look clean and all 14 CI checks passed on PR #13113, but branch protection still requires one teammate review.",
          "blocker": "Admin merge bypasses branch protection and requires your explicit sign-off.",
          "ask": "Should I admin-merge buildbetter #13113 now or wait for a teammate review?",
          "goal": "Ship the updated Electron comparison layout safely.",
          "pr": {
            "ref": "buildbetter-app/buildbetter#13113",
            "repo": "buildbetter-app/buildbetter",
            "number": 13113,
            "url": "https://github.com/buildbetter-app/buildbetter/pull/13113",
            "title": "Fix Electron comparison layout",
            "state": "OPEN",
            "isDraft": false,
            "headRef": "fix/electron-comparison",
            "baseRef": "main",
            "ciState": "SUCCESS",
            "mergeStateStatus": "BLOCKED",
            "reviewDecision": "REVIEW_REQUIRED",
            "unresolvedThreads": 0,
            "userStory": "Aligns side-by-side Electron comparison cards across high-DPI displays.",
            "diffSummary": "3 renderer CSS and layout files"
          },
          "options": [
            {
              "id": "opt_wait",
              "value": "wait_for_review",
              "label": "Wait for teammate review",
              "summary": "Keep branch protection intact and ping an on-call reviewer.",
              "tradeoffs": "Adds review latency; preserves audit compliance.",
              "consequence": "PR stays open until approved.",
              "after": "Merged normally once approved.",
              "undo": "easy",
              "undoHow": "Can still admin-merge later if urgent.",
              "adminBypass": false,
              "recommended": true,
              "recommendedBecause": "All checks are green and no release deadline requires bypassing review.",
              "requiresInput": false,
              "inputPrompt": null
            },
            {
              "id": "opt_admin",
              "value": "admin_merge",
              "label": "Admin merge #13113",
              "summary": "Merge immediately with --admin into main.",
              "tradeoffs": "Bypasses required teammate review.",
              "consequence": "Lands on main immediately.",
              "after": "Deployed in next main build.",
              "undo": "hard",
              "undoHow": "Revert commit on main.",
              "adminBypass": true,
              "recommended": false,
              "recommendedBecause": null,
              "requiresInput": false,
              "inputPrompt": null
            }
          ],
          "recommendation": {
            "optionValue": "wait_for_review",
            "label": "Wait for teammate review",
            "rationale": "All checks are green and no urgent release requires bypassing branch protection.",
            "confidence": "high"
          },
          "media": [
            {
              "id": "med_0123456789abcdef",
              "mediaId": "med_0123456789abcdef",
              "kind": "after",
              "mediaType": "image",
              "mimeType": "image/png",
              "label": "Electron comparison preview",
              "url": "/api/media/med_0123456789abcdef",
              "tailscaleUrl": "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_0123456789abcdef",
              "previewUrl": "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_0123456789abcdef?mt=1735363602000.deadbeef",
              "localPathHash": "abcdef012345",
              "byteSize": 245760,
              "pairGroupId": "pair_1"
            }
          ],
          "links": [
            {
              "label": "PR #13113",
              "url": "https://github.com/buildbetter-app/buildbetter/pull/13113",
              "kind": "pr"
            },
            {
              "label": "Interactive preview",
              "url": "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_fedcba9876543210?mt=1735363602000.cafe",
              "kind": "tailscale"
            }
          ],
          "autoHandle": {
            "eligible": false,
            "action": null,
            "reason": "Crosses ADMIN_MERGE red line",
            "crossedRedLine": true,
            "redLineCode": "ADMIN_MERGE",
            "executedAt": null,
            "executionDetail": null
          },
          "critic": {
            "passed": true,
            "passNumber": 1,
            "gradedAt": "2026-12-28T04:10:05Z",
            "scores": {
              "selfContained": 5,
              "prContext": 5,
              "mediaAccessible": 5,
              "optionsClear": 5,
              "noNoise": 5
            },
            "failedGates": [],
            "issues": [],
            "selfFetchAttempted": false,
            "askBackAttempted": false,
            "askBackCount": 0,
            "askBackRoute": null,
            "askBackAt": null,
            "askBackQuestion": null,
            "askBackDeadlineAt": null
          }
        }
        """

        let data = try XCTUnwrap(json.data(using: .utf8))
        let decoded = try JSONDecoder().decode(CompiledDecision.self, from: data)

        XCTAssertEqual(decoded.version, 3)
        XCTAssertEqual(decoded.questionId, "fq_cd9efb6157d54f9c")
        XCTAssertEqual(decoded.status, "ready")
        XCTAssertEqual(decoded.verdict, "needs_owner")
        XCTAssertTrue(decoded.isVisibleInInbox)
        XCTAssertEqual(decoded.pr?.number, 13113)
        XCTAssertEqual(decoded.pr?.ciState, "SUCCESS")
        XCTAssertEqual(decoded.options.count, 2)
        XCTAssertTrue(decoded.options[1].adminBypass)
        XCTAssertEqual(decoded.recommendation.confidence, "high")
        XCTAssertEqual(decoded.media.first?.mediaType, "image")
        XCTAssertEqual(decoded.autoHandle?.crossedRedLine, true)
        XCTAssertEqual(decoded.autoHandle?.redLineCode, "ADMIN_MERGE")
        XCTAssertTrue(decoded.critic.passed)
        XCTAssertEqual(decoded.critic.scores.mediaAccessible, 5)

        let reencoded = try JSONEncoder().encode(decoded)
        let roundTripped = try JSONDecoder().decode(CompiledDecision.self, from: reencoded)
        XCTAssertEqual(roundTripped, decoded)
    }

    func testResilientDecodingWithPartialAndMissingOptionals() throws {
        let partialJSON = """
        {
          "questionId": "fq_partial",
          "title": "Approve creative batch?",
          "situation": "Three new creative variants rendered.",
          "ask": "Pick which variant to launch.",
          "pr": {
            "repo": "acme/ads",
            "number": "42",
            "url": "https://github.com/acme/ads/pull/42"
          },
          "options": [
            { "label": "Launch Variant A" },
            { "notAnOption": 123 }
          ],
          "media": [
            {
              "mediaId": "med_aaaabbbbccccdddd",
              "mimeType": "video/mp4",
              "label": "Hero video",
              "url": "/api/media/med_aaaabbbbccccdddd"
            }
          ]
        }
        """

        let decoded = try JSONDecoder().decode(
            CompiledDecision.self,
            from: XCTUnwrap(partialJSON.data(using: .utf8))
        )

        XCTAssertEqual(decoded.version, 3)
        XCTAssertEqual(decoded.status, "ready")
        XCTAssertEqual(decoded.verdict, "needs_owner")
        XCTAssertEqual(decoded.pr?.ref, "acme/ads#42")
        XCTAssertEqual(decoded.pr?.number, 42)
        XCTAssertEqual(decoded.options.count, 1)
        XCTAssertEqual(decoded.options.first?.value, "Launch Variant A")
        XCTAssertEqual(decoded.options.first?.id, "Launch Variant A")
        XCTAssertEqual(decoded.media.first?.id, "med_aaaabbbbccccdddd")
        XCTAssertEqual(decoded.media.first?.mediaType, "video")
        XCTAssertEqual(decoded.recommendation.confidence, "none")
        XCTAssertFalse(decoded.critic.passed)
        XCTAssertEqual(decoded.critic.scores.selfContained, 0)
    }

    func testVisibilityGatingExcludesEnrichingAndAutoHandled() {
        let ready = CompiledDecision(questionId: "1", status: "ready", verdict: "needs_owner")
        let unreachable = CompiledDecision(questionId: "2", status: "unreachable", verdict: "needs_owner")
        let enriching = CompiledDecision(questionId: "3", status: "enriching", verdict: "needs_owner")
        let autoHandled = CompiledDecision(questionId: "4", status: "auto_handled", verdict: "auto_handle")
        let duplicate = CompiledDecision(questionId: "5", status: "ready", verdict: "duplicate_or_resolved")

        XCTAssertTrue(ready.isVisibleInInbox)
        XCTAssertTrue(unreachable.isVisibleInInbox)
        XCTAssertFalse(enriching.isVisibleInInbox)
        XCTAssertFalse(autoHandled.isVisibleInInbox)
        XCTAssertFalse(duplicate.isVisibleInInbox)

        XCTAssertFalse(CompiledDecision.isVisibleCompiledCard(status: "enriching", needsYou: true))
        XCTAssertFalse(CompiledDecision.isVisibleCompiledCard(status: "enriching", needsYou: nil))
        XCTAssertFalse(CompiledDecision.isVisibleCompiledCard(status: "auto_handled", needsYou: true))
        XCTAssertFalse(SupervisorAttentionCounting.isVisibleCompiledCard(status: "enriching", needsYou: true))
        XCTAssertFalse(SupervisorAttentionCounting.isVisibleCompiledCard(status: "auto_handled", needsYou: nil))
        XCTAssertFalse(SupervisorAttentionCounting.isVisibleCompiledCard(status: "ready", needsYou: false))
        XCTAssertTrue(SupervisorAttentionCounting.isVisibleCompiledCard(status: "ready", needsYou: true))
        XCTAssertTrue(SupervisorAttentionCounting.isVisibleCompiledCard(status: "unreachable", needsYou: true))
        XCTAssertTrue(SupervisorAttentionCounting.isVisibleCompiledCard(status: nil, needsYou: nil))
    }

    func testDigestUsesSituationTitleAndRendersCompiledDecisionWithoutFallbackBoilerplate() {
        XCTAssertEqual(SupervisorNeedsYouDigest.SectionKind.state.title, "Situation")

        let compiled = CompiledDecision(
            questionId: "fq_e3fe2dd0fa164bdf",
            status: "ready",
            verdict: "needs_owner",
            project: "Paid Ads",
            title: "Choose Product Theory creative set for Q1 launch",
            situation: "Three creative variants finished rendering and passed QA on desktop and mobile.",
            blocker: "Creative direction sign-off is required before publishing to Meta Ads.",
            ask: "Launch Variant B as primary or split-test A and B?",
            goal: "Ship Q1 Product Theory paid acquisition campaign.",
            pr: CompiledDecisionPR(
                ref: "acme/ads#13008",
                repo: "acme/ads",
                number: 13008,
                url: "https://github.com/acme/ads/pull/13008",
                title: "Add Product Theory creatives",
                ciState: "SUCCESS",
                userStory: "Adds three high-contrast hero layouts."
            ),
            recommendation: CompiledDecisionRecommendation(
                optionValue: "split_test",
                label: "Split-test A and B",
                rationale: "Both variants cleared contrast checks and give clean attribution within 48h.",
                confidence: "high"
            ),
            media: [
                CompiledDecisionMedia(
                    id: "med_1",
                    mediaId: "med_1",
                    kind: "video",
                    mediaType: "video",
                    mimeType: "video/mp4",
                    label: "Variant B cut",
                    url: "/api/media/med_1",
                    tailscaleUrl: "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_1",
                    previewUrl: "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_1?mt=1735363602000.sig"
                )
            ],
            links: [
                CompiledDecisionLink(
                    label: "PR #13008",
                    url: "https://github.com/acme/ads/pull/13008",
                    kind: "pr"
                ),
                CompiledDecisionLink(
                    label: "Live creative board",
                    url: "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_html?mt=1735363602000.sig2",
                    kind: "preview"
                )
            ]
        )

        let digest = SupervisorNeedsYouDigest(compiledDecision: compiled)
        XCTAssertEqual(digest.title, "Choose Product Theory creative set for Q1 launch")
        XCTAssertEqual(digest.sections(.goal).first?.text, "Ship Q1 Product Theory paid acquisition campaign.")
        XCTAssertEqual(digest.sections(.state).first?.title, "Situation")
        XCTAssertEqual(
            digest.sections(.state).first?.text,
            "Three creative variants finished rendering and passed QA on desktop and mobile."
        )
        XCTAssertEqual(
            digest.sections(.blocker).first?.text,
            "Creative direction sign-off is required before publishing to Meta Ads."
        )
        XCTAssertEqual(digest.sections(.decision).first?.text, "Launch Variant B as primary or split-test A and B?")
        XCTAssertEqual(
            digest.sections(.recommendation).first?.text,
            "Split-test A and B — Both variants cleared contrast checks and give clean attribution within 48h."
        )
        let evidenceText = digest.sections(.evidence).map(\.text).joined(separator: "\n")
        XCTAssertTrue(evidenceText.contains("[acme/ads#13008](https://github.com/acme/ads/pull/13008)"))
        XCTAssertTrue(evidenceText.contains("http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_1?mt=1735363602000.sig"))
        XCTAssertTrue(evidenceText.contains("http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_html?mt=1735363602000.sig2"))
        XCTAssertFalse(evidenceText.contains("Where it stands"))
        XCTAssertFalse(evidenceText.contains("Open the thread"))

        // Enriching decision is hidden by visibleDigest(for:)
        var enriching = compiled
        enriching.status = "enriching"
        XCTAssertNil(SupervisorNeedsYouDigest.visibleDigest(for: enriching))
    }

    func testMediaPreferredPreviewURLResolvesRelativePathAgainstTailscaleBase() throws {
        let baseURL = try XCTUnwrap(URL(string: "http://buildbot3.tailfc2f1c.ts.net:43210"))
        let relativeOnly = CompiledDecisionMedia(
            id: "med_rel",
            mediaId: "med_rel",
            kind: "screenshot",
            mediaType: "image",
            mimeType: "image/png",
            label: "Screenshot",
            url: "/api/media/med_rel?mt=1735363602000.sig"
        )
        XCTAssertNil(relativeOnly.preferredPreviewURL(relativeTo: nil))
        XCTAssertEqual(
            relativeOnly.preferredPreviewURL(relativeTo: baseURL)?.absoluteString,
            "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_rel?mt=1735363602000.sig"
        )
    }
}
