import SupervisorChannelsKit
import SwiftUI
import XCTest
@testable import OpenAGI

@MainActor
final class CompiledDecisionMacTests: XCTestCase {
  // MARK: - Fixtures

  private func makeCompiledDecisionJSON(
    questionId: String = "fq_compiled_1",
    status: String = "ready",
    verdict: String = "needs_owner",
    kind: String = "agent-card",
    title: String = "Approve #13113 admin merge or wait for teammate review",
    situation: String = "All 687 CI checks passed on buildbetter-app/buildbetter#13113, and the desktop comparison screenshot is attached.",
    blocker: String? = "Merging requires admin bypass over branch protection because one approving review is still pending.",
    ask: String = "Should we admin-merge PR #13113 now or wait for a teammate approval?",
    goal: String? = "Ship the Electron layout parity fix cleanly without bypassing review unnecessarily.",
    prUserStory: String? = "Users see consistent desktop spacing across the threads sidebar and main detail pane.",
    optionsJSON: String? = nil,
    mediaJSON: String? = nil,
    linksJSON: String? = nil
  ) -> String {
    let defaultOptions = """
    [
      {
        "id": "opt_wait",
        "value": "wait_for_review",
        "label": "Wait for teammate review",
        "summary": "Ping reviewer and merge once approved.",
        "tradeoffs": "Adds 1-2h delay but preserves standard review gate.",
        "consequence": "PR stays open until review lands.",
        "after": "Standard merge runs automatically after approval.",
        "undo": "easy",
        "undoHow": "Trigger admin merge later if urgent.",
        "adminBypass": false,
        "recommended": true,
        "recommendedBecause": "CI is green and there is no production outage forcing an admin bypass.",
        "requiresInput": false
      },
      {
        "id": "opt_admin",
        "value": "admin_merge",
        "label": "Admin merge #13113",
        "summary": "Merge immediately using admin privileges.",
        "tradeoffs": "Skips required teammate code review.",
        "consequence": "Immediate merge to main with --admin.",
        "after": "Branch is merged and deleted.",
        "undo": "hard",
        "undoHow": "Revert merge commit on main.",
        "adminBypass": true,
        "recommended": false,
        "requiresInput": false
      },
      {
        "id": "opt_note",
        "value": "custom_guidance",
        "label": "Send custom instructions",
        "summary": "Reply with specific merge conditions.",
        "tradeoffs": "Requires typing guidance.",
        "consequence": "Agent receives your instructions.",
        "after": "Agent follows custom reply.",
        "undo": "easy",
        "adminBypass": false,
        "recommended": false,
        "requiresInput": true,
        "inputPrompt": "Specify which reviewer or condition to wait for"
      }
    ]
    """
    let defaultMedia = """
    [
      {
        "id": "med_img_1",
        "mediaId": "med_0123456789abcdef",
        "kind": "after",
        "mediaType": "image",
        "mimeType": "image/png",
        "label": "Electron comparison preview",
        "url": "/api/media/med_0123456789abcdef",
        "tailscaleUrl": "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_0123456789abcdef",
        "previewUrl": "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_0123456789abcdef?mt=1900000000.sig1"
      },
      {
        "id": "med_vid_1",
        "mediaId": "med_fedcba9876543210",
        "kind": "video",
        "mediaType": "video",
        "mimeType": "video/mp4",
        "label": "Product Theory walkthrough",
        "url": "/api/media/med_fedcba9876543210",
        "tailscaleUrl": "http://100.117.20.46:43210/api/media/med_fedcba9876543210",
        "previewUrl": "http://100.117.20.46:43210/api/media/med_fedcba9876543210?mt=1900000000.sig2"
      },
      {
        "id": "med_html_1",
        "mediaId": "med_1111222233334444",
        "kind": "html",
        "mediaType": "html",
        "mimeType": "text/html; charset=utf-8",
        "label": "Interactive ad creative",
        "url": "/api/media/med_1111222233334444",
        "tailscaleUrl": "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_1111222233334444",
        "previewUrl": "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_1111222233334444?mt=1900000000.sig3"
      }
    ]
    """
    let defaultLinks = """
    [
      {"label": "PR #13113", "url": "https://github.com/buildbetter-app/buildbetter/pull/13113", "kind": "pr"},
      {"label": "Tailscale preview", "url": "/api/media/med_1111222233334444?mt=1900000000.sig3", "kind": "tailscale"}
    ]
    """
    let blockerJSON = blocker.map { "\"\($0)\"" } ?? "null"
    let goalJSON = goal.map { "\"\($0)\"" } ?? "null"
    let storyJSON = prUserStory.map { "\"\($0)\"" } ?? "null"

    return """
    {
      "id": "\(questionId)",
      "questionId": "\(questionId)",
      "kind": "\(kind)",
      "needsYou": \(status == "ready" || status == "unreachable"),
      "prRef": "buildbetter-app/buildbetter#13113",
      "prUrl": "https://github.com/buildbetter-app/buildbetter/pull/13113",
      "ciState": "SUCCESS",
      "compiledDecision": {
        "version": 3,
        "questionId": "\(questionId)",
        "threadKey": "workbench:wb_1",
        "status": "\(status)",
        "verdict": "\(verdict)",
        "compiledAt": "2026-12-28T05:00:00Z",
        "sourceHash": "abc123",
        "project": "buildbetter",
        "subchannel": "desktop",
        "title": "\(title)",
        "situation": "\(situation)",
        "blocker": \(blockerJSON),
        "ask": "\(ask)",
        "goal": \(goalJSON),
        "pr": {
          "ref": "buildbetter-app/buildbetter#13113",
          "repo": "buildbetter-app/buildbetter",
          "number": 13113,
          "url": "https://github.com/buildbetter-app/buildbetter/pull/13113",
          "title": "Fix Electron layout parity",
          "state": "OPEN",
          "isDraft": false,
          "headRef": "fix/electron-layout",
          "baseRef": "main",
          "ciState": "SUCCESS",
          "mergeStateStatus": "BLOCKED",
          "reviewDecision": "REVIEW_REQUIRED",
          "unresolvedThreads": 0,
          "userStory": \(storyJSON),
          "diffSummary": "2 files in desktop/layout"
        },
        "options": \(optionsJSON ?? defaultOptions),
        "recommendation": {
          "optionValue": "wait_for_review",
          "label": "Wait for teammate review",
          "rationale": "CI is green and there is no urgency to bypass review.",
          "confidence": "high"
        },
        "media": \(mediaJSON ?? defaultMedia),
        "links": \(linksJSON ?? defaultLinks),
        "critic": {
          "passed": \(status == "ready"),
          "passNumber": 1,
          "gradedAt": "2026-12-28T05:00:01Z",
          "scores": {"selfContained": 5, "prContext": 5, "mediaAccessible": 5, "optionsClear": 5, "noNoise": 5},
          "failedGates": \(status == "unreachable" ? "[\"mediaAccessible\"]" : "[]"),
          "issues": \(status == "unreachable" ? "[\"Missing staging preview link from dead session\"]" : "[]"),
          "selfFetchAttempted": true,
          "askBackAttempted": \(status == "unreachable"),
          "askBackCount": \(status == "unreachable" ? 2 : 0)
        }
      }
    }
    """
  }

  // MARK: - Decoding & Presentation

  func testCompiledDecisionDecodesAndDrivesPresentationOverLegacyFields() throws {
    let cardJSON = makeCompiledDecisionJSON(kind: "agent-card")
    let card = try JSONDecoder().decode(FleetCardBrief.self, from: Data(cardJSON.utf8))
    let question = try JSONDecoder().decode(FleetQuestion.self, from: Data("""
      {
        "id": "fq_compiled_1",
        "kind": "agent-card",
        "title": "if its ready you can admin merge",
        "body": "Raw uncompiled body",
        "options": ["Answer question"],
        "needsYou": true
      }
      """.utf8))

    XCTAssertNotNil(card.compiledDecision)
    XCTAssertTrue(card.isVisibleInInbox)

    let presentation = try XCTUnwrap(FleetDecisionPresentation.make(question: question, card: card))
    XCTAssertTrue(presentation.isCompiled)
    XCTAssertFalse(presentation.isUnreachable)
    XCTAssertEqual(presentation.compiledPR?.userStory, "Users see consistent desktop spacing across the threads sidebar and main detail pane.")
    XCTAssertEqual(presentation.compiledPR?.ciState, "SUCCESS")
    XCTAssertEqual(presentation.compiledPR?.reviewDecision, "REVIEW_REQUIRED")

    // Recommended option comes first; adminBypass goes last; custom input preserved
    XCTAssertEqual(presentation.buttons.map(\.value), ["wait_for_review", "custom_guidance", "admin_merge"])
    XCTAssertTrue(presentation.buttons[0].recommended)
    XCTAssertEqual(presentation.buttons[0].tradeoff, "Adds 1-2h delay but preserves standard review gate.")
    XCTAssertEqual(presentation.buttons[0].outcomeText, "Standard merge runs automatically after approval.")
    XCTAssertEqual(presentation.buttons[0].undoCaption, "Easy to undo · Trigger admin merge later if urgent.")
    XCTAssertTrue(presentation.buttons[1].needsCustomInput)
    XCTAssertEqual(presentation.buttons[1].inputPrompt, "Specify which reviewer or condition to wait for")
    XCTAssertTrue(presentation.buttons[2].adminBypass)
    XCTAssertEqual(presentation.buttons[2].undoCaption, "Hard to undo · Revert merge commit on main.")

    // Media fields populated cleanly
    XCTAssertEqual(presentation.view.media.count, 3)
    XCTAssertEqual(presentation.view.media.map(\.resolvedMediaType), ["image", "video", "html"])
    XCTAssertEqual(presentation.view.media[1].mimeType, "video/mp4")
    XCTAssertEqual(presentation.view.media[1].tailscaleUrl, "http://100.117.20.46:43210/api/media/med_fedcba9876543210")
    XCTAssertEqual(presentation.view.media[1].previewUrl, "http://100.117.20.46:43210/api/media/med_fedcba9876543210?mt=1900000000.sig2")
  }

  func testUnreachableCompiledDecisionSurfacesTransparentNote() throws {
    let cardJSON = makeCompiledDecisionJSON(questionId: "fq_unreach", status: "unreachable", verdict: "needs_owner")
    let card = try JSONDecoder().decode(FleetCardBrief.self, from: Data(cardJSON.utf8))
    let presentation = try XCTUnwrap(FleetDecisionPresentation.make(question: nil, card: card))
    XCTAssertTrue(presentation.isUnreachable)
    let note = try XCTUnwrap(presentation.unreachableNote)
    XCTAssertTrue(note.contains("Missing staging preview link from dead session"))
  }

  func testDigestUsesCompiledDecisionWithZeroFallbackStrings() throws {
    let cardJSON = makeCompiledDecisionJSON()
    let card = try JSONDecoder().decode(FleetCardBrief.self, from: Data(cardJSON.utf8))
    let question = try JSONDecoder().decode(FleetQuestion.self, from: Data("""
      {"id":"fq_compiled_1","kind":"owner-step","title":"if its ready you can admin merge","body":"UI QA missing"}
      """.utf8))

    let digest = question.needsYouDigest(card: card)
    XCTAssertEqual(digest.title, "Approve #13113 admin merge or wait for teammate review")
    let rendered = digest.sections.map { "\($0.title): \($0.text)" }.joined(separator: "\n")
    XCTAssertFalse(rendered.contains("Where it stands"))
    XCTAssertFalse(rendered.contains("UI QA missing"))
    XCTAssertFalse(rendered.contains("Open the thread for full context"))
    XCTAssertTrue(rendered.contains("Situation:"))
    XCTAssertTrue(rendered.contains("All 687 CI checks passed"))
  }

  // MARK: - Enriching & Auto-Handled Filtering

  func testConsumerAndBoardFilterOutEnrichingAndAutoHandledCards() throws {
    let readyCard = makeCompiledDecisionJSON(questionId: "q_ready", status: "ready", verdict: "needs_owner")
    let enrichingCard = makeCompiledDecisionJSON(questionId: "q_enriching", status: "enriching", verdict: "needs_owner")
    let autoHandledCard = makeCompiledDecisionJSON(questionId: "q_auto", status: "auto_handled", verdict: "auto_handle")
    let unreachableCard = makeCompiledDecisionJSON(questionId: "q_unreach", status: "unreachable", verdict: "needs_owner")

    let stateJSON = """
    {
      "enabled": true,
      "questions": [
        {"id": "q_ready", "kind": "owner-step", "title": "Ready decision", "needsYou": true, "project": "buildbetter"},
        {"id": "q_enriching", "kind": "agent-card", "title": "Enriching card", "needsYou": false, "project": "buildbetter",
         "compiledDecision": {"status": "enriching", "verdict": "needs_owner"}},
        {"id": "q_auto", "kind": "agent-ask", "title": "Auto handled card", "needsYou": false, "project": "buildbetter",
         "compiledDecision": {"status": "auto_handled", "verdict": "auto_handle"}},
        {"id": "q_unreach", "kind": "agent-ask", "title": "Unreachable decision", "needsYou": true, "project": "buildbetter"}
      ],
      "cards": [\(readyCard), \(enrichingCard), \(autoHandledCard), \(unreachableCard)]
    }
    """

    let state = try JSONDecoder().decode(FleetState.self, from: Data(stateJSON.utf8))
    let consumer = FleetConsumer(
      fetchDetail: { req in (Data(), HTTPURLResponse(url: req.url!, statusCode: 404, httpVersion: nil, headerFields: nil)!) },
      send: { req in (Data(), HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!) }
    )
    consumer.apply(state)

    XCTAssertEqual(consumer.questions.map(\.id), ["q_ready", "q_unreach"])
    XCTAssertEqual(Set(consumer.cardBriefs.keys), ["q_ready", "q_unreach"])
    XCTAssertTrue(SupervisorAttentionCounting.isVisibleCompiledCard(status: "ready", needsYou: true))
    XCTAssertTrue(SupervisorAttentionCounting.isVisibleCompiledCard(status: "unreachable", needsYou: true))
    XCTAssertFalse(SupervisorAttentionCounting.isVisibleCompiledCard(status: "enriching", needsYou: true))
    XCTAssertFalse(SupervisorAttentionCounting.isVisibleCompiledCard(status: "auto_handled", needsYou: true))

    let board = ProjectsBoardBuilder.build(
      portfolio: nil,
      hierarchyProjects: [],
      threads: [],
      questions: state.questions,
      liveQuestionsAuthoritative: true
    )
    let proj = try XCTUnwrap(board.items.first)
    XCTAssertEqual(Set(proj.openQuestions.map(\.id)), ["q_ready", "q_unreach"])
  }

  // MARK: - Media Routing & TailscaleURLPolicy

  func testMediaRoutingVideoHtmlImageAndTailscalePolicyResolution() throws {
    let hubAuth = HubMediaAuthContext(
      baseURL: URL(string: "http://buildbot3.tailfc2f1c.ts.net:43210")!,
      bearerToken: "secret-hub-token"
    )
    let publicHttpAuth = HubMediaAuthContext(
      baseURL: URL(string: "http://example.com:43210")!,
      bearerToken: "secret-hub-token"
    )

    // 1. Video with previewUrl (?mt=<hmac>) plays directly without Bearer header
    let videoWithPreview = FleetDecisionView.Media(
      id: "v1",
      kind: "video",
      label: "Ad creative demo",
      url: "/api/media/med_vid1",
      mediaType: "video",
      mimeType: "video/mp4",
      tailscaleUrl: "http://100.117.20.46:43210/api/media/med_vid1",
      previewUrl: "/api/media/med_vid1?mt=1900000000.sig"
    )
    XCTAssertEqual(videoWithPreview.resolvedMediaType, "video")
    let resolvedExternal = try XCTUnwrap(videoWithPreview.resolvedPreviewURL(auth: hubAuth))
    XCTAssertEqual(resolvedExternal.absoluteString, "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_vid1?mt=1900000000.sig")

    // Relative-only URL resolved against non-Tailscale plain http:// must be rejected
    let relativeOnlyVideo = FleetDecisionView.Media(
      id: "v_rel",
      kind: "video",
      label: "Relative video",
      url: "/api/media/med_vid_rel",
      mediaType: "video",
      mimeType: "video/mp4",
      previewUrl: "/api/media/med_vid_rel?mt=1900000000.sig"
    )
    XCTAssertNil(relativeOnlyVideo.resolvedPreviewURL(auth: publicHttpAuth), "non-Tailscale plain http:// must be rejected")
    XCTAssertEqual(
      relativeOnlyVideo.resolvedPreviewURL(auth: hubAuth)?.absoluteString,
      "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_vid_rel?mt=1900000000.sig"
    )

    let playbackWithPreview = try XCTUnwrap(videoWithPreview.resolvedVideoPlayback(auth: hubAuth))
    XCTAssertEqual(playbackWithPreview.url, resolvedExternal)
    XCTAssertNil(playbackWithPreview.bearerToken, "previewUrl with ?mt=<hmac> must not inject Bearer headers")

    // 2. Video without previewUrl falls back to tailscaleUrl/url + Bearer token for Hub URL
    let videoNoPreview = FleetDecisionView.Media(
      id: "v2",
      kind: "screenshot",
      label: "Screen capture",
      url: "/api/media/med_vid2.mov",
      mimeType: nil,
      tailscaleUrl: nil,
      previewUrl: nil
    )
    XCTAssertEqual(videoNoPreview.resolvedMediaType, "video", ".mov extension must never route as image")
    let playbackFallback = try XCTUnwrap(videoNoPreview.resolvedVideoPlayback(auth: hubAuth))
    XCTAssertEqual(playbackFallback.url.absoluteString, "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_vid2.mov")
    XCTAssertEqual(playbackFallback.bearerToken, "secret-hub-token")

    // 3. HTML artifact resolves relative /api/media/... via hubMediaAuth before TailscaleURLPolicy
    let htmlItem = FleetDecisionView.Media(
      id: "h1",
      kind: "html",
      label: "Ad landing page",
      url: "/api/media/med_html1",
      mediaType: "html",
      mimeType: "text/html; charset=utf-8",
      tailscaleUrl: nil,
      previewUrl: "/api/media/med_html1?mt=1900000000.htmlsig"
    )
    XCTAssertEqual(htmlItem.resolvedMediaType, "html")
    let htmlURL = try XCTUnwrap(htmlItem.resolvedPreviewURL(auth: hubAuth))
    XCTAssertEqual(htmlURL.absoluteString, "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_html1?mt=1900000000.htmlsig")

    // 4. Evidence link resolves relative /api/media/... via hubMediaAuth before TailscaleURLPolicy
    let evidence = FleetDecisionView.Evidence(label: "HTML Preview", url: "/api/media/med_html1?mt=1900000000.htmlsig")
    XCTAssertNil(evidence.link, "raw relative URL without baseURL is not a full Tailscale URL yet")
    XCTAssertEqual(evidence.link(auth: hubAuth)?.absoluteString, "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_html1?mt=1900000000.htmlsig")
    XCTAssertNil(evidence.link(auth: publicHttpAuth))

    // 5. Image routes to image
    let imageItem = FleetDecisionView.Media(id: "i1", kind: "after", url: "/api/media/med_img1", mediaType: "image", mimeType: "image/png")
    XCTAssertEqual(imageItem.resolvedMediaType, "image")
  }

  // MARK: - SSE Event Refresh

  func testFleetConsumerHandlesCompiledDecisionUpdatedAndBriefUpdatedSSE() async throws {
    let initialState = try JSONDecoder().decode(FleetState.self, from: Data("""
      {
        "enabled": true,
        "questions": [
          {"id": "fq_1", "kind": "agent-card", "title": "Initial", "needsYou": true}
        ],
        "cards": [\(makeCompiledDecisionJSON(questionId: "fq_1", status: "ready"))]
      }
      """.utf8))

    let refreshedStateData = Data("""
      {
        "enabled": true,
        "questions": [
          {"id": "fq_1", "kind": "agent-card", "title": "Updated", "needsYou": true}
        ],
        "cards": [\(makeCompiledDecisionJSON(questionId: "fq_1", status: "ready", title: "Updated compiled title"))]
      }
      """.utf8)

    var stateFetchCount = 0
    let consumer = FleetConsumer(
      fetchDetail: { req in (Data(), HTTPURLResponse(url: req.url!, statusCode: 404, httpVersion: nil, headerFields: nil)!) },
      send: { req in (Data(), HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!) },
      fetchState: { req in
        stateFetchCount += 1
        return (refreshedStateData, HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
      }
    )
    consumer.apply(initialState)
    XCTAssertEqual(consumer.questions.count, 1)

    // Receiving compiled_decision_updated with status "enriching" hides it immediately
    consumer.handleSSEEvent("compiled_decision_updated", data: #"{"questionId":"fq_1","compiledDecision":{"questionId":"fq_1","status":"enriching","verdict":"needs_owner"}}"#)
    XCTAssertTrue(consumer.questions.isEmpty)

    // Debounced SSE refresh lands updated state
    try await Task.sleep(nanoseconds: 450_000_000)
    XCTAssertGreaterThanOrEqual(stateFetchCount, 1)
    XCTAssertEqual(consumer.cardBriefs["fq_1"]?.compiledDecision?.title, "Updated compiled title")
  }

  func testSharedSupervisorClientSubscribesToBriefUpdatedAndCompiledDecisionUpdated() {
    XCTAssertTrue(SharedSupervisorClient.sseRefreshEventNames.contains("brief_updated"))
    XCTAssertTrue(SharedSupervisorClient.sseRefreshEventNames.contains("compiled_decision_updated"))
    XCTAssertTrue(FleetConsumer.sseRefreshEventNames.contains("compiled_decision_updated"))
    XCTAssertTrue(FleetConsumer.sseRefreshEventNames.contains("brief_updated"))
  }

  // MARK: - Gate 2 Repairs: InlineVisualItem & slimHttpState & completed-card guards

  func testSyncedVisualMediaAndInlineVisualItemRouteVideoAndHTMLOverTailscale() throws {
    let hubAuth = HubMediaAuthContext(
      baseURL: URL(string: "http://buildbot3.tailfc2f1c.ts.net:43210")!,
      bearerToken: "secret-hub-token"
    )
    let publicHttpAuth = HubMediaAuthContext(
      baseURL: URL(string: "http://example.com:43210")!,
      bearerToken: "secret-hub-token"
    )

    // 1. Video with previewUrl routes to "video" and prefers previewUrl without Bearer injection
    let videoJSON = """
    {
      "id": "med_v1",
      "url": "/api/media/med_v1.mp4",
      "label": "Checkout walkthrough",
      "kind": "video",
      "mimeType": "video/mp4",
      "mediaType": "video",
      "tailscaleUrl": "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_v1.mp4",
      "previewUrl": "/api/media/med_v1.mp4?mt=1900000000.abcdef"
    }
    """
    let syncedVideo = try JSONDecoder().decode(SyncedVisualMedia.self, from: Data(videoJSON.utf8))
    let inlineVideo = syncedVideo.asInlineVisual
    XCTAssertEqual(inlineVideo.url, "/api/media/med_v1.mp4")
    XCTAssertEqual(inlineVideo.mediaType, "video")
    XCTAssertEqual(inlineVideo.mimeType, "video/mp4")
    XCTAssertEqual(inlineVideo.tailscaleUrl, "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_v1.mp4")
    XCTAssertEqual(inlineVideo.previewUrl, "/api/media/med_v1.mp4?mt=1900000000.abcdef")
    XCTAssertEqual(inlineVideo.resolvedMediaType, "video")
    XCTAssertEqual(inlineVideo.badgeText, "VIDEO")
    XCTAssertTrue(inlineVideo.deduplicationURLKeys.contains("/api/media/med_v1.mp4"))

    let videoPlayback = try XCTUnwrap(inlineVideo.resolvedVideoPlayback(auth: hubAuth))
    XCTAssertEqual(videoPlayback.url.absoluteString, "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_v1.mp4?mt=1900000000.abcdef")
    XCTAssertNil(videoPlayback.bearerToken)
    XCTAssertEqual(videoPlayback.externalPreviewURL?.absoluteString, "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_v1.mp4?mt=1900000000.abcdef")

    // 2. .mov / .webm extension without mediaType still resolves to "video" and falls back to Bearer header when previewUrl is nil
    let movItem = InlineVisualItem(id: "v2", url: "/api/media/recording.mov", label: "After recording", kind: "after")
    XCTAssertEqual(movItem.resolvedMediaType, "video")
    let movPlayback = try XCTUnwrap(movItem.resolvedVideoPlayback(auth: hubAuth))
    XCTAssertEqual(movPlayback.url.absoluteString, "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/recording.mov")
    XCTAssertEqual(movPlayback.bearerToken, "secret-hub-token")

    let webmItem = InlineVisualItem(id: "v3", url: "/api/media/clip.webm")
    XCTAssertEqual(webmItem.resolvedMediaType, "video")

    // 3. HTML attachment routes to "html", resolves relative /api/media/... via hubMediaAuth before TailscaleURLPolicy
    let htmlJSON = """
    {
      "id": "med_h1",
      "url": "/api/media/med_h1.html",
      "label": "Interactive mockup",
      "mimeType": "text/html",
      "mediaType": "html",
      "previewUrl": "/api/media/med_h1.html?mt=1900000000.htmlsig"
    }
    """
    let syncedHTML = try JSONDecoder().decode(SyncedVisualMedia.self, from: Data(htmlJSON.utf8))
    let inlineHTML = syncedHTML.asInlineVisual
    XCTAssertEqual(inlineHTML.resolvedMediaType, "html")
    XCTAssertEqual(inlineHTML.badgeText, "HTML")
    let htmlURL = try XCTUnwrap(inlineHTML.resolvedPreviewURL(auth: hubAuth))
    XCTAssertEqual(htmlURL.absoluteString, "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_h1.html?mt=1900000000.htmlsig")
    XCTAssertNil(inlineHTML.resolvedPreviewURL(auth: publicHttpAuth))

    // 4. Non-image "before" + "after" videos must NOT pair into BeforeAfterComparisonView
    let paired = InlineVisualItem.pairConsecutive([
      InlineVisualItem(id: "v_before", url: "/api/media/before.mp4", label: "Before clip", kind: "before"),
      movItem
    ])
    XCTAssertNil(paired[0].pairGroupId)
    XCTAssertNil(paired[1].pairGroupId)
  }

  func testNeedsYouDigestIgnoresLightweightSlimHttpStateCompiledDecisionStub() throws {
    let questionJSON = """
    {
      "id": "fq_stub",
      "kind": "agent-card",
      "title": "Approve rotating production webhook secret?",
      "body": "The Stripe signing key rotates in 48 hours and needs your confirmation.",
      "needsYou": true,
      "compiledDecision": {
        "questionId": "fq_stub",
        "status": "ready",
        "verdict": "needs_owner",
        "compiledAt": "2026-12-28T05:00:00.000Z"
      }
    }
    """
    let question = try JSONDecoder().decode(FleetQuestion.self, from: Data(questionJSON.utf8))
    XCTAssertNotNil(question.compiledDecision)

    // Without a card (or when card?.compiledDecision == nil), the lightweight slimHttpState stub
    // has empty title/ask/situation and must NOT overwrite question.title / question.body.
    let digest = question.needsYouDigest(card: nil)
    XCTAssertEqual(digest.title, "Approve rotating production webhook secret?")
    XCTAssertFalse(digest.sections.isEmpty)
    let allSectionText = digest.sections.map(\.text).joined(separator: " ") + " " + (digest.reason ?? "")
    XCTAssertTrue(allSectionText.contains("Stripe signing key"))
  }

  func testCompletedCardKindWithCompiledDecisionStillBuildsCompiledPresentation() throws {
    let cardJSON = """
    {
      "id": "card_completed_compiled",
      "questionId": "fq_completed_compiled",
      "kind": "completed",
      "title": "Legacy completed card title",
      "compiledDecision": {
        "questionId": "fq_completed_compiled",
        "status": "ready",
        "verdict": "needs_owner",
        "title": "Ship compiled billing fix",
        "situation": "PR passes CI and needs final signoff before deploy.",
        "ask": "Approve deploying the billing webhook fix?",
        "options": [
          { "id": "opt_1", "value": "deploy_now", "label": "Deploy now", "recommended": true }
        ]
      }
    }
    """
    let card = try JSONDecoder().decode(FleetCardBrief.self, from: Data(cardJSON.utf8))
    let question = try JSONDecoder().decode(FleetQuestion.self, from: Data(#"{"id":"fq_completed_compiled","kind":"agent-card","title":"Fallback"}"#.utf8))
    let presentation = try XCTUnwrap(FleetDecisionPresentation.make(question: question, card: card))
    XCTAssertTrue(presentation.isCompiled)
    XCTAssertEqual(presentation.compiledDecision?.title, "Ship compiled billing fix")
    XCTAssertEqual(presentation.buttons.count, 1)
  }
}
