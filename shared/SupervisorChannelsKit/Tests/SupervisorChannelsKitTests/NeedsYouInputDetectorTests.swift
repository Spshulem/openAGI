import SupervisorChannelsKit
import XCTest

final class NeedsYouInputDetectorTests: XCTestCase {
    func testExplicitFlagForcesCustomInputEvenForConcreteLabel() {
        XCTAssertTrue(NeedsYouInputDetector.requiresCustomInput(label: "Approve", explicitFlag: true))
        XCTAssertTrue(NeedsYouInputDetector.requiresCustomInput(label: "Merge #11295", explicitFlag: true))
        XCTAssertTrue(NeedsYouInputDetector.requiresCustomInput(label: "", explicitFlag: true))
    }

    func testDetectsInputSeekingPlaceholderLabels() {
        let inputLabels = [
            "Choose a domain",
            "choose a domain",
            "  Choose a custom domain  ",
            "Choose target environment",
            "Pick an owner",
            "Pick a region",
            "Select a branch",
            "Select deployment target",
            "Name Studio owner",
            "name Studio owner",
            "Identify TikTok owner",
            "Identify the reviewer",
            "Provide API key",
            "Provide rollout window",
            "Enter domain name",
            "Enter confirmation code",
            "Specify version",
            "Specify target host",
            "Supply credentials",
            "Share staging URL",
            "Share credentials",
            "Answer question",
            "Custom answer",
            "Custom domain",
            "Custom…",
            "Other",
            "Other…",
            "Other (specify)",
            "Other option",
            "Type custom answer…",
            "Fill in release notes",
        ]

        for label in inputLabels {
            XCTAssertTrue(
                NeedsYouInputDetector.requiresCustomInput(label: label),
                "Expected input-seeking label to require custom input: \(label)"
            )
        }
    }

    func testConcreteChoicesAndActionsDoNotTriggerCustomInput() {
        let concreteLabels = [
            "Approve",
            "Approve both",
            "Defer both",
            "Merge #11295",
            "Wait",
            "Wait for CI",
            "Hold",
            "Skip",
            "Yes",
            "No",
            "Review #449",
            "Exclude mobile PRs",
            "Check PR",
            "Enable in production",
            "Keep disabled",
            "Install on iPhone and Watch",
            "Fix iPhone issues",
            "Start desktop/web verification",
            "Close iPhone scope",
            "Authorize workaround",
            "Open thread",
            "Later",
            "Dismiss",
            "Retry",
            "Fix CI",
            "Merge & deploy",
            "Admin merge",
            "Keep current",
            "Us-east-2",
            "Eu-west-1",
            "",
            "   ",
        ]

        for label in concreteLabels {
            XCTAssertFalse(
                NeedsYouInputDetector.requiresCustomInput(label: label),
                "Expected concrete choice/action NOT to require custom input: \(label)"
            )
            XCTAssertFalse(
                NeedsYouInputDetector.requiresCustomInput(label: label, explicitFlag: false),
                "Expected explicitFlag=false concrete choice NOT to require custom input: \(label)"
            )
        }
    }

    func testSuggestedPlaceholderAdaptsToDomainAndOwnerAndFallback() {
        XCTAssertEqual(
            NeedsYouInputDetector.suggestedPlaceholder(for: "Choose a domain"),
            "Type domain (e.g. share.buildbetter.app)…"
        )
        XCTAssertEqual(
            NeedsYouInputDetector.suggestedPlaceholder(for: "Provide value", headline: "Pick production domain"),
            "Type domain (e.g. share.buildbetter.app)…"
        )
        XCTAssertEqual(
            NeedsYouInputDetector.suggestedPlaceholder(for: "Name Studio owner"),
            "Type owner name or handle…"
        )
        XCTAssertEqual(
            NeedsYouInputDetector.suggestedPlaceholder(for: "Identify TikTok owner"),
            "Type owner name or handle…"
        )
        XCTAssertEqual(
            NeedsYouInputDetector.suggestedPlaceholder(for: "Other"),
            "Type your answer…"
        )
    }

    func testSuggestedPromptPrefersExplicitPrompt() {
        XCTAssertEqual(
            NeedsYouInputDetector.suggestedPrompt(for: "Choose a domain", explicitPrompt: "Which public share domain should we bind?"),
            "Which public share domain should we bind?"
        )
        XCTAssertEqual(
            NeedsYouInputDetector.suggestedPrompt(for: "Choose a domain", explicitPrompt: "   "),
            "Provide your answer for: Choose a domain"
        )
        XCTAssertEqual(
            NeedsYouInputDetector.suggestedPrompt(for: nil),
            "Provide your custom answer"
        )
    }

    func testFirstPersonInputPromisesRequireCustomInputWithHelpfulPlaceholders() {
        XCTAssertTrue(NeedsYouInputDetector.requiresCustomInput(label: "I'll provide a local file path"))
        XCTAssertTrue(NeedsYouInputDetector.requiresCustomInput(label: "I’ll provide a local file path"))
        XCTAssertTrue(NeedsYouInputDetector.requiresCustomInput(label: "I’ll provide a private URL"))
        XCTAssertTrue(NeedsYouInputDetector.requiresCustomInput(label: "I will share the link"))
        XCTAssertEqual(
            NeedsYouInputDetector.suggestedPlaceholder(for: "I’ll provide a local file path"),
            "Type local file path (e.g. ~/Movies/clip.mp4)…"
        )
        XCTAssertEqual(
            NeedsYouInputDetector.suggestedPlaceholder(for: "I’ll provide a private URL"),
            "Type URL (e.g. https://example.com)…"
        )
    }
}
