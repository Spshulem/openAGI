import XCTest
import SupervisorChannelsKit
@testable import OpenAGI

final class CompiledDecisioniOSTests: XCTestCase {
    private var tempDirectory: URL!
    private var createdModels: [AppModel] = []

    override func setUpWithError() throws {
        tempDirectory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: tempDirectory, withIntermediateDirectories: true)
        StubProtocol.failure = nil
        StubProtocol.handler = { request in
            (HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data("{}".utf8))
        }
    }

    @MainActor
    override func tearDown() async throws {
        for model in createdModels {
            model.suspendForOnboarding()
        }
        createdModels.removeAll()
        try? await Task.sleep(for: .milliseconds(50))
        StubProtocol.failure = nil
        StubProtocol.handler = nil
        if let tempDirectory {
            try? FileManager.default.removeItem(at: tempDirectory)
        }
    }

    @MainActor
    private func makeModel(serverURL: String = "http://buildbot3.tailfc2f1c.ts.net:43210") -> AppModel {
        let credentials = Credentials(
            server: URL(string: serverURL)!,
            nodeID: "mobile:compiled-test",
            token: "synthetic-test-token"
        )
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubProtocol.self]
        let client = DaemonClient(
            server: credentials.server,
            nodeID: credentials.nodeID,
            token: credentials.token,
            session: URLSession(configuration: configuration)
        )
        let model = AppModel(
            credentials: credentials,
            client: client,
            store: SnapshotStore(directory: tempDirectory),
            queue: OutboundQueue(directory: tempDirectory),
            chatDirectory: tempDirectory
        )
        createdModels.append(model)
        return model
    }

    func testSupervisorCardDecodesCompiledDecisionAndRichMediaFields() throws {
        let json = """
        {
          "id": "fq_cd9efb6157d54f9c",
          "questionId": "fq_cd9efb6157d54f9c",
          "kind": "owner-step",
          "headline": "Admin merge #13113?",
          "needsYou": true,
          "compiledDecision": {
            "version": 3,
            "questionId": "fq_cd9efb6157d54f9c",
            "threadKey": "paseo:thr_13113",
            "status": "ready",
            "verdict": "needs_owner",
            "compiledAt": "2026-12-28T04:10:00Z",
            "sourceHash": "sha_13113",
            "project": "buildbetter",
            "subchannel": "electron",
            "title": "Admin merge buildbetter #13113 or wait for teammate review?",
            "situation": "Electron comparison layout screenshots verified cleanly and all 14 CI checks passed, while branch protection still requires one teammate review.",
            "blocker": "Admin merge crosses the ADMIN_MERGE red line and requires explicit owner approval.",
            "ask": "Should I run admin merge on #13113 now or wait for teammate review?",
            "goal": "Ship the fixed Electron comparison layout safely.",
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
              "unresolvedThreads": 1,
              "userStory": "Aligns side-by-side comparison cards across high-DPI displays.",
              "diffSummary": "3 renderer CSS and layout files"
            },
            "options": [
              {
                "id": "opt_wait",
                "value": "wait_for_review",
                "label": "Wait for teammate review",
                "summary": "Ping a reviewer and merge once approved.",
                "tradeoffs": "Adds review wait; preserves branch protection.",
                "consequence": "PR stays open until approved.",
                "after": "Merged via normal branch protection rules.",
                "undo": "easy",
                "undoHow": "Can still choose admin merge later.",
                "adminBypass": false,
                "recommended": true,
                "recommendedBecause": "CI is green and no urgent release requires bypassing review.",
                "requiresInput": false,
                "inputPrompt": null
              },
              {
                "id": "opt_admin",
                "value": "admin_merge",
                "label": "Admin merge #13113",
                "summary": "Bypass required review using --admin.",
                "tradeoffs": "Skips independent human code review.",
                "consequence": "Merges immediately to main.",
                "after": "Lands on main right away.",
                "undo": "hard",
                "undoHow": "Revert the merge commit on main.",
                "adminBypass": true,
                "recommended": false,
                "recommendedBecause": null,
                "requiresInput": false,
                "inputPrompt": null
              },
              {
                "id": "opt_custom",
                "value": "assign_reviewer",
                "label": "Request specific reviewer",
                "summary": "Ping a chosen teammate directly.",
                "tradeoffs": "Faster targeted review.",
                "consequence": "Assigns reviewer on GitHub.",
                "after": "Reviewer notified in Slack.",
                "undo": "easy",
                "undoHow": "Reassign reviewer anytime.",
                "adminBypass": false,
                "recommended": false,
                "recommendedBecause": null,
                "requiresInput": true,
                "inputPrompt": "Which GitHub username should I ping?"
              }
            ],
            "recommendation": {
              "optionValue": "wait_for_review",
              "label": "Wait for teammate review",
              "rationale": "All checks are green and branch protection can stay intact.",
              "confidence": "high"
            },
            "media": [
              {
                "id": "med_png",
                "mediaId": "med_png",
                "kind": "after",
                "mediaType": "image",
                "mimeType": "image/png",
                "label": "Electron comparison PNG",
                "url": "/api/media/med_png",
                "tailscaleUrl": "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_png",
                "previewUrl": "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_png?mt=1735363602000.abc",
                "pairGroupId": "pair_1"
              },
              {
                "id": "med_mp4",
                "mediaId": "med_mp4",
                "kind": "video",
                "mediaType": "video",
                "mimeType": "video/mp4",
                "label": "Walkthrough video",
                "url": "/api/media/med_mp4",
                "tailscaleUrl": "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_mp4",
                "previewUrl": "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_mp4?mt=1735363602000.def"
              },
              {
                "id": "med_html",
                "mediaId": "med_html",
                "kind": "html",
                "mediaType": "html",
                "mimeType": "text/html",
                "label": "Creative board HTML",
                "url": "/api/media/med_html",
                "tailscaleUrl": "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_html",
                "previewUrl": "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_html?mt=1735363602000.ghi"
              }
            ],
            "links": [
              { "label": "PR #13113", "url": "https://github.com/buildbetter-app/buildbetter/pull/13113", "kind": "pr" }
            ],
            "autoHandle": {
              "eligible": false,
              "crossedRedLine": true,
              "redLineCode": "ADMIN_MERGE"
            },
            "critic": {
              "passed": true,
              "passNumber": 1,
              "gradedAt": "2026-12-28T04:10:05Z",
              "scores": { "selfContained": 5, "prContext": 5, "mediaAccessible": 5, "optionsClear": 5, "noNoise": 5 },
              "failedGates": [],
              "issues": [],
              "selfFetchAttempted": false,
              "askBackAttempted": false,
              "askBackCount": 0
            }
          }
        }
        """

        let card = try JSONDecoder().decode(SupervisorCard.self, from: Data(json.utf8))
        let compiled = try XCTUnwrap(card.compiledDecision)
        XCTAssertEqual(compiled.version, 3)
        XCTAssertEqual(compiled.status, "ready")
        XCTAssertEqual(compiled.pr?.userStory, "Aligns side-by-side comparison cards across high-DPI displays.")
        XCTAssertEqual(compiled.options.count, 3)
        XCTAssertEqual(compiled.media.count, 3)
        XCTAssertEqual(compiled.media[1].mediaType, "video")
        XCTAssertEqual(compiled.media[2].mediaType, "html")
        XCTAssertTrue(card.isVisibleCompiledDecision)

        // Legacy SupervisorDecisionView.Media also decodes mediaType/mimeType/tailscaleUrl/previewUrl.
        let legacyMediaJSON = """
        {
          "id": "med_v",
          "kind": "video",
          "mediaType": "video",
          "mimeType": "video/mp4",
          "label": "Ad cut",
          "url": "/api/media/med_v",
          "tailscaleUrl": "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_v",
          "previewUrl": "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_v?mt=1735363602000.xyz"
        }
        """
        let decodedMedia = try JSONDecoder().decode(SupervisorDecisionView.Media.self, from: Data(legacyMediaJSON.utf8))
        XCTAssertEqual(decodedMedia.mediaType, "video")
        XCTAssertEqual(decodedMedia.mimeType, "video/mp4")
        XCTAssertEqual(decodedMedia.tailscaleUrl, "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_v")
        XCTAssertEqual(decodedMedia.previewUrl, "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_v?mt=1735363602000.xyz")
        XCTAssertEqual(decodedMedia.resolvedMediaType, "video")
        XCTAssertEqual(decodedMedia.preferredRawURL, "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_v?mt=1735363602000.xyz")
    }

    @MainActor
    func testFiltersOutEnrichingAndAutoHandledAcrossFormatAppModelAndProjectsBoard() {
        let ready = SupervisorCard(
            id: "card_ready",
            questionId: "fq_ready",
            headline: "Ready card",
            needsYou: true,
            project: "buildbetter",
            compiledDecision: CompiledDecision(
                questionId: "fq_ready",
                status: "ready",
                verdict: "needs_owner",
                project: "buildbetter",
                title: "Ready compiled decision",
                situation: "Checks passed.",
                ask: "Proceed?"
            )
        )
        let unreachable = SupervisorCard(
            id: "card_unreach",
            questionId: "fq_unreach",
            headline: "Unreachable card",
            needsYou: true,
            project: "buildbetter",
            compiledDecision: CompiledDecision(
                questionId: "fq_unreach",
                status: "unreachable",
                verdict: "needs_owner",
                project: "buildbetter",
                title: "Unreachable compiled decision",
                situation: "Agent did not reply.",
                blocker: "Timed out after ask-back.",
                ask: "How should we proceed?"
            )
        )
        // Even if needsYou were accidentally true on an enriching/auto_handled card, it must be hidden.
        let enriching = SupervisorCard(
            id: "card_enriching",
            questionId: "fq_enriching",
            headline: "Enriching card",
            needsYou: true,
            project: "buildbetter",
            compiledDecision: CompiledDecision(
                questionId: "fq_enriching",
                status: "enriching",
                verdict: "needs_owner",
                project: "buildbetter",
                title: "Enriching",
                situation: "Waiting on ask-back.",
                ask: "Wait?"
            )
        )
        let autoHandled = SupervisorCard(
            id: "card_auto",
            questionId: "fq_auto",
            headline: "Auto handled card",
            needsYou: false,
            project: "buildbetter",
            compiledDecision: CompiledDecision(
                questionId: "fq_auto",
                status: "auto_handled",
                verdict: "auto_handle",
                project: "buildbetter",
                title: "Merged main into #12742",
                situation: "Safe merge.",
                ask: "Merge main?"
            )
        )

        let questions = [
            FleetQuestion(id: "fq_enriching", title: "Enriching Q", needsYou: true,
                          compiledDecision: CompiledDecision(questionId: "fq_enriching", status: "enriching", verdict: "needs_owner")),
            FleetQuestion(id: "fq_auto", title: "Auto Q", needsYou: true,
                          compiledDecision: CompiledDecision(questionId: "fq_auto", status: "auto_handled", verdict: "auto_handle")),
            FleetQuestion(id: "fq_ready_q_only", title: "Visible Q", needsYou: true,
                          compiledDecision: CompiledDecision(questionId: "fq_ready_q_only", status: "ready", verdict: "needs_owner", project: "buildbetter", title: "Visible Question")),
        ]

        let state = FleetState(questions: questions, cards: [ready, unreachable, enriching, autoHandled])

        XCTAssertEqual(SupervisorFormat.resolvedCards(state).map(\.id), ["card_ready", "card_unreach"])
        XCTAssertEqual(
            Set(SupervisorFormat.allActionableCards(state).map(\.id)),
            Set(["card_ready", "card_unreach", "question:fq_ready_q_only"])
        )
        XCTAssertFalse(enriching.isVisibleCompiledDecision)
        XCTAssertFalse(autoHandled.isVisibleCompiledDecision)
        XCTAssertTrue(ready.isVisibleCompiledDecision)
        XCTAssertTrue(unreachable.isVisibleCompiledDecision)

        let model = makeModel()
        model.acceptFleetState(state)
        XCTAssertEqual(
            Set(model.ownerDecisions.map(\.id)),
            Set(["card_ready", "card_unreach", "question:fq_ready_q_only"])
        )
        XCTAssertEqual(model.fleetNeedsYouCount, 3)

        // ProjectsStatusBoard must also exclude enriching/auto_handled portfolio questions when fleetState knows they are hidden.
        let portfolio = FleetPortfolio(projects: [
            FleetPortfolioProject(
                id: "buildbetter",
                name: "buildbetter",
                counts: FleetPortfolioCounts(needsYou: 2),
                openQuestions: [
                    FleetPortfolioQuestion(id: "fq_ready", title: "Ready compiled decision"),
                    FleetPortfolioQuestion(id: "fq_enriching", title: "Stale enriching portfolio question"),
                    FleetPortfolioQuestion(id: "fq_auto", title: "Stale auto-handled portfolio question"),
                ]
            )
        ])
        let board = ProjectStatusBoardSnapshot.build(
            portfolio: portfolio,
            hierarchy: nil,
            fleetState: state,
            liveStateAuthoritative: true
        )
        let project = board.projects.first { $0.id == "buildbetter" }
        XCTAssertNotNil(project)
        XCTAssertEqual(Set(project?.decisions.map(\.id) ?? []), Set(["fq_ready", "fq_unreach", "fq_ready_q_only"]))
    }

    func testDecisionContractProjectsStrictlyFromCompiledDecisionWithoutFallbackBoilerplate() throws {
        // Card carries BOTH a stale legacy decisionView AND a canonical compiledDecision.
        let legacyView = SupervisorDecisionView(
            version: 2,
            kind: "choose",
            ask: "Legacy ask",
            today: "Where it stands: UI QA missing. Open the thread for full context.",
            goal: .init(title: "Legacy", text: "Legacy goal", unknown: false),
            status: .init(done: ["Where it stands: UI QA missing"], blocked: ["Open the thread for full context"], unverified: [], prs: [], unknown: false),
            decision: .init(question: "Legacy?", options: [
                .init(value: "answer_question", label: "Answer question")
            ], unknown: false),
            recommendation: .init(option: nil, label: nil, why: nil, unknown: true)
        )
        let compiled = CompiledDecision(
            questionId: "fq_e3fe2dd0fa164bdf",
            status: "ready",
            verdict: "needs_owner",
            project: "Paid Ads",
            title: "Choose Product Theory creative set",
            situation: "Three creative variants finished rendering and passed desktop and mobile QA.",
            blocker: "Creative sign-off needed before campaign launch.",
            ask: "Launch Variant B as primary or split-test A and B?",
            goal: "Ship Q1 Product Theory paid acquisition creatives.",
            pr: CompiledDecisionPR(
                ref: "acme/ads#13008",
                repo: "acme/ads",
                number: 13008,
                url: "https://github.com/acme/ads/pull/13008",
                title: "Add Product Theory creatives",
                ciState: "SUCCESS",
                reviewDecision: "APPROVED",
                userStory: "Adds three high-contrast video and HTML creative variants."
            ),
            options: [
                CompiledDecisionOption(
                    id: "split",
                    value: "split_test",
                    label: "Split-test A and B",
                    summary: "Run 50/50 split test for 48 hours.",
                    tradeoffs: "Splits initial spend across two variants.",
                    consequence: "Publishes both creatives to Meta Ads.",
                    after: "Attribution winner chosen after 48h.",
                    undo: "easy",
                    undoHow: "Pause losing variant in Meta Ads Manager.",
                    adminBypass: false,
                    recommended: true,
                    recommendedBecause: "Both cleared visual QA and give clean attribution.",
                    requiresInput: false
                ),
                CompiledDecisionOption(
                    id: "custom_budget",
                    value: "custom_budget",
                    label: "Set custom daily budget",
                    summary: "Specify exact daily spend before launch.",
                    tradeoffs: "Delays launch until budget entered.",
                    consequence: "Configures campaign daily cap.",
                    after: "Launches with your custom daily budget.",
                    undo: "easy",
                    undoHow: "Edit campaign budget anytime.",
                    adminBypass: false,
                    recommended: false,
                    requiresInput: true,
                    inputPrompt: "Enter daily budget in USD"
                )
            ],
            recommendation: CompiledDecisionRecommendation(
                optionValue: "split_test",
                label: "Split-test A and B",
                rationale: "Clean attribution in 48h.",
                confidence: "high"
            )
        )
        let card = SupervisorCard(
            id: "fq_e3fe2dd0fa164bdf",
            questionId: "fq_e3fe2dd0fa164bdf",
            kind: "agent-card",
            headline: "Product Theory creatives",
            needsYou: true,
            options: ["Answer question"],
            primaryAction: SupervisorCardAction(op: "open_chat", label: "Open in app"),
            decisionView: legacyView,
            compiledDecision: compiled
        )

        XCTAssertTrue(DecisionContract.ownsActions(card))
        let choices = DecisionContract.choices(for: card)
        XCTAssertEqual(choices.map(\.label), ["Split-test A and B", "Set custom daily budget"])
        XCTAssertEqual(choices[0].recommended, true)
        XCTAssertEqual(choices[0].tradeoff, "Splits initial spend across two variants.")
        XCTAssertEqual(choices[0].consequence, "Publishes both creatives to Meta Ads.")
        XCTAssertEqual(choices[0].after, "Attribution winner chosen after 48h.")
        XCTAssertEqual(choices[0].undo, "easy")
        XCTAssertEqual(choices[1].action.needsCustomInput, true)
        XCTAssertEqual(choices[1].action.inputPrompt, "Enter daily budget in USD")

        let effectiveView = try XCTUnwrap(card.effectiveDecisionView)
        XCTAssertEqual(effectiveView.version, 3)
        XCTAssertEqual(effectiveView.ask, "Launch Variant B as primary or split-test A and B?")
        XCTAssertEqual(effectiveView.today, "Three creative variants finished rendering and passed desktop and mobile QA.")

        let digest = card.needsYouDigest
        let allText = ([digest.title, digest.reason ?? ""] + digest.sections.map { "\($0.title): \($0.text)" }).joined(separator: "\n")
        XCTAssertFalse(allText.contains("Where it stands"))
        XCTAssertFalse(allText.contains("UI QA missing"))
        XCTAssertFalse(allText.contains("Open the thread for full context"))
        XCTAssertTrue(allText.contains("Three creative variants finished rendering"))

        let actions = NeedsYouActions(card: card)
        XCTAssertEqual(actions.decisions.map(\.label), ["Split-test A and B", "Set custom daily budget"])
        XCTAssertTrue(actions.decisions.last?.needsCustomInput == true)

        // Legacy fallback ONLY when compiledDecision == nil
        let legacyOnlyCard = SupervisorCard(
            id: "legacy_only",
            kind: "approval",
            headline: "Legacy headline",
            decisionView: legacyView
        )
        XCTAssertEqual(legacyOnlyCard.effectiveDecisionView?.ask, "Legacy ask")
    }

    func testMediaGalleryURLResolutionPrefersPreviewUrlAndRejectsUnsafeAndNeverRoutesVideoOrHtmlAsImage() throws {
        let auth = HubMediaAuthContext(
            baseURL: URL(string: "http://buildbot3.tailfc2f1c.ts.net:43210")!,
            bearerToken: "secret-token"
        )

        // 1. Video with previewUrl (?mt=...) -> prefers previewUrl directly without Bearer header hacks
        let videoWithPreview = SupervisorDecisionView.Media(
            id: "med_v1",
            kind: "video",
            mediaType: "video",
            mimeType: "video/mp4",
            label: "Variant B cut",
            url: "/api/media/med_v1",
            tailscaleUrl: "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_v1",
            previewUrl: "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_v1?mt=1735363602000.sig"
        )
        XCTAssertEqual(videoWithPreview.resolvedMediaType, "video")
        let target1 = try XCTUnwrap(DecisionMediaGallery.resolvedPlaybackTarget(for: videoWithPreview, auth: auth))
        XCTAssertEqual(target1.url.absoluteString, "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_v1?mt=1735363602000.sig")
        XCTAssertFalse(target1.requiresBearerAuth)

        // 2. Video without previewUrl, falling back to relative /api/media/... resolved via hubMediaAuth BEFORE TailscaleURLPolicy
        let videoRelativeOnly = SupervisorDecisionView.Media(
            id: "med_v2",
            kind: "screenshot",
            mediaType: nil,
            mimeType: nil,
            label: "Clip",
            url: "/api/media/med_v2.mov"
        )
        XCTAssertEqual(videoRelativeOnly.resolvedMediaType, "video", ".mov must never route to AuthenticatedHubImage")
        let target2 = try XCTUnwrap(DecisionMediaGallery.resolvedPlaybackTarget(for: videoRelativeOnly, auth: auth))
        XCTAssertEqual(target2.url.absoluteString, "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_v2.mov")
        XCTAssertTrue(target2.requiresBearerAuth)

        // 3. HTML artifact with previewUrl
        let htmlMedia = SupervisorDecisionView.Media(
            id: "med_h1",
            kind: "html",
            mediaType: "html",
            mimeType: "text/html; charset=utf-8",
            label: "Creative board",
            url: "/api/media/med_h1",
            previewUrl: "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_h1?mt=1735363602000.htmlsig"
        )
        XCTAssertEqual(htmlMedia.resolvedMediaType, "html")
        let target3 = try XCTUnwrap(DecisionMediaGallery.resolvedPlaybackTarget(for: htmlMedia, auth: auth))
        XCTAssertEqual(target3.url.absoluteString, "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_h1?mt=1735363602000.htmlsig")
        XCTAssertFalse(target3.requiresBearerAuth)

        // 4. Plain HTTP outside Tailscale is rejected by TailscaleURLPolicy
        let insecureVideo = SupervisorDecisionView.Media(
            id: "med_bad",
            kind: "video",
            mediaType: "video",
            mimeType: "video/mp4",
            label: "Insecure",
            url: "http://evil.example.com/clip.mp4"
        )
        XCTAssertNil(DecisionMediaGallery.resolvedPlaybackTarget(for: insecureVideo, auth: auth))

        // 5. Image stays "image"
        let imageMedia = SupervisorDecisionView.Media(
            id: "med_img",
            kind: "after",
            mediaType: "image",
            mimeType: "image/png",
            label: "After",
            url: "/api/media/med_img"
        )
        XCTAssertEqual(imageMedia.resolvedMediaType, "image")
    }

    @MainActor
    func testAppModelHandlesCompiledDecisionUpdatedAndBriefUpdatedSSEEvents() async throws {
        let model = makeModel()
        let fleetLoaded = expectation(description: "refreshes fleet state on compiled_decision_updated")
        let portfolioLoaded = expectation(description: "refreshes portfolio on brief_updated")

        let fleetJSON = """
        {
          "mode": "propose",
          "enabled": true,
          "running": false,
          "cards": [
            {
              "id": "fq_sse_1",
              "questionId": "fq_sse_1",
              "headline": "Compiled after ask-back",
              "needsYou": true,
              "compiledDecision": {
                "version": 3,
                "questionId": "fq_sse_1",
                "status": "ready",
                "verdict": "needs_owner",
                "project": "openAGI",
                "title": "Compiled after ask-back",
                "situation": "Agent replied with comparison video.",
                "ask": "Approve layout?"
              }
            },
            {
              "id": "fq_sse_enriching",
              "questionId": "fq_sse_enriching",
              "headline": "Still enriching",
              "needsYou": false,
              "compiledDecision": {
                "version": 3,
                "questionId": "fq_sse_enriching",
                "status": "enriching",
                "verdict": "needs_owner",
                "project": "openAGI",
                "title": "Still enriching",
                "situation": "Waiting on agent.",
                "ask": "Wait?"
              }
            }
          ],
          "questions": []
        }
        """
        let portfolioJSON = """
        {
          "projects": [
            {
              "id": "openagi",
              "name": "openAGI",
              "counts": { "running": 1, "waitingCi": 0, "needsYou": 1, "total": 1 }
            }
          ]
        }
        """

        var fleetCallCount = 0
        StubProtocol.handler = { request in
            let path = request.url?.path ?? ""
            let data: Data
            switch path {
            case "/fleet/api/state":
                fleetCallCount += 1
                if fleetCallCount == 1 { fleetLoaded.fulfill() }
                data = Data(fleetJSON.utf8)
            case "/fleet/api/portfolio":
                portfolioLoaded.fulfill()
                data = Data(portfolioJSON.utf8)
            case "/pending-actions", "/tasks/clarifications":
                data = Data("[]".utf8)
            default:
                data = Data("{}".utf8)
            }
            return (HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, data)
        }

        let fleetGen0 = model.fleetGeneration
        let inboxGen0 = model.inboxGeneration
        model.handle(.unknown(name: "compiled_decision_updated"))
        XCTAssertGreaterThan(model.fleetGeneration, fleetGen0)
        XCTAssertGreaterThan(model.inboxGeneration, inboxGen0)

        await fulfillment(of: [fleetLoaded], timeout: 3)
        // Wait briefly for MainActor assignment after network handler returns
        for _ in 0..<20 where model.ownerDecisions.isEmpty {
            try await Task.sleep(for: .milliseconds(25))
        }
        XCTAssertEqual(model.ownerDecisions.map(\.id), ["fq_sse_1"])

        let fleetGen1 = model.fleetGeneration
        model.handle(.unknown(name: "brief_updated"))
        XCTAssertGreaterThan(model.fleetGeneration, fleetGen1)
        await fulfillment(of: [portfolioLoaded], timeout: 3)
        for _ in 0..<20 where model.latestFleetPortfolio == nil {
            try await Task.sleep(for: .milliseconds(25))
        }
        XCTAssertEqual(model.latestFleetPortfolio?.projects.first?.name, "openAGI")
        model.suspendForOnboarding()
    }

    func testConversationInlineVisualItemDecodesVideoAndHtmlMediaAndPrefersPreviewUrl() throws {
        let json = """
        {
          "id": "msg_media_1",
          "role": "assistant",
          "text": "Here is the creative walkthrough and HTML board.",
          "at": "2026-12-28T07:00:00Z",
          "media": [
            {
              "id": "med_vid",
              "kind": "video",
              "mediaType": "video",
              "mimeType": "video/mp4",
              "label": "Walkthrough MP4",
              "url": "/api/media/med_vid",
              "tailscaleUrl": "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_vid",
              "previewUrl": "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_vid?mt=1735363602000.vidsig"
            },
            {
              "id": "med_mov_fallback",
              "kind": "screenshot",
              "label": "QuickTime Cut",
              "url": "/api/media/med_mov_fallback.mov"
            },
            {
              "id": "med_html",
              "kind": "html",
              "mediaType": "html",
              "mimeType": "text/html; charset=utf-8",
              "label": "Creative HTML",
              "url": "/api/media/med_html",
              "tailscaleUrl": "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_html",
              "previewUrl": "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_html?mt=1735363602000.htmlsig"
            },
            {
              "id": "med_webm",
              "url": "https://cdn.example.com/demo.webm"
            },
            {
              "id": "med_png",
              "kind": "after",
              "mediaType": "image",
              "mimeType": "image/png",
              "label": "After screenshot",
              "url": "/api/media/med_png",
              "previewUrl": "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_png?mt=1735363602000.pngsig"
            }
          ]
        }
        """

        let message = try ProtocolDecoder.json.decode(ConversationMessage.self, from: Data(json.utf8))
        let items = try XCTUnwrap(message.media)
        XCTAssertEqual(items.count, 5)

        let auth = HubMediaAuthContext(
            baseURL: URL(string: "http://buildbot3.tailfc2f1c.ts.net:43210")!,
            bearerToken: "secret-token"
        )

        // 1. Video with previewUrl -> prefers previewUrl directly without Bearer header hacks
        let video = items[0]
        XCTAssertEqual(video.mediaType, "video")
        XCTAssertEqual(video.mimeType, "video/mp4")
        XCTAssertEqual(video.tailscaleUrl, "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_vid")
        XCTAssertEqual(video.previewUrl, "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_vid?mt=1735363602000.vidsig")
        XCTAssertEqual(video.resolvedMediaType, "video")
        XCTAssertEqual(video.preferredRawURL, "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_vid?mt=1735363602000.vidsig")
        let videoTarget = try XCTUnwrap(DecisionMediaGallery.resolvedPlaybackTarget(for: video.asDecisionMedia(), auth: auth))
        XCTAssertEqual(videoTarget.url.absoluteString, "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_vid?mt=1735363602000.vidsig")
        XCTAssertFalse(videoTarget.requiresBearerAuth)

        // 2. Relative .mov without explicit mediaType -> inferred as video, resolved via hubMediaAuth BEFORE TailscaleURLPolicy
        let mov = items[1]
        XCTAssertEqual(mov.resolvedMediaType, "video")
        let movTarget = try XCTUnwrap(DecisionMediaGallery.resolvedPlaybackTarget(for: mov.asDecisionMedia(), auth: auth))
        XCTAssertEqual(movTarget.url.absoluteString, "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_mov_fallback.mov")
        XCTAssertTrue(movTarget.requiresBearerAuth)

        // 3. HTML artifact -> resolvedMediaType == "html", prefers previewUrl
        let html = items[2]
        XCTAssertEqual(html.resolvedMediaType, "html")
        let htmlTarget = try XCTUnwrap(DecisionMediaGallery.resolvedPlaybackTarget(for: html.asDecisionMedia(), auth: auth))
        XCTAssertEqual(htmlTarget.url.absoluteString, "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_html?mt=1735363602000.htmlsig")
        XCTAssertFalse(htmlTarget.requiresBearerAuth)

        // 4. .webm -> inferred as video, never routed to image
        XCTAssertEqual(items[3].resolvedMediaType, "video")

        // 5. Image -> remains image
        XCTAssertEqual(items[4].resolvedMediaType, "image")
        XCTAssertEqual(items[4].preferredRawURL, "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/med_png?mt=1735363602000.pngsig")

        // Pairing preserves mediaType / tailscaleUrl / previewUrl
        let paired = InlineVisualItem.pairConsecutive([
            InlineVisualItem(id: "b", url: "/api/media/b", kind: "before", mediaType: "image", tailscaleUrl: "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/b", previewUrl: "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/b?mt=1.a"),
            InlineVisualItem(id: "a", url: "/api/media/a", kind: "after", mediaType: "image", tailscaleUrl: "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/a", previewUrl: "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/a?mt=1.b")
        ])
        XCTAssertEqual(paired.count, 2)
        XCTAssertEqual(paired[0].pairGroupId, "pair_1")
        XCTAssertEqual(paired[0].previewUrl, "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/b?mt=1.a")
        XCTAssertEqual(paired[1].tailscaleUrl, "http://buildbot3.tailfc2f1c.ts.net:43210/api/media/a")
    }
}
