import SupervisorChannelsKit
import SwiftUI
import UserNotifications
import WatchKit

@main
struct OpenAGIWatchApp: App {
    @WKApplicationDelegateAdaptor private var delegate: WatchAppDelegate
    @State private var store = WatchStore.shared

    var body: some Scene {
        WindowGroup {
            NavigationStack {
                WatchFixture.screen ?? WatchFixture.chatConfirm ?? AnyView(WatchHomeView())
            }
            .environment(store)
            .sheet(isPresented: Binding(
                get: { store.pendingNotificationAction != nil },
                set: { if !$0 { store.pendingNotificationAction = nil } }
            )) {
                if let pending = store.pendingNotificationAction {
                    WatchNotificationConfirmView(pending: pending) { store.pendingNotificationAction = nil }
                        .environment(store)
                }
            }
        }
    }
}

/// Supervisor alerts mirrored from the iPhone arrive here when the owner taps
/// one of their buttons on the Watch. Nothing is sent from the notification:
/// the Watch opens a confirmation against the card as the phone last saw it.
final class WatchAppDelegate: NSObject, WKApplicationDelegate, UNUserNotificationCenterDelegate {
    func applicationDidFinishLaunching() {
        UNUserNotificationCenter.current().delegate = self
        Task { @MainActor in WatchStore.shared.start() }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                            withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .list, .sound])
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                            withCompletionHandler completionHandler: @escaping () -> Void) {
        let action = SupervisorAnswerAction.from(actionIdentifier: response.actionIdentifier,
                                                 defaultActionIdentifier: UNNotificationDefaultActionIdentifier,
                                                 userInfo: response.notification.request.content.userInfo,
                                                 userText: (response as? UNTextInputNotificationResponse)?.userText)
        let done = WatchSendableBox(value: completionHandler)
        Task { @MainActor in
            if let action, action != .open { WatchStore.shared.pendingNotificationAction = action }
            WatchStore.shared.refresh()
            done.value()
        }
    }
}

/// A notification button tapped on the Watch, confirmed against the card.
struct WatchNotificationConfirmView: View {
    let pending: SupervisorAnswerAction
    let onClose: () -> Void
    @Environment(WatchStore.self) private var store

    var body: some View {
        if let action = resolved {
            WatchConfirmView(action: action, onClose: onClose)
        } else {
            VStack(spacing: 8) {
                Text("This decision was already answered or resolved, or the iPhone hasn't shown it to this Watch yet. Nothing was sent.")
                    .font(.footnote)
                Button("OK", action: onClose)
            }
            .accessibilityIdentifier("watch-notification-nothing-to-send")
        }
    }

    private var resolved: SupervisorDeviceAction? {
        let questionId: String
        switch pending {
        case let .answer(id, _), let .reply(id, _), let .dismiss(id): questionId = id
        case .open: return nil
        }
        guard let card = store.snapshot?.cards.first(where: { $0.id == questionId }) else { return nil }
        switch pending {
        case let .answer(_, answer):
            if card.hasItems { return nil }
            if let choice = card.choices.first(where: { $0.label.caseInsensitiveCompare(answer) == .orderedSame || ($0.value ?? "").caseInsensitiveCompare(answer) == .orderedSame }) {
                return card.action(for: choice, origin: .notification)
            }
            return SupervisorDeviceAction(id: SupervisorDeviceAction.newID(prefix: "watch"), kind: .card(op: "answer", value: answer),
                                          target: card.target(), label: "Answer: \(answer)", origin: .notification)
        case let .reply(_, text):
            return card.replyAction(text, origin: .notification)
        case .dismiss:
            return SupervisorDeviceAction(id: SupervisorDeviceAction.newID(prefix: "watch"), kind: .card(op: "dismiss", value: "dismiss"),
                                          target: card.target(), label: "Dismiss", origin: .notification)
        case .open:
            return nil
        }
    }
}
