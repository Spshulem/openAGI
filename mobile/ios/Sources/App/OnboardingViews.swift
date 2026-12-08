import SwiftUI
import UserNotifications
#if os(iOS)
import UIKit
#endif

// First run: where should the agent run? This iPhone is the default and
// needs nothing else; a server can be added now or later from Settings.
struct StepByStepWelcomeView: View {
    @Environment(AppSession.self) private var session
    @Environment(\.themeSurfaceSchema) private var surfaceSchema
    @Environment(\.themeAccentPalette) private var accentPalette
    var showChat: (() -> Void)? = nil

    var body: some View {
        let _ = surfaceSchema
        let _ = accentPalette
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Your personal AI agent & Coding Supervisor.")
                            .font(.title3.weight(.semibold))
                            .foregroundStyle(Theme.ink)
                        Text("Start privately on this iPhone with zero server setup, or pair with your Mac / Linux hub. No OpenAGI account required.")
                            .font(.subheadline)
                            .foregroundStyle(Theme.muted)
                    }

                    if let error = session.setupError {
                        Text(error)
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(Theme.alert)
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(Theme.alert.opacity(0.10), in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
                    }

                    // Mode 1: Personal Chat Agent (Hermes-style)
                    VStack(alignment: .leading, spacing: 12) {
                        HStack(spacing: 8) {
                            Image(systemName: "apple.intelligence")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(accentPalette.color)
                            Text("Personal Chat Agent")
                                .font(.headline)
                                .foregroundStyle(Theme.ink)
                            Spacer()
                            Text("Zero server")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(accentPalette.color)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(accentPalette.color.opacity(0.14), in: Capsule())
                        }

                        Text(session.canRunOnPhone
                             ? "Run directly on iPhone (Apple Intelligence) or with Claude, OpenAI, or ChatGPT — personal assistant for chat, tasks, voice notes, and memory with zero server setup."
                             : "This build doesn't include the on-phone runtime.")
                            .font(.footnote)
                            .foregroundStyle(Theme.muted)
                            .fixedSize(horizontal: false, vertical: true)

                        Button {
                            session.choosePhone()
                        } label: {
                            Label("Start on this iPhone", systemImage: "apple.intelligence")
                                .font(.subheadline.weight(.semibold))
                                .frame(maxWidth: .infinity, minHeight: 36)
                        }
                        .buttonStyle(.borderedProminent)
                        .disabled(!session.canRunOnPhone)
                        .accessibilityIdentifier("setup-on-phone")
                    }
                    .padding(16)
                    .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                            .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                    )

                    // Mode 2: Mac / Server Coding Supervisor
                    VStack(alignment: .leading, spacing: 12) {
                        HStack(spacing: 8) {
                            Image(systemName: "macbook.and.iphone")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(Theme.ink)
                            Text("Mac / Server Coding Supervisor")
                                .font(.headline)
                                .foregroundStyle(Theme.ink)
                            Spacer()
                            Text("All agents")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(Theme.muted)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(Theme.surfaceFill, in: Capsule())
                        }

                        Text("Pair with your Mac or Linux hub to supervise all coding agents (Paseo, Claude Code, Codex, Conductor, Antigravity, OpenCode), approve PRs, and run Computer Use.")
                            .font(.footnote)
                            .foregroundStyle(Theme.muted)
                            .fixedSize(horizontal: false, vertical: true)

                        Button {
                            session.chooseServer()
                        } label: {
                            Label("Connect to your Mac or server", systemImage: "macbook.and.iphone")
                                .font(.subheadline.weight(.semibold))
                                .frame(maxWidth: .infinity, minHeight: 36)
                        }
                        .buttonStyle(.bordered)
                        .accessibilityIdentifier("setup-server")

                        ShareLink(
                            item: URL(string: "https://github.com/Spshulem/openAGI/releases/latest")!,
                            subject: Text("Download OpenAGI for Mac"),
                            message: Text("Install OpenAGI on your Mac to unlock the Coding Supervisor (Paseo, Claude Code, Codex, Conductor, Antigravity, OpenCode) and Open Computer Use:")
                        ) {
                            Label("Don't have the Mac app yet? Send download link", systemImage: "paperplane")
                                .font(.footnote.weight(.medium))
                                .foregroundStyle(Theme.muted)
                        }
                        .accessibilityIdentifier("setup-share-mac-link")
                    }
                    .padding(16)
                    .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                            .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                    )

                    // How Connecting Works
                    VStack(alignment: .leading, spacing: 10) {
                        Text("HOW CONNECTING WORKS")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(Theme.muted)

                        connectionMethodCard(
                            icon: "wifi",
                            title: "1. Same Wi-Fi",
                            badge: nil,
                            detail: "Auto-discovers your Mac or hub locally on your network — just tap Find servers and enter your one-time code."
                        )

                        connectionMethodCard(
                            icon: "network",
                            title: "2. Tailscale",
                            badge: "Recommended for anywhere",
                            detail: "Paste your Tailscale MagicDNS name or 100.x.y.z address + one-time code to supervise from anywhere."
                        )

                        connectionMethodCard(
                            icon: "globe",
                            title: "3. No Tailscale / Direct HTTPS",
                            badge: nil,
                            detail: "Connect via your own HTTPS URL + one-time pairing code."
                        )

                        Text("Get a one-time code from OpenAGI on Mac (Connect a phone…) or Nodes → Connect a phone on your hub dashboard.")
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                            .padding(.top, 2)
                    }

                    if session.mode != nil {
                        Text("Your existing pairing, models and conversations stay saved while you run setup again.")
                            .font(.footnote)
                            .foregroundStyle(Theme.muted)
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(Theme.surfaceFill, in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
                    }
                }
                .padding(Theme.gutter)
                .frame(maxWidth: 620)
                .frame(maxWidth: .infinity)
            }
            .background(Theme.canvas)
            .accessibilityIdentifier("setup-welcome")
            .navigationTitle("OpenAGI")
            .toolbar {
                if let showChat {
                    ToolbarItem(placement: .primaryAction) { Button("Chat setup", action: showChat) }
                }
                if session.mode != nil {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Return to app") { session.goBack() }
                            .accessibilityIdentifier("setup-cancel")
                    }
                }
            }
        }
    }

    private func connectionMethodCard(icon: String, title: String, badge: String?, detail: String) -> some View {
        HStack(alignment: .top, spacing: 11) {
            Image(systemName: icon)
                .font(.system(size: Theme.iconSize, weight: .semibold))
                .foregroundStyle(badge != nil ? accentPalette.color : Theme.muted)
                .frame(width: 24, height: 24)
                .background(Theme.surfaceFill, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Theme.ink)
                    if let badge {
                        Text(badge)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(accentPalette.color)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(accentPalette.color.opacity(0.12), in: Capsule())
                    }
                }
                Text(detail)
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
        )
    }
}

// Setting up the agent on this iPhone: model check, start, name it,
// notifications. Lands in Chat.
struct PhoneSetupView: View {
    @Environment(AppSession.self) private var session
    @Environment(\.scenePhase) private var scenePhase

    private enum Step: Equatable {
        case model
        case starting
        case startFailed(String)
        case name
        case brain
        case notifications
    }

    @State private var step: Step = .model
    @State private var modelStatus = OnDeviceModelStatus.current()
    @State private var credentials: Credentials?
    @State private var name = "OpenAGI"
    @State private var focus = ""
    @State private var isWorking = false
    @State private var errorText: String?
    @State private var showingModelSettings = false
    @State private var startedAutomatically = false
    @State private var usingLocalModel = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    switch step {
                    case .model: modelStep
                    case .starting: startingStep
                    case .startFailed(let message): failedStep(message)
                    case .name: nameStep
                    case .brain: brainStep
                    case .notifications: notificationsStep
                    }
                }
                .padding(24)
                .frame(maxWidth: 600)
                .frame(maxWidth: .infinity)
            }
            .textFieldStyle(.roundedBorder)
            .navigationTitle("Set up your agent")
            .navigationBarTitleDisplayMode(.inline)
            .onChange(of: scenePhase) { _, phase in
                if phase == .active { modelStatus = OnDeviceModelStatus.current() }
            }
            .task {
                guard !startedAutomatically else { return }
                startedAutomatically = true
                if modelStatus == .available { start() }
            }
            .toolbar {
                if step != .starting {
                    ToolbarItem(placement: .cancellationAction) {
                        Button(session.mode == nil ? "Back" : "Cancel setup") { session.goBack() }
                            .disabled(isWorking)
                    }
                }
            }
            .sheet(isPresented: $showingModelSettings, onDismiss: checkModelReadiness) {
                if let credentials {
                    NavigationStack {
                        ModelSettingsView()
                            .toolbar {
                                ToolbarItem(placement: .confirmationAction) {
                                    Button("Done") { showingModelSettings = false }
                                }
                            }
                    }
                    .environment(AppModel(credentials: credentials))
                }
            }
        }
    }

    // MARK: Steps

    @ViewBuilder private var modelStep: some View {
        header("Check this iPhone", "Use the AI model built into iOS for private, offline replies on supported iPhones, or connect a cloud model.")
        switch modelStatus {
        case .available:
            statusLine("Apple Intelligence is ready.", color: Theme.live)
            PrimaryButton(title: "Continue") { start() }
        case .downloading:
            statusLine("Apple Intelligence is still downloading. Keep the phone on Wi-Fi and charging; this can take a while.", color: Theme.caution)
            SecondaryTextButton(title: "Check again") { modelStatus = OnDeviceModelStatus.current() }
            Button("Use a cloud model instead") { start() }
        case .notEnabled:
            statusLine("Turn on Apple Intelligence in Settings, then come back.", color: Theme.caution)
            PrimaryButton(title: "Open Settings") { openSettings() }
            SecondaryTextButton(title: "Check again") { modelStatus = OnDeviceModelStatus.current() }
            Button("Use a cloud model instead") { start() }
        case .unsupported:
            statusLine("This iPhone can't run Apple's on-device model. OpenAGI can still run here with a Claude or OpenAI key, or your ChatGPT plan.", color: Theme.caution)
            PrimaryButton(title: "Continue with a key or ChatGPT") { start() }
            SecondaryTextButton(title: "Connect to a server instead") { session.chooseServer() }
        }
    }

    @ViewBuilder private var startingStep: some View {
        header("Setting up", "Starting OpenAGI on this iPhone.")
        ProgressView()
            .frame(maxWidth: .infinity)
    }

    @ViewBuilder private func failedStep(_ message: String) -> some View {
        header("OpenAGI couldn't start", message)
        PrimaryButton(title: "Connect to a server instead") { session.chooseServer() }
        SecondaryTextButton(title: "Copy details") { copy(message) }
    }

    @ViewBuilder private var nameStep: some View {
        header("Name your agent", "It'll answer to this name.")
        Section {
                TextField("Name", text: $name)
                    .font(Theme.Typography.body)
                    .textInputAutocapitalization(.words)
                TextField("What do you want help with?", text: $focus, axis: .vertical)
                    .font(Theme.Typography.body)
                    .lineLimit(3...6)
        }
        if let errorText {
            statusLine(errorText, color: Theme.alert)
        }
        PrimaryButton(title: "Continue", isLoading: isWorking) { saveName() }
            .disabled(isWorking || name.trimmingCharacters(in: .whitespaces).isEmpty)
    }

    // A cloud model is optional only when this iPhone has a local model.
    @ViewBuilder private var brainStep: some View {
        header(modelStatus == .available ? "Choose your model" : "Connect a model",
               modelStatus == .available
                ? "Apple Intelligence can chat, remember things and manage your tasks on this iPhone. A cloud model is optional and sends your requests to that provider."
                : "This iPhone needs a Claude or OpenAI key, or ChatGPT sign-in, to reply. Cloud models require an internet connection.")
        if let errorText { statusLine(errorText, color: Theme.alert) }
        if modelStatus == .available {
            Button {
                selectLocalModel()
            } label: {
                HStack {
                    Label("Use Apple Intelligence", systemImage: "apple.intelligence")
                    if isWorking { Spacer(); ProgressView() }
                }
            }
            .disabled(isWorking)
            .accessibilityIdentifier("setup-use-local")
            Text("Inference, tasks and memory stay on this device. Online integrations contact the services you choose to connect.")
                .font(.footnote).foregroundStyle(.secondary)
        }
        Button("Choose a cloud model") {
            errorText = nil
            showingModelSettings = true
        }
        .disabled(isWorking)
    }

    @ViewBuilder private var notificationsStep: some View {
        header("Stay in the loop", "Allow local notifications for a morning plan and evening recap. iOS controls when background refresh can run; open the app to keep them current.")
        PrimaryButton(title: "Turn on notifications", isLoading: isWorking) { requestNotifications() }
            .disabled(isWorking)
        SecondaryTextButton(title: "Not now") { finish() }
            .disabled(isWorking)
    }

    // MARK: Actions

    private func checkModelReadiness() {
        guard let credentials else { return }
        isWorking = true
        Task {
            defer { isWorking = false }
            do {
                let client = DaemonClient(server: credentials.server, nodeID: credentials.nodeID, token: credentials.token)
                let settings = try await client.modelSettings()
                guard settings.hasUsableCloudModel else {
                    errorText = "Add a key or finish ChatGPT sign-in, then select that provider to continue."
                    return
                }
                let result = try await client.testModel()
                guard result.ok else {
                    errorText = result.message ?? "The selected model couldn't answer. Check its settings and try again."
                    return
                }
                step = .notifications
            } catch {
                errorText = "Couldn't check the model. Open model settings and try again."
            }
        }
    }

    private func selectLocalModel() {
        guard let credentials else { return }
        errorText = nil
        isWorking = true
        Task {
            defer { isWorking = false }
            do {
                modelStatus = OnDeviceModelStatus.current()
                let client = DaemonClient(server: credentials.server, nodeID: credentials.nodeID, token: credentials.token)
                try await PhoneModelSetup.useLocal(client: client, availability: modelStatus)
                step = .notifications
            } catch {
                errorText = error.localizedDescription
            }
        }
    }

    private func start() {
        step = .starting
        Task {
            do {
                credentials = try await PhoneAgent.bringUp()
                if let credentials, modelStatus == .available {
                    let client = DaemonClient(server: credentials.server, nodeID: credentials.nodeID, token: credentials.token)
                    do {
                        try await PhoneModelSetup.useLocal(client: client, availability: modelStatus)
                        usingLocalModel = true
                    } catch {
                        errorText = error.localizedDescription
                    }
                }
                step = .name
            } catch {
                step = .startFailed(error.localizedDescription)
            }
        }
    }

    private func saveName() {
        errorText = nil
        isWorking = true
        Task {
            defer { isWorking = false }
            do {
                try await EmbeddedDaemon.shared.ownerRequest(path: "/persona", body: [
                    "name": name.trimmingCharacters(in: .whitespacesAndNewlines),
                    "focus": focus.trimmingCharacters(in: .whitespacesAndNewlines)
                ])
                step = usingLocalModel ? .notifications : .brain
            } catch {
                errorText = "Couldn't save that. Try again."
            }
        }
    }

    private func requestNotifications() {
        guard !isWorking else { return }
        isWorking = true
        Task {
            defer { isWorking = false }
            _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
            if let credentials { await PhoneAgent.refreshDigests(credentials) }
            finish()
        }
    }

    private func finish() {
        guard session.phase == .phoneSetup, let credentials else { return }
        session.finishPhoneSetup(credentials)
    }

    private func openSettings() {
        #if os(iOS)
        if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
        #endif
    }

    private func copy(_ text: String) {
        #if os(iOS)
        UIPasteboard.general.string = text
        #endif
    }

    // MARK: Pieces

    private func header(_ title: String, _ detail: String) -> some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.x1) {
            Text(title)
                .font(Theme.Typography.screenTitle)
                .foregroundStyle(Theme.ink)
            Text(detail)
                .font(Theme.Typography.secondary)
                .foregroundStyle(Theme.muted)
        }
    }

    private func statusLine(_ text: String, color: Color) -> some View {
        Text(text)
            .font(Theme.Typography.body)
            .foregroundStyle(color)
    }
}

// Shown while the agent on this iPhone starts at launch, and if it can't.
struct PhoneStartingView: View {
    @Environment(AppSession.self) private var session
    let failure: String?

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.x6) {
            Spacer()
            if let failure {
                Text("OpenAGI couldn't start")
                    .font(Theme.Typography.screenTitle)
                    .foregroundStyle(Theme.ink)
                Text(failure)
                    .font(Theme.Typography.secondary)
                    .foregroundStyle(Theme.muted)
                    .textSelection(.enabled)
                PrimaryButton(title: "Connect to a server instead") { session.chooseServer() }
            } else {
                ProgressView("Starting OpenAGI")
                    .frame(maxWidth: .infinity)
            }
            Spacer()
        }
        .padding(Theme.gutter)
        .background(Theme.canvas)
    }
}
