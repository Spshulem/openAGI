import Observation
import UIKit
import UserNotifications

// The UIKit half SwiftUI's App has no hooks for: the APNs device token, and
// the notification-center delegate, which must be set before launch finishes
// or a tapped answer button that cold-launches the app is lost.
final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        #if DEBUG
        if UITestProtocol.isEnabled { return true }
        #endif
        UNUserNotificationCenter.current().delegate = self
        // Register fixed categories before any background delivery. The
        // notification service extension registers per-question categories
        // later, but approval buttons must also exist when the app is cold.
        SupervisorCategories.register(SupervisorCategories.base())
        SupervisorCategories.register(SupervisorCategories.approval())
        // A paired phone refreshes its token every launch (Apple's advice:
        // tokens can change). Permission is asked later, by PushRegistrar.
        if Credentials.load()?.isEmbedded == false { application.registerForRemoteNotifications() }
        // The Watch link and the outbox start with the process, not with a
        // screen: iOS may launch this app in the background just to deliver
        // a Watch action or recording, and no view appears then.
        MainActor.assumeIsolated {
            SupervisorActionCenter.shared.start()
            WatchBridge.shared.start()
        }
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        PushRegistrar.shared.didRegister(deviceToken: deviceToken)
    }

    // No team / no aps-environment (the default ad-hoc build) lands here.
    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        PushRegistrar.shared.didFailToRegister(error: error)
    }

    // In the foreground a supervisor alert still shows as a banner: the
    // owner may be on another tab.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                            withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .list, .sound])
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                            withCompletionHandler completionHandler: @escaping () -> Void) {
        let userInfo = response.notification.request.content.userInfo
        let approval = ApprovalAction.from(actionIdentifier: response.actionIdentifier,
                                           defaultActionIdentifier: UNNotificationDefaultActionIdentifier,
                                           userInfo: userInfo)
        let action = SupervisorAnswerAction.from(actionIdentifier: response.actionIdentifier,
                                                 defaultActionIdentifier: UNNotificationDefaultActionIdentifier,
                                                 userInfo: userInfo,
                                                 userText: (response as? UNTextInputNotificationResponse)?.userText)
        let questionID = (userInfo[SupervisorPushContent.questionIdKey] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let threadKey = (userInfo[SupervisorPushContent.threadKeyKey] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let notificationID = response.notification.request.identifier
        let digestTab = DailyDigestNotifier.tab(for: userInfo)
        let done = UncheckedSendableBox(value: completionHandler)
        Task { @MainActor in
            // Phone-only mode's morning plan and evening recap.
            if let digestTab {
                PushRouter.shared.wantsTab = digestTab
                done.value()
                return
            }
            // An approval alert, or the result that replaced one.
            switch approval {
            case .open?:
                PushRouter.shared.wantsTab = .inbox
                done.value()
                return
            case let decision?:
                await ApprovalActionSender.send(decision, notificationID: notificationID)
                done.value()
                return
            case nil:
                break
            }
            switch action {
            case .open?:
                // A verified-outcome alert opens the catch-up, not a card.
                if let questionID, let route = PushRouter.ChatRoute(questionID) {
                    PushRouter.shared.dismissesSheets = true
                    PushRouter.shared.pendingChat = route
                } else if let questionID, questionID.hasPrefix(SupervisorPushContent.outcomePrefix) {
                    PushRouter.shared.wantsCatchUp = true
                    PushRouter.shared.wantsSupervisor = true
                } else {
                    PushRouter.shared.openSupervisor(questionID: questionID, threadKey: threadKey)
                }
            case let action?:
                // Confirmed in the app against the live card, then sent once.
                PushRouter.shared.pendingNotificationAction = action
                PushRouter.shared.wantsSupervisor = true
                UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [notificationID])
            case nil:
                break
            }
            done.value()
        }
    }
}

// A notification tap asks for the Supervisor tab and, when present, deep-links
// straight into the exact question/thread context sheet. RootTabView watches
// this, including on a cold launch where the tap arrives before it exists.
@Observable
@MainActor
final class PushRouter {
    static let shared = PushRouter()
    struct ChatRoute: Equatable {
        let thread: ConversationThread
        let conversationID: String

        init?(_ id: String) {
            let parts = id.components(separatedBy: ":")
            guard parts.count == 4, parts[0] == "message",
                  let thread = ConversationThread(rawValue: parts[1]),
                  parts[2] == "main" || UUID(uuidString: parts[2]) != nil,
                  !parts[3].isEmpty else { return nil }
            self.thread = thread
            conversationID = parts[2]
        }
    }
    var pendingChat: ChatRoute?
    var wantsSupervisor = false
    var pendingQuestionID: String?
    // A notification button or reply waiting for the owner to confirm it
    // against the live card (SupervisorActionConfirmSheet).
    var pendingNotificationAction: SupervisorAnswerAction?
    // A verified-outcome alert asks for the catch-up.
    var wantsCatchUp = false
    var pendingThreadKey: String?
    // Any other tab a notification tap asks for.
    var wantsTab: AppTab?
    // Set by every Supervisor link (notification, Live Activity, Shortcut):
    // whatever sheet is up closes once, so an overview request is not hidden
    // behind an older session and a linked one can present.
    var dismissesSheets = false

    func openSupervisor(questionID: String? = nil, threadKey: String? = nil) {
        dismissesSheets = true
        if let q = questionID?.trimmingCharacters(in: .whitespacesAndNewlines), !q.isEmpty {
            pendingQuestionID = q
        }
        if let t = threadKey?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty {
            pendingThreadKey = t
        }
        wantsSupervisor = true
    }
}
