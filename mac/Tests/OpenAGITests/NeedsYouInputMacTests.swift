import SupervisorChannelsKit
import XCTest
@testable import OpenAGI

@MainActor
final class NeedsYouInputMacTests: XCTestCase {
  func testFleetCardActionDecodesOptionalInputFieldsAndPreservesBackCompat() throws {
    let modern = try JSONDecoder().decode(FleetCardAction.self, from: Data("""
      {
        "op": "answer",
        "label": "Choose a domain",
        "value": "choose_domain",
        "requiresInput": true,
        "inputPrompt": "Which domain should host share links?",
        "inputPlaceholder": "share.buildbetter.app"
      }
      """.utf8))
    XCTAssertEqual(modern.requiresInput, true)
    XCTAssertEqual(modern.inputPrompt, "Which domain should host share links?")
    XCTAssertEqual(modern.inputPlaceholder, "share.buildbetter.app")
    XCTAssertTrue(modern.needsCustomInput)

    let legacy = try JSONDecoder().decode(FleetCardAction.self, from: Data("""
      { "op": "answer", "label": "Approve", "value": "approve" }
      """.utf8))
    XCTAssertNil(legacy.requiresInput)
    XCTAssertNil(legacy.inputPrompt)
    XCTAssertNil(legacy.inputPlaceholder)
    XCTAssertFalse(legacy.needsCustomInput)

    let heuristic = try JSONDecoder().decode(FleetCardAction.self, from: Data("""
      { "op": "answer", "label": "Name Studio owner", "value": "name_studio_owner" }
      """.utf8))
    XCTAssertNil(heuristic.requiresInput)
    XCTAssertTrue(heuristic.needsCustomInput)
  }

  func testDecisionPresentationPropagatesInputMetadataToButtons() throws {
    let card = try JSONDecoder().decode(FleetCardBrief.self, from: Data("""
      {
        "id": "fq_domain",
        "decisionView": {
          "version": 1,
          "goal": { "title": "Configure share domain", "text": "Set up public links", "unknown": false },
          "status": { "done": [], "blocked": ["Needs domain"], "unverified": [], "prs": [], "unknown": false },
          "decision": {
            "question": "Which share domain should we configure?",
            "options": [
              {
                "value": "choose_domain",
                "label": "Choose a domain",
                "requiresInput": true,
                "inputPrompt": "Enter the domain to bind",
                "inputPlaceholder": "share.buildbetter.app"
              },
              {
                "value": "wait",
                "label": "Wait"
              }
            ],
            "unknown": false
          },
          "recommendation": { "unknown": true }
        },
        "primaryAction": { "op": "answer", "label": "Choose a domain", "value": "choose_domain" },
        "secondaryAction": { "op": "answer", "label": "Wait", "value": "wait" }
      }
      """.utf8))

    let presentation = try XCTUnwrap(FleetDecisionPresentation.make(question: nil, card: card))
    XCTAssertEqual(presentation.buttons.count, 2)

    let domainButton = try XCTUnwrap(presentation.buttons.first { $0.value == "choose_domain" })
    XCTAssertTrue(domainButton.needsCustomInput)
    XCTAssertEqual(domainButton.requiresInput, true)
    XCTAssertEqual(domainButton.inputPrompt, "Enter the domain to bind")
    XCTAssertEqual(domainButton.inputPlaceholder, "share.buildbetter.app")

    let draft = NeedsYouInlineAnswerDraft.forButton(domainButton, headline: "Configure share domain")
    XCTAssertEqual(draft.prompt, "Enter the domain to bind")
    XCTAssertEqual(draft.placeholder, "share.buildbetter.app")

    let waitButton = try XCTUnwrap(presentation.buttons.first { $0.value == "wait" })
    XCTAssertFalse(waitButton.needsCustomInput)
  }

  func testInlineDraftFallbackPlaceholders() {
    let button = FleetDecisionButton(value: "choose", label: "Choose a domain", recommended: false, adminBypass: false)
    let draft = NeedsYouInlineAnswerDraft.forButton(button)
    XCTAssertEqual(draft.prompt, "Provide your answer for: Choose a domain")
    XCTAssertEqual(draft.placeholder, "Type domain (e.g. share.buildbetter.app)…")

    let customDraft = NeedsYouInlineAnswerDraft.forOption(label: nil, headline: "Identify TikTok owner")
    XCTAssertEqual(customDraft.prompt, "Provide your custom answer")
    XCTAssertEqual(customDraft.placeholder, "Type owner name or handle…")
  }
}
