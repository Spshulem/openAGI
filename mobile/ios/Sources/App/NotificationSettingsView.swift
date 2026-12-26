import ActivityKit
import SwiftUI
import UIKit
import UserNotifications

/// The phone's notification contract is explicit and inspectable. Progress
/// stays in the Live Activity; alerts are reserved for a real owner decision,
/// an approval, a message or a verified outcome.
struct NotificationSettingsView: View {
    @Environment(\.scenePhase) private var scenePhase
    @Environment(AppModel.self) private var model
    @Environment(\.appCanvas) private var canvas
    @AppStorage(PushRegistrar.alertsEnabledKey) private var alertsEnabled = true
    @AppStorage(PushRegistrar.messagesEnabledKey) private var messagesEnabled = true
    @AppStorage(PushRegistrar.approvalsEnabledKey) private var approvalsEnabled = true
    @AppStorage(PushRegistrar.outcomesEnabledKey) private var outcomesEnabled = true
    @AppStorage(PushRegistrar.activitiesEnabledKey) private var activitiesEnabled = true
    @AppStorage(PushRegistrar.previewsKey) private var previews = "full"

    @State private var authorization: UNAuthorizationStatus = .notDetermined
    @State private var systemAllowsActivities = ActivityAuthorizationInfo().areActivitiesEnabled
    @State private var registration: PushRegistrationStatus?
    @State private var localStatus = PushRegistrar.localStatus()
    @State private var isLoading = false
    @State private var error: String?

    var body: some View {
        Form {
            Section {
                statusRow
                LabeledContent("APNs environment", value: localStatus.environment)
                LabeledContent("Device token", value: localStatus.hasDeviceToken ? "Received" : "Not received")
                LabeledContent("Push key mirror", value: PushKeyStore.hasSharedMirror() ? "Ready" : "Missing")
                if let tokenReceivedAt = localStatus.tokenReceivedAt {
                    LabeledContent("Token updated", value: tokenReceivedAt.formatted(date: .abbreviated, time: .shortened))
                }
                if let delivery = registration?.delivery, let attemptedAt = delivery.attemptedAt {
                    LabeledContent("Last push attempt", value: attemptedAt.formatted(date: .abbreviated, time: .shortened))
                    LabeledContent("Relay result", value: delivery.result == "ok" ? "Accepted by APNs" : delivery.error ?? "Unknown")
                    if let receipt = delivery.apnsId {
                        LabeledContent("APNs ID", value: receipt).textSelection(.enabled)
                    }
                }
                if let registrationError = localStatus.registrationError {
                    Label(registrationError, systemImage: "exclamationmark.triangle")
                        .font(.caption)
                        .foregroundStyle(Theme.caution)
                }
                if authorization == .denied {
                    Button("Open iOS Notification Settings", systemImage: "gear") {
                        openSystemSettings()
                    }
                } else if authorization != .authorized && authorization != .provisional {
                    Button("Allow Notifications", systemImage: "bell.badge") {
                        Task { await requestPermission() }
                    }
                }
                Button {
                    Task { await repairRegistration() }
                } label: {
                    HStack {
                        Label("Refresh registration", systemImage: "arrow.clockwise")
                        Spacer()
                        if isLoading { ProgressView() }
                    }
                }
                .disabled(isLoading)
            } header: {
                Text("Delivery")
            } footer: {
                Text("This readback distinguishes iOS permission, phone registration, and server delivery. Re-pairing is not required when registration only needs repair.")
            }

            Section {
                Toggle("Needs You alerts", isOn: $alertsEnabled)
                    .onChange(of: alertsEnabled) { _, _ in syncPreferences() }
                Toggle("Chat messages", isOn: $messagesEnabled)
                    .onChange(of: messagesEnabled) { _, _ in syncPreferences() }
                Toggle("Approval quick actions", isOn: $approvalsEnabled)
                    .onChange(of: approvalsEnabled) { _, _ in syncPreferences() }
                Toggle("Verified outcome alerts", isOn: $outcomesEnabled)
                    .onChange(of: outcomesEnabled) { _, _ in syncPreferences() }
                if !model.isOnPhone {
                    Toggle("OpenAGI Live", isOn: systemAllowsActivities ? $activitiesEnabled : .constant(false))
                        .disabled(!systemAllowsActivities)
                        .accessibilityIdentifier("settings-live-activity")
                        .onChange(of: activitiesEnabled) { _, _ in syncPreferences() }
                }
            } header: {
                Text("What can interrupt you")
            } footer: {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Needs You and approval alerts offer actions. Message alerts open the conversation without showing chat text.")
                    if !model.isOnPhone {
                        Text(systemAllowsActivities
                             ? "OpenAGI Live shows active sessions and CI on the Lock Screen and in the Dynamic Island."
                             : "Turn on Live Activities in iOS Settings › Apps › OpenAGI to use OpenAGI Live.")
                    }
                }
            }

            Section {
                Picker("Lock Screen details", selection: $previews) {
                    Text("Show details").tag("full")
                    Text("Private").tag("private")
                }
                .onChange(of: previews) { _, _ in syncPreferences() }
            } header: {
                Text("Privacy")
            } footer: {
                Text(previews == "full"
                     ? "Notification text may include the decision or project name on the Lock Screen."
                     : "Lock Screen alerts say only that OpenAGI needs you; the details stay inside the app.")
            }

            if let error {
                Section {
                    Label(error, systemImage: "exclamationmark.triangle")
                        .foregroundStyle(Theme.caution)
                }
            }
        }
        .scrollContentBackground(.hidden)
        .background(canvas)
        .navigationTitle("Notifications")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: scenePhase) { if scenePhase == .active { await refresh() } }
        .task {
            for await enabled in ActivityAuthorizationInfo().activityEnablementUpdates {
                systemAllowsActivities = enabled
            }
        }
    }

    private var statusRow: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: statusSymbol)
                .foregroundStyle(statusColor)
                .frame(width: 22)
            VStack(alignment: .leading, spacing: 3) {
                Text(statusTitle)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Theme.ink)
                Text(statusDetail)
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
        }
        .accessibilityIdentifier("notifications-status")
    }

    private var statusTitle: String {
        if authorization == .notDetermined { return "Allow notifications to receive alerts" }
        if authorization == .denied { return "iOS notifications are off" }
        if registration?.sendingEnabled == false { return "Push is disabled on the hub" }
        if localStatus.registrationError != nil { return "APNs registration failed" }
        if let error = localStatus.syncError { return error }
        if !localStatus.hasDeviceToken { return "Waiting for an APNs device token" }
        if let environment = registration?.environment, environment != localStatus.environment { return "APNs environment mismatch" }
        if registration?.delivery?.result == "error" || registration?.delivery?.result == "gone" { return "The server could not deliver the last push" }
        if registration?.renew == true { return "OpenAGI needs to renew this phone" }
        if registration?.registered == true && registration?.alerts == true { return "OpenAGI notifications are connected" }
        if registration?.registered == true { return "Phone registered, alerts disabled" }
        return "OpenAGI notification status unknown"
    }

    private var statusDetail: String {
        if authorization == .denied { return "Allow notifications in iOS Settings, then return here and refresh registration." }
        if registration?.sendingEnabled == false { return "Check the hub’s push configuration before refreshing registration." }
        if localStatus.registrationError != nil { return "Check the app’s Push Notifications capability and signing profile, then refresh registration." }
        if localStatus.syncError != nil { return "Check your connection, then refresh registration." }
        if !localStatus.hasDeviceToken { return "iOS has not returned a token. Refresh registration on a signed device build." }
        guard let registration else { return "The server has not confirmed a push registration for this phone." }
        if let environment = registration.environment, environment != localStatus.environment {
            return "This phone is using \(localStatus.environment), but the server has \(environment). Refresh registration."
        }
        if let delivery = registration.delivery, let error = delivery.error {
            return "The last \(delivery.type ?? "push") attempt failed: \(error). Refresh registration or check the relay’s APNs configuration."
        }
        if !registration.registered { return "The hub has no registration for this phone. Refresh registration to reconnect." }
        if registration.renew { return "The server rejected the current push channel. Refresh registration to create a replacement." }
        let parts = [
            registration.questions ? "Needs You" : nil,
            registration.messages == true ? "messages" : nil,
            registration.approvals ? "approvals" : nil,
            registration.outcomes ? "verified outcomes" : nil,
            registration.activities && !registration.noLiveActivity ? "Live Activity" : "alerts only"
        ].compactMap { $0 }
        return parts.isEmpty ? "No interrupting channels are enabled." : "Connected: " + parts.joined(separator: " · ")
    }

    private var needsAttention: Bool {
        authorization == .denied || registration?.sendingEnabled == false || registration?.renew == true || localStatus.registrationError != nil ||
        localStatus.syncError != nil || registration?.delivery?.error != nil ||
        (registration?.environment.map { $0 != localStatus.environment } ?? false)
    }

    private var statusSymbol: String {
        if needsAttention { return "exclamationmark.triangle.fill" }
        if registration?.registered == true && registration?.alerts == true { return "checkmark.circle.fill" }
        return "bell.badge"
    }

    private var statusColor: Color {
        if needsAttention { return Theme.caution }
        if registration?.registered == true && registration?.alerts == true { return Theme.live }
        return Theme.muted
    }

    private func refresh() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        authorization = settings.authorizationStatus
        localStatus = PushRegistrar.localStatus()
        do {
            registration = try await model.client.pushRegistrationStatus()
            error = nil
        } catch {
            registration = nil
            self.error = "The connected OpenAGI server does not expose notification status yet. Refresh the server, then try again."
        }
    }

    private func requestPermission() async {
        isLoading = true
        defer { isLoading = false }
        _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
        await PushRegistrar.shared.start()
        await refresh()
    }

    private func repairRegistration() async {
        isLoading = true
        defer { isLoading = false }
        await PushRegistrar.shared.start()
        await refresh()
    }

    private func syncPreferences() {
        Task {
            await PushRegistrar.shared.sync()
            await refresh()
        }
    }

    private func openSystemSettings() {
        guard let url = URL(string: UIApplication.openSettingsURLString) else { return }
        UIApplication.shared.open(url)
    }
}
