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
    @AppStorage("appearance.theme") private var appearanceTheme = AppAppearance.system
    @AppStorage(Theme.surfaceSchemaKey) private var surfaceSchemaRaw = Theme.defaultSurfaceSchema.rawValue
    @AppStorage(WordOfModelPreference.defaultsKey) private var wordOfModelEnabled = WordOfModelPreference.defaultValue
    var showChat: (() -> Void)? = nil

    private enum QuickLookOption: String, CaseIterable, Identifiable {
        case system, dark, pureBlack

        var id: String { rawValue }

        var title: String {
            switch self {
            case .system: return "System"
            case .dark: return "Dark"
            case .pureBlack: return "Pure Black OLED"
            }
        }

        var shortTitle: String {
            switch self {
            case .system: return "System"
            case .dark: return "Dark"
            case .pureBlack: return "Pure Black"
            }
        }

        var symbol: String {
            switch self {
            case .system: return "circle.lefthalf.filled"
            case .dark: return "moon.fill"
            case .pureBlack: return "sparkles"
            }
        }

        var accessibilityID: String {
            switch self {
            case .system: return "onboarding-look-system"
            case .dark: return "onboarding-look-dark"
            case .pureBlack: return "onboarding-look-oled"
            }
        }
    }

    private var selectedLook: QuickLookOption {
        switch appearanceTheme {
        case .pureBlack:
            return .pureBlack
        case .dark:
            return surfaceSchemaRaw == ThemeSurfaceSchema.pureOLED.rawValue ? .pureBlack : .dark
        case .system, .light:
            return .system
        }
    }

    private func applyQuickLook(_ option: QuickLookOption) {
        switch option {
        case .system:
            appearanceTheme = .system
            if surfaceSchemaRaw == ThemeSurfaceSchema.pureWhite.rawValue {
                surfaceSchemaRaw = ThemeSurfaceSchema.pureOLED.rawValue
            }
        case .dark:
            appearanceTheme = .dark
            if surfaceSchemaRaw == ThemeSurfaceSchema.pureWhite.rawValue
                || surfaceSchemaRaw == ThemeSurfaceSchema.pureOLED.rawValue {
                surfaceSchemaRaw = ThemeSurfaceSchema.obsidian.rawValue
            }
        case .pureBlack:
            appearanceTheme = .pureBlack
            surfaceSchemaRaw = ThemeSurfaceSchema.pureOLED.rawValue
        }
    }

    var body: some View {
        let _ = surfaceSchema
        let _ = accentPalette
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 8) {
                            Text("OpenAGI 1.2")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(accentPalette.color)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(accentPalette.color.opacity(0.14), in: Capsule())
                            Text("No account required")
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(Theme.muted)
                        }
                        Text("Your personal AI agent & Coding Supervisor.")
                            .font(.title3.weight(.semibold))
                            .foregroundStyle(Theme.ink)
                        Text("Run privately on this iPhone with Apple Intelligence or pair with your Mac / Linux hub for full fleet supervision across iPhone, iPad, Watch, and iPhone Duo.")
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

                    // Mode 1: Personal Chat Agent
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
                             ? "Run directly on iPhone with Apple Intelligence — or connect Claude, OpenAI, ChatGPT, or local Ollama / LM Studio models — for chat, tasks, voice notes, and memory."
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
                            Text("Full 1.2 Fleet")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(Theme.muted)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(Theme.surfaceFill, in: Capsule())
                        }

                        Text("Watch live coding sessions through your hub. Open Sessions to check progress and Needs You to review decisions. You can also review decisions on Apple Watch.")
                            .font(.footnote)
                            .foregroundStyle(Theme.muted)
                            .fixedSize(horizontal: false, vertical: true)

                        Text("Want older conversations in OpenAGI? After connecting, choose Import / Migrate from the Supervisor menu. You can watch live sessions without importing history.")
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

                    // Quick Look & Feel + Word of Model Preferences
                    VStack(alignment: .leading, spacing: 10) {
                        Text("LOOK & MODEL INTELLIGENCE")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(Theme.muted)

                        HStack(spacing: 8) {
                            ForEach(QuickLookOption.allCases) { option in
                                let isSelected = selectedLook == option
                                Button {
                                    applyQuickLook(option)
                                } label: {
                                    VStack(spacing: 5) {
                                        Image(systemName: option.symbol)
                                            .font(.system(size: 13, weight: .semibold))
                                            .foregroundStyle(isSelected ? accentPalette.color : Theme.muted)
                                        Text(option.shortTitle)
                                            .font(.caption.weight(isSelected ? .semibold : .medium))
                                            .foregroundStyle(isSelected ? Theme.ink : Theme.muted)
                                            .lineLimit(1)
                                    }
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 10)
                                    .padding(.horizontal, 6)
                                    .background(isSelected ? Theme.surfaceActive : Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                                            .strokeBorder(isSelected ? accentPalette.color : Theme.edge, lineWidth: isSelected ? 1.2 : Theme.hairlineWidth)
                                    )
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel(option.title)
                                .accessibilityIdentifier(option.accessibilityID)
                            }
                        }

                        HStack(alignment: .center, spacing: 10) {
                            Image(systemName: "chart.bar.doc.horizontal")
                                .font(.system(size: Theme.iconSize, weight: .semibold))
                                .foregroundStyle(wordOfModelEnabled ? accentPalette.color : Theme.muted)
                                .frame(width: 26, height: 26)
                                .background(wordOfModelEnabled ? accentPalette.color.opacity(0.14) : Theme.surfaceFill, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 6) {
                                    Text("Word of Model")
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(Theme.ink)
                                    Text("Read-only · Default")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(accentPalette.color)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(accentPalette.color.opacity(0.12), in: Capsule())
                                }
                                Text("Task-aware model intelligence from word-of-model.com (no account needed).")
                                    .font(.caption)
                                    .foregroundStyle(Theme.muted)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            Spacer(minLength: 4)
                            Toggle("Word of Model", isOn: $wordOfModelEnabled)
                                .labelsHidden()
                                .accessibilityIdentifier("onboarding-word-of-model-toggle")
                        }
                        .padding(12)
                        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                                .strokeBorder(wordOfModelEnabled ? accentPalette.color.opacity(0.35) : Theme.edge, lineWidth: Theme.hairlineWidth)
                        )
                    }

                    // OpenAGI 1.2 Highlights
                    VStack(alignment: .leading, spacing: 8) {
                        Text("BUILT FOR OPENAGI 1.2")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(Theme.muted)

                        LazyVGrid(columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)], spacing: 8) {
                            capabilityTile(icon: "binoculars", title: "Supervisor & Effort", detail: "Needs You deck, Effort picker & Catch-Up")
                            capabilityTile(icon: "folder.badge.gearshape", title: "Projects & Charters", detail: "Status board, PRs, CI & strategic goals")
                            capabilityTile(icon: "checklist", title: "Requests Ledger", detail: "Track every handoff & confirm done")
                            capabilityTile(icon: "magnifyingglass", title: "Unified Cmd-K", detail: "Claude Code, Codex, Paseo, Antigravity")
                            capabilityTile(icon: "gauge.with.dots.needle.67percent", title: "Local + Load Balancer", detail: "Apple Intelligence, Ollama & quota pools")
                            capabilityTile(icon: "waveform", title: "Voice, Watch & Duo", detail: "Live Activities & split-pane workspace")
                        }
                    }

                    ZeroToOneStarterSummaryCard()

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

    private func capabilityTile(icon: String, title: String, detail: String) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Image(systemName: icon)
                .font(.system(size: Theme.iconSize, weight: .semibold))
                .foregroundStyle(accentPalette.color)
            Text(title)
                .font(.caption.weight(.semibold))
                .foregroundStyle(Theme.ink)
                .lineLimit(1)
            Text(detail)
                .font(.caption2)
                .foregroundStyle(Theme.muted)
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(10)
        .frame(maxWidth: .infinity, minHeight: 74, alignment: .topLeading)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
        )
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
    @Environment(\.themeAccentPalette) private var accentPalette
    @AppStorage(WordOfModelPreference.defaultsKey) private var wordOfModelEnabled = WordOfModelPreference.defaultValue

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

    // Always surface the brain/model step so users can see when Apple
    // Intelligence is active and still inspect or switch to an API key / local model.
    @ViewBuilder private var brainStep: some View {
        header(modelStatus == .available ? "Model & intelligence" : "Connect a model",
               modelStatus == .available
                ? "Apple Intelligence is active on this iPhone for private offline replies. You can continue as-is or add a cloud API key or local model anytime."
                : "This iPhone needs a Claude or OpenAI key, ChatGPT sign-in, or a local model to reply. Cloud models require an internet connection.")
        if let errorText { statusLine(errorText, color: Theme.alert) }
        if modelStatus == .available {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    Image(systemName: "apple.intelligence")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Theme.live)
                    Text("Apple Intelligence active")
                        .font(.headline)
                        .foregroundStyle(Theme.ink)
                    Spacer()
                    Text("On-device")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Theme.live)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Theme.live.opacity(0.14), in: Capsule())
                }
                Text("Inference, tasks and memory stay on this iPhone with zero server setup. Online integrations contact only the services you choose to connect.")
                    .font(.footnote)
                    .foregroundStyle(Theme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                    .strokeBorder(Theme.live.opacity(0.35), lineWidth: 1)
            )
            .accessibilityIdentifier("setup-apple-intelligence-active")
        }

        HStack(alignment: .center, spacing: 10) {
            Image(systemName: "chart.bar.doc.horizontal")
                .font(.system(size: Theme.iconSize, weight: .semibold))
                .foregroundStyle(wordOfModelEnabled ? accentPalette.color : Theme.muted)
            VStack(alignment: .leading, spacing: 2) {
                Text("Word of Model")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Theme.ink)
                Text("Task-aware model benchmarks from word-of-model.com (read-only).")
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 4)
            Toggle("Word of Model", isOn: $wordOfModelEnabled)
                .labelsHidden()
        }
        .padding(12)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
        )

        if modelStatus == .available {
            PrimaryButton(title: "Continue with Apple Intelligence", isLoading: isWorking) {
                if usingLocalModel {
                    step = .notifications
                } else {
                    selectLocalModel()
                }
            }
            .disabled(isWorking)
            .accessibilityIdentifier("setup-use-local")

            Button {
                errorText = nil
                showingModelSettings = true
            } label: {
                Label("Configure API key / Local model", systemImage: "slider.horizontal.3")
                    .font(.subheadline.weight(.semibold))
                    .frame(maxWidth: .infinity, minHeight: 36)
            }
            .buttonStyle(.bordered)
            .disabled(isWorking)
            .accessibilityIdentifier("setup-configure-model")
        } else {
            PrimaryButton(title: "Configure API key / Local model", isLoading: isWorking) {
                errorText = nil
                showingModelSettings = true
            }
            .disabled(isWorking)
            .accessibilityIdentifier("setup-configure-model")
        }
    }

    @ViewBuilder private var notificationsStep: some View {
        header("Stay in the loop", "Allow local notifications for a morning plan and evening recap. iOS controls when background refresh can run; open the app to keep them current.")
        ZeroToOneStarterSummaryCard()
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
                if settings.active.provider == "on-device", modelStatus == .available {
                    usingLocalModel = true
                    errorText = nil
                    return
                }
                guard settings.hasUsableCloudModel else {
                    errorText = "Add a key or finish ChatGPT sign-in, then select that provider to continue."
                    return
                }
                let result = try await client.testModel()
                guard result.ok else {
                    errorText = result.message ?? "The selected model couldn't answer. Check its settings and try again."
                    return
                }
                usingLocalModel = false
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
                step = .brain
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

// Lightweight zero-to-one starter summary shown during iOS onboarding so users
// know the Day-1 playbooks OpenAGI can run right after setup completes.
private struct ZeroToOneStarterSummaryItem: Identifiable, Sendable {
    let id: String
    let icon: String
    let title: String
    let detail: String

    static let all: [ZeroToOneStarterSummaryItem] = [
        ZeroToOneStarterSummaryItem(
            id: "audit-projects",
            icon: "folder.badge.gearshape",
            title: "Audit & map all your projects",
            detail: "Scan local repos & harnesses, auto-pin active projects, and seed starter goals."
        ),
        ZeroToOneStarterSummaryItem(
            id: "learn-style",
            icon: "person.crop.circle.badge.questionmark",
            title: "Learn how you work",
            detail: "3 quick questions to save priorities, check-in cadence, and Hard Red Lines."
        ),
        ZeroToOneStarterSummaryItem(
            id: "workspace-briefs",
            icon: "calendar.badge.clock",
            title: "Set up workspace & daily briefs",
            detail: "Configure pinned projects, 3×/day Chief-of-Staff briefs, and quiet hours."
        ),
        ZeroToOneStarterSummaryItem(
            id: "import-chats",
            icon: "macbook.and.iphone",
            title: "Watch coding sessions with a hub",
            detail: "Connect a Mac or server for live sessions. Import older chats separately from the Supervisor menu."
        )
    ]
}

private struct ZeroToOneStarterSummaryCard: View {
    @Environment(\.themeAccentPalette) private var accentPalette

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("WHAT OPENAGI CAN SET UP FOR YOU FIRST")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(Theme.muted)

            VStack(alignment: .leading, spacing: 10) {
                ForEach(ZeroToOneStarterSummaryItem.all) { item in
                    HStack(alignment: .top, spacing: 10) {
                        Image(systemName: item.icon)
                            .font(.system(size: Theme.iconSize, weight: .semibold))
                            .foregroundStyle(accentPalette.color)
                            .frame(width: 24, height: 24)
                            .background(accentPalette.color.opacity(0.12), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                        VStack(alignment: .leading, spacing: 2) {
                            Text(item.title)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(Theme.ink)
                            Text(item.detail)
                                .font(.caption)
                                .foregroundStyle(Theme.muted)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                    .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
            )
        }
        .accessibilityIdentifier("onboarding-zero-to-one-summary")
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
