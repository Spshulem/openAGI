import Foundation
import SupervisorChannelsKit

/// Stands in for the iPhone app's test protocol, which the shared dictation
/// and discovery sources check for in debug builds.
#if DEBUG
enum UITestProtocol {
    static var isEnabled: Bool { ProcessInfo.processInfo.arguments.contains("--ui-testing") }
    static let dictationTranscript = "Hold the release until the tests pass, then tell me what changed."
}

/// Sample data for simulator screenshots: `--demo chat`. Debug builds only;
/// it never contacts a server.
@MainActor
enum VisionDemo {
    enum Scene: String { case meet, setup, chat, ping, talk }

    static var requested: Scene? {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "--demo"), index + 1 < arguments.count else { return nil }
        return Scene(rawValue: arguments[index + 1])
    }

    static func apply(_ scene: Scene, to model: VisionModel) {
        guard scene != .meet, scene != .setup else { return }
        let start = Date().addingTimeInterval(-600)
        func line(_ id: String, _ role: ConversationMessage.Role, _ text: String, _ offset: Double, _ source: String? = nil) -> ConversationMessage {
            ConversationMessage(id: id, role: role, text: text, at: start.addingTimeInterval(offset), sourceName: source)
        }
        let card = SupervisorWatchCard(
            id: "demo-release", revision: "1", headline: "Ship the search update today?",
            detail: "All checks pass. Two people reported slow results on the old version.",
            project: "Sample Notes", recommendation: "Ship it", recipient: "Search agent",
            choices: [.init(label: "Ship it", op: "answer", value: "Ship it", recommended: true),
                      .init(label: "Wait until Monday", op: "answer", value: "Wait until Monday")])
        model.loadDemo(messages: [
            .supervisor: [
                line("1", .user, "What moved while I was out?", 0, "iPhone"),
                line("2", .assistant, "Three things finished:\n\n• **Search update** is ready and all checks pass.\n• **Onboarding copy** was rewritten and reviewed.\n• **Crash on launch** is fixed.\n\nThe search update needs your decision.", 20),
                line("3", .user, "What's the risk with search?", 300),
                line("4", .assistant, "Low. It changes ranking only, and it can be switched off without a new release.", 320)
            ],
            .agent: [line("5", .assistant, "Ready when you are.", 0)]
        ], cards: [card], ping: scene == .ping ? card : nil)
        if scene != .chat { model.requestPresence() }
    }
}
#endif
