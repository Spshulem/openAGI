import ActivityKit
import SwiftUI
import SupervisorChannelsKit

struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.appCanvas) private var canvas
    let onRevoked: () -> Void

    @State private var path: [WorkspaceDestination] = []
    @State private var isWorking = false
    @State private var showingRevokeConfirmation = false
    @State private var switchError: String?
    @State private var showingFallback = false
    @State private var showingDiscovery = false
    @State private var selectedDiscoveryServer: URL?
    // Chat and Supervisor chat: what Send does while a reply runs.
    @AppStorage(BusySendBehavior.defaultsKey) private var busySendBehavior = BusySendBehavior.default.rawValue

    var body: some View {
        NavigationStack(path: $path) {
            Form {
                Section("App") {
                    NavigationLink {
                        AppearanceView()
                    } label: {
                        Label("Appearance", systemImage: "paintpalette")
                    }
                }
                if !model.isOnPhone { LiveActivitySection() }
                Section {
                    LabeledContent("Runs on", value: model.isOnPhone ? "This iPhone" : "Server")
                    if !model.isOnPhone {
                        LabeledContent("Server") {
                            Text(model.credentials.server.absoluteString)
                                .foregroundStyle(.secondary)
                                .textSelection(.enabled)
                                .multilineTextAlignment(.trailing)
                        }
                        if case .offline = model.lastOutcome,
                           ServerConnectionGuidance.requiresTailscale(model.credentials.server) {
                            Label("Server unreachable. " + ServerConnectionGuidance.tailscaleRequirement, systemImage: "exclamationmark.triangle")
                                .foregroundStyle(.secondary)
                        }
                    }
                    LabeledContent("Data", value: model.dataStatus)
                        .accessibilityIdentifier("settings-data-status")
                    if let issue = model.mainConnectionIssue {
                        Text(issue.message).foregroundStyle(.secondary)
                    }
                    if let issue = OfflineCopy.shared.syncIssue {
                        Text(issue).font(.footnote).foregroundStyle(.secondary)
                    }
                    if let fetchedAt = model.snapshot?.fetchedAt {
                        LabeledContent("Last synced") {
                            Text(fetchedAt, style: .relative)
                        }
                    }
                    Button {
                        Task { await refresh() }
                    } label: {
                        HStack {
                            Label("Refresh", systemImage: "arrow.clockwise")
                            Spacer()
                            if isWorking { ProgressView() }
                        }
                    }
                    .disabled(isWorking)
                    if !model.isOnPhone {
                        Button("Find servers / check network", systemImage: "network") { showingDiscovery = true }
                            .accessibilityIdentifier("settings-find-servers")
                    }
                } header: {
                    Text("Connection")
                } footer: {
                    if !model.isOnPhone {
                        Text("Tasks, Inbox, chat history and agent settings come from main through this server. Supervisor shows the coding fleet on the connected machine.")
                    }
                }

                WorkspaceSection()

                Section {
                    Button("Run setup again", systemImage: "arrow.counterclockwise") {
                        dismiss()
                        AppSession.shared.restartOnboarding(from: model)
                    }
                    .accessibilityIdentifier("settings-restart-setup")
                } header: {
                    Text("Setup")
                } footer: {
                    Text("Replay the welcome and setup screens. Your pairing, saved models and conversations are kept. Use Return to app to leave setup.")
                }

                // Below the existing rows so nothing above it moves.
                Section {
                    Picker("While a reply is running", selection: $busySendBehavior) {
                        ForEach(BusySendBehavior.allCases) { behavior in
                            Text(behavior.title).tag(behavior.rawValue)
                        }
                    }
                    .accessibilityIdentifier("settings-busy-send")
                } header: {
                    Text("Chat")
                } footer: {
                    Text((BusySendBehavior(rawValue: busySendBehavior) ?? .default).detail
                         + " You can choose the other way for one message from the composer.")
                }
                Section {
                    Button("Chat without server", systemImage: "network.slash") { showingFallback = true }
                } header: {
                    Text("Fallback")
                } footer: {
                    Text("Use Apple Intelligence on this iPhone or connect directly to a hosted model with your own securely saved API key. Your server pairing stays saved.")
                }

                Section("Agent location") {
                    if model.isOnPhone {
                        if let backup = AppSession.shared.serverBackup {
                            Button("Switch back to \(backup.server.host ?? "the server")") {
                                Task { await switchBack() }
                            }
                        }
                        Button("Connect to a server", systemImage: "server.rack", action: connectToServer)
                    } else {
                        Button("Connect to a different server", systemImage: "server.rack", action: connectToServer)
                            .accessibilityIdentifier("settings-change-server")
                        if AppSession.shared.canRunOnPhone {
                            Button(AppSession.shared.hasPhoneAgent ? "Use the agent on this iPhone" : "Try the agent on this iPhone", systemImage: "iphone") {
                                dismiss()
                                model.detach()
                                AppSession.shared.tryPhone()
                            }
                        }
                    }
                }

                Section("About") {
                    LabeledContent("Version", value: Self.buildVersion)
                    Link("Privacy Policy", destination: URL(string: "https://github.com/Spshulem/openAGI/blob/main/mobile/PRIVACY.md")!)
                    Link("Support", destination: URL(string: "https://github.com/Spshulem/openAGI/issues")!)
                    if !model.isOnPhone {
                        LabeledContent("Phone ID") {
                            Text(model.credentials.nodeID)
                                .font(.caption.monospaced())
                                .foregroundStyle(.secondary)
                                .textSelection(.enabled)
                        }
                    }
                }

                if !model.isOnPhone {
                    Section {
                        Button("Revoke this phone", role: .destructive) {
                            showingRevokeConfirmation = true
                        }
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(canvas)
            .accessibilityIdentifier("settings-form")
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(for: WorkspaceDestination.self) { destination in
                switch destination {
                case .model: ModelSettingsView()
                case .budget: BudgetSettingsView()
                case .instructions: InstructionsView()
                case .integrations: IntegrationsView()
                case .skills: SkillsView()
                case .scheduled: ScheduledJobsView()
                case .loadBalancer: LoadBalancerView()
                }
            }
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done", systemImage: "checkmark") { dismiss() }
                        .accessibilityIdentifier("settings-done")
                }
            }
            .disabled(isWorking)
            .sheet(isPresented: $showingFallback) { FallbackChatView() }
            .sheet(isPresented: $showingDiscovery, onDismiss: connectSelectedServer) {
                ServerDiscoverySheet(server: model.credentials.server) { selectedDiscoveryServer = $0 }
            }
            .alert("Couldn't switch agents", isPresented: Binding(get: { switchError != nil }, set: { if !$0 { switchError = nil } })) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(switchError ?? "")
            }
            .confirmationDialog("Revoke this phone?", isPresented: $showingRevokeConfirmation, titleVisibility: .visible) {
                Button("Revoke", role: .destructive) { Task { await revoke() } }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("This clears the credential, the cached tasks, and anything queued on this phone, and tells the daemon.")
            }
        }
    }

    private static var buildVersion: String {
        let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "1.0"
        let build = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "1"
        return "\(version) (\(build))"
    }

    private func connectToServer() {
        dismiss()
        model.detach()
        AppSession.shared.chooseServer()
    }

    private func connectSelectedServer() {
        guard let server = selectedDiscoveryServer else { return }
        selectedDiscoveryServer = nil
        dismiss()
        AppSession.shared.restartOnboarding(from: model)
        AppSession.shared.chooseServer(prefillServer: server)
    }

    private func refresh() async {
        isWorking = true
        defer { isWorking = false }
        await model.refreshData()
    }

    private func switchBack() async {
        isWorking = true
        defer { isWorking = false }
        do {
            try await AppSession.shared.switchBackToServer(detaching: model)
        } catch {
            switchError = ServerConnectionGuidance.savedPairingFailure(error, server: AppSession.shared.serverBackup?.server ?? model.credentials.server)
        }
    }

    private func revoke() async {
        isWorking = true
        defer { isWorking = false }
        await model.revoke()
        onRevoked()
    }
}

/// "OpenAGI Live": the Supervisor Live Activity on the Lock Screen and in
/// the Dynamic Island. The hub starts it while agents are active and ends it
/// when they are idle; this switch says whether it may at all.
private struct LiveActivitySection: View {
    @AppStorage(PushRegistrar.liveActivityKey) private var enabled = true
    private let systemAllows = ActivityAuthorizationInfo().areActivitiesEnabled

    var body: some View {
        Section {
            Toggle(isOn: Binding(get: { enabled && systemAllows }, set: { on in
                enabled = on
                Task { await PushRegistrar.shared.setLiveActivity(on) }
            })) {
                Label("OpenAGI Live", systemImage: "dot.radiowaves.left.and.right")
            }
            .disabled(!systemAllows)
            .accessibilityIdentifier("settings-live-activity")
        } footer: {
            Text(systemAllows
                 ? "While agents are active: what needs you, what's running and what's in CI, on the Lock Screen and in the Dynamic Island."
                 : "Live Activities are off for OpenAGI. Turn them on in Settings › OpenAGI › Live Activities.")
        }
    }
}
