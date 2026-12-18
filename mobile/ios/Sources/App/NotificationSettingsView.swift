import SwiftUI
import UIKit
import UserNotifications

/// The phone's notification contract is explicit and inspectable. Progress
/// stays in the Live Activity; alerts are reserved for a real owner decision,
/// an approval, or a verified outcome.
struct NotificationSettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.appCanvas) private var canvas
    @AppStorage(PushRegistrar.alertsEnabledKey) private var alertsEnabled = true
    @AppStorage(PushRegistrar.approvalsEnabledKey) private var approvalsEnabled = true
    @AppStorage(PushRegistrar.outcomesEnabledKey) private var outcomesEnabled = true
    @AppStorage(PushRegistrar.activitiesEnabledKey) private var activitiesEnabled = true
    @AppStorage(PushRegistrar.previewsKey) private var previews = "private"

    @State private var authorization: UNAuthorizationStatus = .notDetermined
    @State private var registration: PushRegistrationStatus?
    @State private var isLoading = false
    @State private var error: String?

    var body: some View {
        Form {
            Section {
                statusRow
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
                Toggle("Approval quick actions", isOn: $approvalsEnabled)
                    .onChange(of: approvalsEnabled) { _, _ in syncPreferences() }
                Toggle("Verified outcome alerts", isOn: $outcomesEnabled)
                    .onChange(of: outcomesEnabled) { _, _ in syncPreferences() }
                Toggle("Live Activity", isOn: $activitiesEnabled)
                    .onChange(of: activitiesEnabled) { _, _ in syncPreferences() }
            } header: {
                Text("What can interrupt you")
            } footer: {
                Text("Working agents do not send alerts. Needs You and approvals are actionable; verified outcomes tell you when a tracked goal actually finished.")
            }

            Section {
                Picker("Lock Screen details", selection: $previews) {
                    Text("Private").tag("private")
                    Text("Show details").tag("full")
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
        .task { await refresh() }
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
        if authorization == .denied { return "iOS notifications are off" }
        if registration?.renew == true { return "OpenAGI needs to renew this phone" }
        if registration?.registered == true && registration?.alerts == true { return "OpenAGI notifications are connected" }
        if registration?.registered == true { return "Phone registered, alerts disabled" }
        return "OpenAGI notification status unknown"
    }

    private var statusDetail: String {
        if authorization == .denied { return "Allow notifications in iOS Settings, then return here and refresh registration." }
        guard let registration else { return "The server has not confirmed a push registration for this phone." }
        if registration.renew { return "The server rejected the current push channel. Refresh registration to create a replacement." }
        let parts = [
            registration.questions ? "Needs You" : nil,
            registration.approvals ? "approvals" : nil,
            registration.outcomes ? "verified outcomes" : nil,
            registration.activities && !registration.noLiveActivity ? "Live Activity" : "alerts only"
        ].compactMap { $0 }
        return parts.isEmpty ? "No interrupting channels are enabled." : "Connected: " + parts.joined(separator: " · ")
    }

    private var statusSymbol: String {
        if authorization == .denied || registration?.renew == true { return "exclamationmark.triangle.fill" }
        if registration?.registered == true && registration?.alerts == true { return "checkmark.circle.fill" }
        return "bell.badge"
    }

    private var statusColor: Color {
        if authorization == .denied || registration?.renew == true { return Theme.caution }
        if registration?.registered == true && registration?.alerts == true { return Theme.live }
        return Theme.muted
    }

    private func refresh() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        authorization = settings.authorizationStatus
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
