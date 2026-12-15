import SwiftUI

// Settings' Workspace section: the agent's model, instructions, skills and
// scheduled jobs, on whichever daemon this app is using (the one on this
// iPhone or a paired Mac). Spec: docs/superpowers/specs/
// 2026-10-16-openagi-phone-workspace-design.md.

enum WorkspaceDestination: String, CaseIterable, Hashable, Identifiable {
    case model, budget, instructions, integrations, skills, scheduled, loadBalancer

    var id: String { rawValue }
    var title: String {
        switch self {
        case .model: "Model"
        case .budget: "Budget"
        case .instructions: "Instructions"
        case .integrations: "Integrations"
        case .skills: "Skills"
        case .scheduled: "Scheduled"
        case .loadBalancer: "Load Balancer & Quotas"
        }
    }
    var symbol: String {
        switch self {
        case .model: "brain"
        case .budget: "dollarsign.circle"
        case .instructions: "text.page"
        case .integrations: "link"
        case .skills: "wrench.and.screwdriver"
        case .scheduled: "calendar.badge.clock"
        case .loadBalancer: "gauge.with.dots.needle.67percent"
        }
    }
}

struct WorkspaceSection: View {
    @Environment(AppModel.self) private var model
    @State private var budgetSummary: BudgetStatus?

    var body: some View {
        Section("Agent") {
            ForEach(WorkspaceDestination.allCases) { destination in
                NavigationLink(value: destination) {
                    if destination == .budget, let budgetSummary {
                        HStack {
                            Label(destination.title, systemImage: destination.symbol)
                            Spacer(minLength: 8)
                            Text(budgetBadgeText(budgetSummary))
                                .font(Theme.Typography.caption.weight(budgetSummary.isExceeded ? .semibold : .regular))
                                .foregroundStyle(budgetSummary.isExceeded ? Theme.alert : Theme.muted)
                        }
                    } else {
                        Label(destination.title, systemImage: destination.symbol)
                    }
                }
                .accessibilityIdentifier("settings-\(destination.rawValue)")
            }
        }
        .task {
            budgetSummary = try? await model.client.budget()
        }
    }

    private func budgetBadgeText(_ b: BudgetStatus) -> String {
        let prefix = b.isExceeded ? "Limit hit · " : ""
        return String(format: "%@$%.2f / $%.0f", prefix, b.spentUsd, b.effectiveLimit)
    }
}

// MARK: - Word of Model Preference

enum WordOfModelPreference {
    static let defaultsKey = "models.wordOfModelEnabled"
    static let defaultValue = true

    static var isEnabled: Bool {
        get {
            guard UserDefaults.standard.object(forKey: defaultsKey) != nil else {
                return defaultValue
            }
            return UserDefaults.standard.bool(forKey: defaultsKey)
        }
        set {
            UserDefaults.standard.set(newValue, forKey: defaultsKey)
        }
    }
}

// MARK: - Model

struct ModelSettingsView: View {
    @Environment(AppModel.self) private var model
    @AppStorage(WordOfModelPreference.defaultsKey) private var wordOfModelEnabled = WordOfModelPreference.defaultValue
    @State private var settings: ModelSettings?
    @State private var isLoading = false
    @State private var confirmFallback = false
    @State private var pendingFallback: ModelSettingsUpdate?
    @State private var showingDirectChat = false
    @State private var anthropicKey = ""
    @State private var openaiKey = ""
    @State private var anthropicModel = ""
    @State private var openaiModel = ""
    @State private var isWorking = false
    @State private var status: (text: String, isError: Bool)?
    @State private var loadBalancerStatus: LoadBalancerStatus?

    private var choices: [(id: String, label: String)] {
        var list = [("auto", "Automatic"), ("anthropic", "Claude API"), ("openai", "OpenAI API"), ("chatgpt", "ChatGPT plan")]
        if !model.isOnPhone {
            if settings?.providers.claudeCli?.available == true {
                list.append(("claude-cli", "Claude Account (Pass-Through)"))
            }
            if settings?.providers.codexCli?.available == true {
                list.append(("codex-cli", "Codex subscription"))
            }
        }
        if model.isOnPhone { list.append(("on-device", "Apple Intelligence")) }
        return list
    }

    var body: some View {
        Form {
            if let settings {
                Section {
                    Picker("Use", selection: Binding(
                        get: { settings.preference },
                        set: { choice in Task { await save(ModelSettingsUpdate(preference: choice)) } }
                    )) {
                        ForEach(choices, id: \.id) { Text($0.label).tag($0.id) }
                    }
                    .pickerStyle(.navigationLink)
                    .accessibilityIdentifier("model-provider")
                    LabeledContent("Now answering", value: activeLabel(settings))
                        .accessibilityIdentifier("model-active")
                    if settings.active.usesCodexPlan, let fallbacks = settings.active.fallbacks {
                        LabeledContent("Fallback", value: fallbacks.isEmpty ? "Off" : fallbacks.joined(separator: ", "))
                        if settings.preference == settings.active.provider {
                            Menu("Change API fallback") {
                                Button("Off") { Task { await save(ModelSettingsUpdate(preference: settings.preference, apiFallback: "none")) } }
                                ForEach(["openai", "anthropic"], id: \.self) { provider in
                                    Button(provider == "openai" ? "OpenAI API" : "Claude API") {
                                        pendingFallback = ModelSettingsUpdate(preference: settings.preference, apiFallback: provider)
                                        confirmFallback = true
                                    }
                                    .disabled(!(provider == "openai" ? settings.providers.openai.configured : settings.providers.anthropic.configured))
                                }
                            }
                            .alert("Allow paid API fallback?", isPresented: $confirmFallback, presenting: pendingFallback) { update in
                                Button("Allow paid fallback") { Task { await save(update) } }
                                Button("Cancel", role: .cancel) {}
                            } message: { update in
                                Text("If your plan can’t answer, the hub may send the request to the \(update.apiFallback == "openai" ? "OpenAI" : "Claude") API and charge your API account. You can turn this off here.")
                            }
                        }
                    }
                    if let issue = loadBalancerStatus?.catalogIssue {
                        Text(issue == "authorization" ? "Check the fleet computer’s proxy sign-in to load models." : "Load balancer model list unavailable. Pull down to retry.")
                            .foregroundStyle(Theme.alert)
                    } else if !model.isOnPhone,
                       settings.providers.codexCli?.available != true,
                       LiveModelCatalog.models(in: loadBalancerStatus, for: "codex").isEmpty {
                        Text("To use your Codex subscription, install Codex on the OpenAGI hub and run ‘codex login’ with ChatGPT there.")
                            .font(Theme.Typography.caption)
                    }
                    NavigationLink {
                        BudgetSettingsView()
                    } label: {
                        Label("Daily budget", systemImage: "dollarsign.circle")
                    }
                    .accessibilityIdentifier("model-open-budget")
                    if !model.isOnPhone {
                        NavigationLink {
                            LoadBalancerView()
                        } label: {
                            Label("Load Balancer & Quotas", systemImage: "gauge.with.dots.needle.67percent")
                        }
                        .accessibilityIdentifier("model-open-load-balancer")
                    }
                } footer: {
                    Text(model.isOnPhone
                         ? "Apple Intelligence keeps model requests on this iPhone. Automatic can use saved cloud keys or ChatGPT sign-in. Cloud models send requests to that provider and can fall back to this iPhone when offline."
                         : "Automatic uses Claude, OpenAI, signed-in host accounts, or local Ollama / LM Studio models configured on your hub.")
                }

                liveModelSettingsSection(pool: "claude", title: "Live Claude load-balancer models", settings: settings)
                liveModelSettingsSection(pool: "codex", title: "Live Codex load-balancer models", settings: settings)

                if let pool = LiveModelCatalog.pool(in: loadBalancerStatus, for: "antigravity"), !pool.models.isEmpty {
                    Section {
                        ForEach(pool.models, id: \.self) { modelID in
                            HStack {
                                Text(LiveModelCatalog.label(for: modelID))
                                Spacer()
                                Text(pool.normalizedStatus == "exhausted" ? "Unavailable" : "Fleet")
                                    .font(.caption)
                                    .foregroundStyle(pool.normalizedStatus == "exhausted" ? Theme.alert : Theme.muted)
                            }
                        }
                    } header: {
                        Text("Antigravity · fleet only")
                    } footer: {
                        Text("Antigravity is visible in the fleet catalog but has no direct model settings transport on this hub.")
                    }
                }

                Section {
                    Toggle(isOn: Binding(
                        get: { wordOfModelEnabled },
                        set: { enabled in
                            wordOfModelEnabled = enabled
                            if !model.isOnPhone {
                                Task { _ = try? await model.client.updateModelSettings(ModelSettingsUpdate(wordOfModel: enabled)) }
                            }
                        }
                    )) {
                        VStack(alignment: .leading, spacing: 3) {
                            HStack(spacing: 6) {
                                Text("Word of Model")
                                    .font(.subheadline.weight(.semibold))
                                Text("Read-only · Default")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(Theme.live)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(Theme.live.opacity(0.14), in: Capsule())
                            }
                            Text("Uses read-only benchmarks & peer reviews from word-of-model.com for task-aware model selection (no account needed).")
                                .font(.caption)
                                .foregroundStyle(Theme.muted)
                        }
                    }
                    .accessibilityIdentifier("model-word-of-model-toggle")
                } header: {
                    Text("Model Intelligence")
                }

                keySection(title: "Claude", configured: settings.providers.anthropic.configured,
                           key: $anthropicKey, modelName: $anthropicModel,
                           modelPlaceholder: settings.providers.anthropic.model ?? "claude-sonnet-5-5",
                           keyField: "anthropicKey", modelField: "anthropicModel",
                           help: "Create a key at console.anthropic.com.")

                keySection(title: "OpenAI", configured: settings.providers.openai.configured,
                           key: $openaiKey, modelName: $openaiModel,
                           modelPlaceholder: settings.providers.openai.model ?? "gpt-6.2-sol",
                           keyField: "openaiKey", modelField: "openaiModel",
                           help: "Create a key at platform.openai.com.")

                // ChatGPT's sign-in returns to the machine running the
                // browser, so a Mac signs in on its own setup page.
                if let chatgpt = settings.providers.chatgpt {
                    if model.isOnPhone {
                        ChatGPTSignInSection(signedIn: chatgpt.signedIn, email: chatgpt.email) { await reload() }
                    } else {
                        Section {
                            LabeledContent("ChatGPT", value: chatgpt.signedIn ? (chatgpt.email ?? "Signed in") : "Not signed in")
                            if chatgpt.signedIn {
                                Button("Use ChatGPT") { Task { await save(ModelSettingsUpdate(preference: "chatgpt")) } }
                            }
                        } footer: {
                            Text("To sign in with ChatGPT, open OpenAGI's setup page on your Mac.")
                        }
                    }
                }

                if !model.isOnPhone,
                   (settings.providers.claudeCli?.available == true || settings.providers.codexCli?.available == true) {
                    Section {
                        if let claudeCli = settings.providers.claudeCli, claudeCli.available {
                            LabeledContent("Claude Account", value: claudeCli.model ?? "claude-sonnet-5-5")
                            Button("Use Claude Account (Pass-Through)") {
                                Task { await save(ModelSettingsUpdate(preference: "claude-cli")) }
                            }
                        }
                        if let codexCli = settings.providers.codexCli, codexCli.available {
                            LabeledContent("Codex Account", value: codexCli.model ?? "gpt-6.2-sol")
                            Button("Use Codex subscription") {
                                Task { await save(ModelSettingsUpdate(preference: "codex-cli")) }
                            }
                        }
                    } header: {
                        Text("Host Accounts (Pass-Through)")
                    } footer: {
                        Text("Runs turns through your paired Mac or server's signed-in Claude Code or Codex account without billing API credits.")
                    }
                }

                Section {
                    Button("Test the model") { Task { await test() } }
                        .disabled(isWorking)
                        .accessibilityIdentifier("model-test")
                    if let status {
                        Text(status.text)
                            .font(Theme.Typography.secondary)
                            .foregroundStyle(status.isError ? Theme.alert : Theme.live)
                    }
                }
            } else if let status, !isLoading {
                ContentUnavailableView {
                    Label("Model settings unavailable", systemImage: "cpu")
                } description: {
                    Text(status.text)
                } actions: {
                    Button("Retry") { Task { await reload() } }
                        .accessibilityIdentifier("model-retry")
                }
            } else {
                ProgressView("Loading models…")
            }
            Section {
                Button("Chat without server", systemImage: "iphone") { showingDirectChat = true }
                    .accessibilityIdentifier("model-direct-chat")
            } footer: {
                Text("Use Apple Intelligence or a provider key saved on this iPhone in a separate chat. Your paired agent and its model stay saved.")
            }
        }
        .accessibilityIdentifier("model-form")
        .navigationTitle("Model")
        .navigationBarTitleDisplayMode(.inline)
        .disabled(isWorking)
        .task { await reload() }
        .refreshable { await reload() }
        .sheet(isPresented: $showingDirectChat) { FallbackChatView() }
    }

    @ViewBuilder
    private func keySection(title: String, configured: Bool, key: Binding<String>, modelName: Binding<String>,
                            modelPlaceholder: String, keyField: String, modelField: String, help: String) -> some View {
        Section {
            SecureField(configured ? "Key saved. Paste a new one to replace it." : "API key", text: key)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            TextField(modelPlaceholder, text: modelName)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .font(Theme.Typography.dataMono)
            Button("Save") {
                var update = ModelSettingsUpdate()
                let trimmedKey = key.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines)
                let trimmedModel = modelName.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmedKey.isEmpty { keyField == "anthropicKey" ? (update.anthropicKey = trimmedKey) : (update.openaiKey = trimmedKey) }
                if !trimmedModel.isEmpty { modelField == "anthropicModel" ? (update.anthropicModel = trimmedModel) : (update.openaiModel = trimmedModel) }
                Task {
                    if await save(update) { key.wrappedValue = "" }
                }
            }
            .disabled(key.wrappedValue.isEmpty && modelName.wrappedValue.isEmpty)
            if configured {
                Button("Remove key", role: .destructive) { Task { await save(ModelSettingsUpdate(clear: [keyField])) } }
            }
        } header: {
            HStack {
                Text(title)
                if configured { Text("· key saved").foregroundStyle(Theme.live) }
            }
        } footer: {
            Text(help)
        }
    }

    private func activeLabel(_ settings: ModelSettings) -> String {
        modelLabel(provider: settings.active.provider, model: settings.active.model, usable: settings.hasUsableCloudModel)
    }

    private func modelLabel(provider: String?, model: String?, usable: Bool) -> String {
        let name: String
        switch provider {
        case "anthropic": name = "Claude API"
        case "claude-cli": name = "Claude Account"
        case "openai": name = "OpenAI API"
        case "codex-cli": name = usable ? "Codex subscription" : "Codex · Sign in on hub"
        case "chatgpt": name = "ChatGPT plan"
        case "on-device": return "This iPhone's model"
        case "none", nil: return "No model set up"
        default: name = provider ?? "Model"
        }
        return [name, model].compactMap { $0 }.joined(separator: " · ")
    }

    private func reload() async {
        guard !isLoading else { return }
        isLoading = true
        status = nil
        defer { isLoading = false }
        do {
            async let freshSettings = try? model.client.modelSettings(catalog: true)
            async let freshLoadBalancer = try? model.client.fetchLoadBalancerStatus(forceRefresh: true)
            settings = await freshSettings
            loadBalancerStatus = await freshLoadBalancer
            if settings == nil {
                throw DaemonError.malformedResponse
            }
        } catch is CancellationError {
            return
        } catch {
            status = (ModelSettingsErrorCopy.message(for: error), true)
        }
    }

    @ViewBuilder
    private func liveModelSettingsSection(pool: String, title: String, settings: ModelSettings) -> some View {
        let account = pool == "codex" ? settings.providers.openai : settings.providers.anthropic
        let choices = LiveModelCatalog.choices(account, in: loadBalancerStatus, pool: pool)
        let exhausted = account.source == nil && LiveModelCatalog.pool(in: loadBalancerStatus, for: pool)?.normalizedStatus == "exhausted"
        if let issue = account.issue {
            Text(issue == "authorization" ? "\(pool.capitalized) · Check hub credentials" : "\(pool.capitalized) · Couldn’t load models")
        }
        if !choices.isEmpty {
            Section {
                ForEach(choices, id: \.self) { modelID in
                    if let update = LiveModelCatalog.settingsUpdate(for: modelID, pool: pool, source: account.source) {
                        Button {
                            Task { _ = await save(update) }
                        } label: {
                            HStack {
                                Text(LiveModelCatalog.label(for: modelID))
                                Spacer()
                                if LiveModelCatalog.isSelected(settings, model: modelID, pool: pool) {
                                    Image(systemName: "checkmark")
                                        .foregroundStyle(.tint)
                                }
                            }
                        }
                        .disabled(exhausted)
                    }
                }
            } header: {
                Text(account.source == "api" ? (pool == "codex" ? "OpenAI API" : "Claude API") : title)
            } footer: {
                Text(account.source == "api" ? "Read from the hub’s configured API account." : exhausted
                     ? "The catalog is visible, but this pool has no active account right now."
                     : "Read from the live OpenAGI load balancer; selecting a model uses the paired hub's provider proxy.")
            }
        }
    }

    @discardableResult
    private func save(_ update: ModelSettingsUpdate) async -> Bool {
        isWorking = true
        defer { isWorking = false }
        do {
            let saved = try await model.client.updateModelSettings(update)
            settings = (try? await model.client.modelSettings(catalog: true)) ?? saved
            if let choice = update.preference, choice != "auto", saved.active.provider != choice {
                status = ("The hub couldn’t switch providers. Still using \(activeLabel(saved)).", true)
                return false
            }
            if let requested = update.unconfirmedSelection(in: saved) {
                status = ("The hub didn’t confirm \(requested). Still using \(activeLabel(saved)).", true)
                return false
            }
            if let fallback = update.apiFallback, saved.active.fallbacks != (fallback == "none" ? [] : [fallback]) {
                status = ("The hub did not confirm the fallback change.", true)
                return false
            }
            status = ("Saved.", false)
            return true
        } catch {
            status = (ModelSettingsErrorCopy.message(for: error), true)
            return false
        }
    }

    private func test() async {
        isWorking = true
        defer { isWorking = false }
        status = ("Asking the model…", false)
        do {
            let result = try await model.client.testModel()
            status = result.ok
                ? ("\(modelLabel(provider: result.provider ?? "Model", model: result.model, usable: true)) answered.", false)
                : (result.message ?? "The model didn't answer.", true)
        } catch {
            status = (ModelSettingsErrorCopy.message(for: error), true)
        }
    }
}

enum ModelSettingsErrorCopy {
    static func message(for error: Error) -> String {
        guard let error = error as? DaemonError else { return "Couldn't reach your agent. Check its connection, then retry." }
        switch error {
        case .server(400, let message?): return message
        case .notFound:
            return "Your server needs an OpenAGI update to load and select models here. Update the main server, then retry. Your pairing is saved."
        case .mainConnection(let issue): return issue.message
        case .unauthorized:
            return "Your server didn't authorize model settings. Check its version and this phone's access in Connection Settings, then retry."
        case .malformedResponse:
            return "Your server returned model settings this app couldn't read. Update OpenAGI on the main server, then retry."
        default: return "Couldn't reach your agent. Check its connection, then retry."
        }
    }
}

// MARK: - Budget

enum BudgetSettingsErrorCopy {
    static func title(for error: Error?) -> String {
        guard let daemonError = error as? DaemonError else { return "Budget unavailable" }
        if daemonError == .notFound {
            return "Server update needed"
        }
        return "Budget unavailable"
    }

    static func loadMessage(for error: Error) -> String {
        guard let daemonError = error as? DaemonError else {
            return "Couldn't reach your agent. Check its connection, then retry."
        }
        switch daemonError {
        case .notFound:
            return "Your main OpenAGI server is on an older version that predates live budget controls. Update OpenAGI on your main server, then tap Retry."
        case .mainConnection(let issue):
            return issue.message
        case .unauthorized:
            return "Your server didn't authorize budget settings. Check its version and this phone's access in Connection Settings, then retry."
        case .malformedResponse:
            return "Your server returned budget data this app couldn't read. Update OpenAGI on the main server, then retry."
        default:
            return "Couldn't load the budget. Check your connection and retry."
        }
    }

    static func saveMessage(for error: Error) -> String {
        guard let daemonError = error as? DaemonError else {
            return "Couldn't save the budget change. Check your connection and retry."
        }
        switch daemonError {
        case .notFound:
            return "Update OpenAGI on your main server first to change the budget from your phone."
        case .mainConnection(let issue):
            return issue.message
        case .unauthorized:
            return "Your server didn't authorize changing the budget. Check its version and Connection Settings."
        default:
            return "Couldn't save the budget change. Try again."
        }
    }
}

struct BudgetSettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var budget: BudgetStatus?
    @State private var customLimit = ""
    @State private var customTopUp = ""
    @State private var isLoading = false
    @State private var isSaving = false
    @State private var status: (title: String, text: String, isError: Bool)?

    private let presets: [Double] = [10, 25, 50, 100]

    var body: some View {
        Form {
            if let budget {
                Section {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            Text(String(format: "$%.2f spent today", budget.spentUsd))
                                .font(Theme.Typography.body.weight(.semibold))
                                .foregroundStyle(budget.isExceeded ? Theme.alert : Theme.ink)
                            Spacer()
                            Text(String(format: "of $%.2f", budget.effectiveLimit))
                                .font(Theme.Typography.secondary)
                                .foregroundStyle(Theme.muted)
                        }
                        ProgressView(value: min(max(budget.spentUsd, 0), max(budget.effectiveLimit, 0.01)),
                                     total: max(budget.effectiveLimit, 0.01))
                            .tint(budget.isExceeded ? Theme.alert : .accentColor)
                        HStack {
                            Text(budget.remainingUsd >= 0
                                 ? String(format: "$%.2f remaining", budget.remainingUsd)
                                 : String(format: "$%.2f over limit", abs(budget.remainingUsd)))
                                .font(Theme.Typography.caption)
                                .foregroundStyle(budget.isExceeded ? Theme.alert : Theme.muted)
                            Spacer()
                            Text("\(budget.calls) call\(budget.calls == 1 ? "" : "s")")
                                .font(Theme.Typography.caption)
                                .foregroundStyle(Theme.muted)
                        }
                        if let bonus = budget.bonusUsdToday, bonus > 0 {
                            Text(String(format: "Includes +$%.2f added for today (base limit $%.2f/day).", bonus, budget.dailyUsdLimit))
                                .font(Theme.Typography.caption)
                                .foregroundStyle(Theme.live)
                        }
                    }
                    .padding(.vertical, 4)
                    .accessibilityIdentifier("budget-summary")
                } header: {
                    if let tz = budget.timeZone, !tz.isEmpty {
                        Text("Today (\(budget.today) · \(tz))")
                    } else {
                        Text("Today (\(budget.today))")
                    }
                }

                Section {
                    HStack(spacing: 8) {
                        ForEach([10, 25, 50], id: \.self) { amount in
                            Button("+\(amount == 10 ? "$10" : amount == 25 ? "$25" : "$50")") {
                                Task { await apply(BudgetUpdate(addUsdToday: Double(amount)), success: "Added +$\(amount) for today.") }
                            }
                            .buttonStyle(.borderedProminent)
                            .accessibilityIdentifier("budget-add-\(amount)")
                        }
                    }
                    HStack {
                        Text("+$").foregroundStyle(Theme.muted)
                        TextField("Custom extra for today", text: $customTopUp)
                            .keyboardType(.decimalPad)
                            .font(Theme.Typography.dataMono)
                            .accessibilityIdentifier("budget-custom-topup-input")
                        Button("Add today") {
                            let cleaned = customTopUp.replacingOccurrences(of: "$", with: "").trimmingCharacters(in: .whitespacesAndNewlines)
                            guard let parsed = Double(cleaned), parsed >= 0.5, parsed <= 10000 else {
                                status = ("Invalid amount", "Enter a top-up amount between $0.50 and $10,000.", true)
                                return
                            }
                            Task {
                                await apply(BudgetUpdate(addUsdToday: parsed), success: String(format: "Added +$%.2f for today.", parsed))
                                customTopUp = ""
                            }
                        }
                        .buttonStyle(.bordered)
                        .disabled(customTopUp.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        .accessibilityIdentifier("budget-save-topup")
                    }
                    if let bonus = budget.bonusUsdToday, bonus > 0 {
                        Button("Reset today's extra", role: .destructive) {
                            Task { await apply(BudgetUpdate(resetTodayBonus: true), success: "Reset today's extra budget.") }
                        }
                        .accessibilityIdentifier("budget-reset-bonus")
                    }
                } header: {
                    Text("Quick top-up (+$$$ today)")
                } footer: {
                    Text("Adds immediate headroom so you can finish today's work without permanently raising tomorrow's daily cap.")
                }

                Section {
                    HStack(spacing: 8) {
                        ForEach(presets, id: \.self) { preset in
                            let selected = abs(budget.dailyUsdLimit - preset) < 0.01
                            Button(String(format: "$%.0f", preset)) {
                                customLimit = String(format: "%.0f", preset)
                                Task { await apply(BudgetUpdate(dailyUsdLimit: preset), success: String(format: "Daily limit set to $%.2f.", preset)) }
                            }
                            .buttonStyle(.bordered)
                            .tint(selected ? .accentColor : .secondary)
                            .accessibilityIdentifier("budget-preset-\(Int(preset))")
                        }
                    }
                    HStack {
                        Text("$").foregroundStyle(Theme.muted)
                        TextField("Custom daily limit", text: $customLimit)
                            .keyboardType(.decimalPad)
                            .font(Theme.Typography.dataMono)
                            .accessibilityIdentifier("budget-custom-input")
                        Button("Save") {
                            guard let parsed = Double(customLimit.trimmingCharacters(in: .whitespacesAndNewlines)),
                                  parsed >= 0.5, parsed <= 10000 else {
                                status = ("Invalid limit", "Enter a daily limit between $0.50 and $10,000.", true)
                                return
                            }
                            Task { await apply(BudgetUpdate(dailyUsdLimit: parsed), success: String(format: "Daily limit set to $%.2f.", parsed)) }
                        }
                        .buttonStyle(.borderedProminent)
                        .disabled(customLimit.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        .accessibilityIdentifier("budget-save-limit")
                    }
                    if let status {
                        Text(status.text)
                            .font(Theme.Typography.secondary)
                            .foregroundStyle(status.isError ? Theme.alert : Theme.live)
                    }
                } header: {
                    Text("Daily limit")
                } footer: {
                    Text("Applies immediately on your agent server and saves OPENAGI_DAILY_USD_LIMIT for future days.")
                }
            } else if let status, !isLoading {
                ContentUnavailableView {
                    Label(status.title, systemImage: status.title == "Server update needed" ? "arrow.triangle.2.circlepath.circle" : "dollarsign.circle")
                } description: {
                    Text(status.text)
                } actions: {
                    Button("Retry") { Task { await reload() } }
                        .accessibilityIdentifier("budget-retry")
                }
            } else {
                ProgressView("Loading budget…")
            }
        }
        .accessibilityIdentifier("budget-form")
        .navigationTitle("Budget")
        .navigationBarTitleDisplayMode(.inline)
        .disabled(isSaving)
        .task { await reload() }
        .refreshable { await reload() }
    }

    private func reload() async {
        guard !isLoading else { return }
        isLoading = true
        status = nil
        defer { isLoading = false }
        do {
            let loaded = try await model.client.budget()
            budget = loaded
            customLimit = String(format: "%.2f", loaded.dailyUsdLimit)
        } catch is CancellationError {
            return
        } catch {
            status = (BudgetSettingsErrorCopy.title(for: error), BudgetSettingsErrorCopy.loadMessage(for: error), true)
        }
    }

    private func apply(_ update: BudgetUpdate, success: String) async {
        isSaving = true
        defer { isSaving = false }
        do {
            let updated = try await model.client.updateBudget(update)
            budget = updated
            customLimit = String(format: "%.2f", updated.dailyUsdLimit)
            status = ("Updated", success, false)
        } catch {
            status = (BudgetSettingsErrorCopy.title(for: error), BudgetSettingsErrorCopy.saveMessage(for: error), true)
        }
    }
}

// MARK: - Instructions

struct InstructionsView: View {
    @Environment(AppModel.self) private var model
    @State private var markdown = ""
    @State private var loaded = false
    @State private var isSaving = false
    @State private var status: (text: String, isError: Bool)?

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Spacing.x2) {
            Text("Who your agent is and how it should work. It reads this before every conversation.")
                .font(Theme.Typography.secondary)
                .foregroundStyle(Theme.muted)
            TextEditor(text: $markdown)
                .font(Theme.Typography.body)
                .scrollContentBackground(.hidden)
                .padding(Theme.Spacing.x2)
                .background(Theme.surface)
                .clipShape(RoundedRectangle(cornerRadius: Theme.rowGroupRadius, style: .continuous))
                .disabled(!loaded)
            if let status {
                Text(status.text)
                    .font(Theme.Typography.secondary)
                    .foregroundStyle(status.isError ? Theme.alert : Theme.live)
            }
        }
        .padding(Theme.gutter)
        .background(Theme.canvas)
        .navigationTitle("Instructions")
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                Button("Save") { Task { await save() } }
                    .disabled(!loaded || isSaving || markdown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .task {
            do {
                markdown = try await model.client.persona().markdown
                if markdown.isEmpty { markdown = "# My agent\n\nName: \n\nWhat I help with: \n" }
                loaded = true
            } catch {
                status = ("Couldn't load the instructions.", true)
            }
        }
    }

    private func save() async {
        isSaving = true
        defer { isSaving = false }
        do {
            let saved = try await model.client.savePersona(markdown: markdown)
            status = ("Saved\(saved.name.map { ". Your agent is \($0)." } ?? ".")", false)
        } catch {
            status = ("Couldn't save. Try again.", true)
        }
    }
}

// MARK: - Skills

struct SkillsView: View {
    @Environment(AppModel.self) private var model
    @State private var skills: [SkillSummary] = []
    @State private var loadFailed = false
    @State private var showingNew = false

    var body: some View {
        List {
            Section {
                ForEach(skills) { skill in
                    NavigationLink {
                        SkillEditorView(existingName: skill.name) { await reload() }
                            .environment(model)
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            HStack {
                                Text(skill.name).font(Theme.Typography.body)
                                if !skill.editable {
                                    Text("built-in").font(Theme.Typography.caption).foregroundStyle(Theme.muted)
                                }
                            }
                            if !skill.description.isEmpty {
                                Text(skill.description)
                                    .font(Theme.Typography.secondary)
                                    .foregroundStyle(Theme.muted)
                                    .lineLimit(2)
                            }
                        }
                    }
                }
            } footer: {
                Text(loadFailed
                     ? "Couldn't load skills."
                     : "A skill is a reusable set of instructions your agent can run, like \"plan my week\". Ask for one in chat, or add it here.")
            }
        }
        .navigationTitle("Skills")
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button { showingNew = true } label: { Image(systemName: "plus") }
                    .accessibilityLabel("New skill")
            }
        }
        .navigationDestination(isPresented: $showingNew) {
            SkillEditorView(existingName: nil) { await reload() }
                .environment(model)
        }
        .task { await reload() }
        .refreshable { await reload() }
    }

    private func reload() async {
        do {
            skills = try await model.client.skills()
            loadFailed = false
        } catch {
            loadFailed = true
        }
    }
}

struct SkillEditorView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let existingName: String?
    let onChange: () async -> Void

    @State private var name = ""
    @State private var description = ""
    @State private var instructions = ""
    @State private var editable = true
    @State private var isWorking = false
    @State private var errorText: String?
    @State private var confirmingDelete = false

    var body: some View {
        Form {
            Section {
                if existingName == nil {
                    TextField("Name, like plan-my-week", text: $name)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .font(Theme.Typography.dataMono)
                } else {
                    Text(name).font(Theme.Typography.dataMono)
                }
                TextField("What it does", text: $description, axis: .vertical)
                    .lineLimit(1...3)
            }
            Section {
                TextEditor(text: $instructions)
                    .frame(minHeight: 220)
                    .font(Theme.Typography.body)
            } header: {
                Text("Instructions")
            } footer: {
                Text("Write it like a note to a capable assistant. {{input}} is replaced with what you ask for when you run it.")
            }
            if let errorText {
                Text(errorText).foregroundStyle(Theme.alert)
            }
            if existingName != nil, editable {
                Section {
                    Button("Delete skill", role: .destructive) { confirmingDelete = true }
                }
            }
        }
        .disabled(!editable || isWorking)
        .navigationTitle(existingName == nil ? "New skill" : "Skill")
        .toolbar {
            if editable {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { Task { await save() } }
                        .disabled(SkillName.slug(name).isEmpty || instructions.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
        .confirmationDialog("Delete this skill?", isPresented: $confirmingDelete, titleVisibility: .visible) {
            Button("Delete", role: .destructive) { Task { await delete() } }
        }
        .task {
            guard let existingName else { return }
            name = existingName
            do {
                let skill = try await model.client.skill(named: existingName)
                description = skill.description
                instructions = skill.instructions
                editable = skill.editable
                if !editable { errorText = "Built-in skills can't be changed here." }
            } catch {
                errorText = "Couldn't load this skill."
            }
        }
    }

    private func save() async {
        isWorking = true
        defer { isWorking = false }
        do {
            _ = try await model.client.saveSkill(name: SkillName.slug(name), description: description, instructions: instructions)
            await onChange()
            dismiss()
        } catch DaemonError.conflict {
            errorText = "A built-in skill already has that name. Pick another."
        } catch {
            errorText = "Couldn't save. Try again."
        }
    }

    private func delete() async {
        guard let existingName else { return }
        isWorking = true
        defer { isWorking = false }
        do {
            try await model.client.deleteSkill(name: existingName)
            await onChange()
            dismiss()
        } catch {
            errorText = "Couldn't delete. Try again."
        }
    }
}

// MARK: - Scheduled jobs

struct ScheduledJobsView: View {
    @Environment(AppModel.self) private var model
    @State private var jobs: [ScheduledJob] = []
    @State private var loadFailed = false

    var body: some View {
        List {
            Section {
                ForEach(jobs) { job in
                    Toggle(isOn: Binding(
                        get: { job.enabled },
                        set: { enabled in Task { await set(job, enabled: enabled) } }
                    )) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(job.name).font(Theme.Typography.body)
                            Text(job.scheduleLabel)
                                .font(Theme.Typography.secondary)
                                .foregroundStyle(Theme.muted)
                        }
                    }
                }
            } footer: {
                Text(loadFailed ? "Couldn't load scheduled jobs." : "What your agent runs on its own. On this iPhone, jobs run when iOS lets the app refresh.")
            }
        }
        .navigationTitle("Scheduled")
        .task { await reload() }
        .refreshable { await reload() }
    }

    private func reload() async {
        do {
            jobs = try await model.client.scheduledJobs()
            loadFailed = false
        } catch {
            loadFailed = true
        }
    }

    private func set(_ job: ScheduledJob, enabled: Bool) async {
        try? await model.client.setJob(id: job.id, enabled: enabled)
        await reload()
    }
}

// MARK: - Sign in with ChatGPT

// Runs on the owner's ChatGPT Plus or Pro plan instead of an API key. The
// daemon does the OAuth exchange and keeps the tokens; the phone only opens
// the sign-in page and waits for the daemon's callback to hand control back
// on the openagi:// scheme.
struct ChatGPTSignInSection: View {
    @Environment(AppModel.self) private var model
    let signedIn: Bool
    let email: String?
    let onChange: () async -> Void
    @State private var errorText: String?
    @State private var isWorking = false

    var body: some View {
        Section {
            if signedIn {
                LabeledContent("Signed in", value: email ?? "ChatGPT")
                Button("Use ChatGPT") { Task { await use() } }
                Button("Sign out", role: .destructive) { Task { await signOut() } }
            } else {
                Button("Continue with ChatGPT") { Task { await signIn() } }
                    .disabled(isWorking)
            }
            if let errorText {
                Text(errorText).font(Theme.Typography.secondary).foregroundStyle(Theme.alert)
            }
        } header: {
            Text("ChatGPT")
        } footer: {
            Text("Uses your ChatGPT Plus or Pro plan instead of an API key, up to the weekly limit you set when you sign in.")
        }
    }

    private func signIn() async {
        isWorking = true
        defer { isWorking = false }
        errorText = nil
        do {
            let url = try await model.client.startChatGPTSignIn()
            let callback = try await WebSignIn.run(url: url)
            if let code = URLComponents(url: callback, resolvingAgainstBaseURL: false)?
                .queryItems?.first(where: { $0.name == "error" })?.value {
                errorText = "Sign-in didn't finish (\(code))."
            }
            await onChange()
        } catch WebSignIn.Cancelled.cancelled {
            // The person closed the sheet.
        } catch {
            errorText = "Couldn't start sign-in. Try again."
        }
    }

    private func use() async {
        _ = try? await model.client.updateModelSettings(ModelSettingsUpdate(preference: "chatgpt"))
        await onChange()
    }

    private func signOut() async {
        try? await model.client.signOutChatGPT()
        await onChange()
    }
}
