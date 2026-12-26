import SwiftUI

struct LoadBalancerView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.appCanvas) private var canvas
    @AppStorage(WordOfModelPreference.defaultsKey) private var wordOfModelEnabled = WordOfModelPreference.defaultValue

    @State private var status: LoadBalancerStatus?
    @State private var isLoading = false
    @State private var errorMessage: String?

    var body: some View {
        List {
            if let errorMessage {
                Section {
                    VStack(alignment: .leading, spacing: 8) {
                        Label(errorMessage, systemImage: "exclamationmark.triangle")
                            .font(Theme.Typography.secondary)
                            .foregroundStyle(Theme.alert)
                        Button("Try again") {
                            Task { await load(forceRefresh: true) }
                        }
                        .font(Theme.Typography.secondary.weight(.semibold))
                    }
                    .padding(.vertical, 2)
                }
            }

            if let status {
                routingSummarySection(status)
                providerPoolsSection(status)
                accountSections(status)
                if !status.topConsumers.isEmpty {
                    topConsumersSection(status.topConsumers)
                }
            } else if isLoading {
                Section {
                    HStack(spacing: 12) {
                        ProgressView()
                        Text("Checking model proxy quotas & live accounts…")
                            .font(Theme.Typography.secondary)
                            .foregroundStyle(Theme.muted)
                    }
                    .padding(.vertical, 8)
                }
            } else if errorMessage == nil {
                Section {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(model.isOnPhone
                             ? "Connect to your OpenAGI server to view multi-account load balancing and quotas."
                             : "No load balancer status returned yet.")
                            .font(Theme.Typography.secondary)
                            .foregroundStyle(Theme.muted)
                    }
                    .padding(.vertical, 6)
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(canvas)
        .navigationTitle("Load Balancer & Quotas")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    Task { await load(forceRefresh: true) }
                } label: {
                    if isLoading {
                        ProgressView()
                    } else {
                        Image(systemName: "arrow.clockwise")
                    }
                }
                .disabled(isLoading)
                .accessibilityIdentifier("load-balancer-refresh")
            }
        }
        .refreshable {
            await load(forceRefresh: true)
        }
        .task {
            await load(forceRefresh: false)
        }
    }

    // MARK: - Sections

    @ViewBuilder
    private func routingSummarySection(_ lb: LoadBalancerStatus) -> some View {
        Section {
            if let issue = lb.catalogIssue {
                Text(issue == "authorization" ? "The proxy rejected the model list request. Check the fleet computer’s proxy sign-in." : "The model list is unavailable. Check the proxy connection and refresh.")
                    .foregroundStyle(Theme.alert)
            }
            if let smart = lb.smartModelRouting {
                HStack(alignment: .top, spacing: 10) {
                    Image(systemName: "sparkles")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(smart ? Color.green : Theme.muted)
                        .frame(width: 20)
                    VStack(alignment: .leading, spacing: 2) {
                        HStack {
                            Text("Smart Model Routing")
                                .font(Theme.Typography.body.weight(.medium))
                                .foregroundStyle(Theme.ink)
                            Spacer()
                            pill(smart ? "Enabled" : "Off", tint: smart ? Color.green : Theme.muted)
                        }
                    }
                }
            }

            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "chart.bar.doc.horizontal")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(wordOfModelEnabled ? Theme.live : Theme.muted)
                    .frame(width: 20)
                VStack(alignment: .leading, spacing: 2) {
                    HStack {
                        Text("Word of Model")
                            .font(Theme.Typography.body.weight(.medium))
                            .foregroundStyle(Theme.ink)
                        Spacer()
                        pill(wordOfModelEnabled ? "Enabled" : "Off", tint: wordOfModelEnabled ? Theme.live : Theme.muted)
                    }
                    Text("Task-aware routing via word-of-model.com (read-only)")
                        .font(Theme.Typography.caption)
                        .foregroundStyle(Theme.muted)
                }
            }

            if let subagent = lb.subagentModel?.trimmingCharacters(in: .whitespacesAndNewlines), !subagent.isEmpty {
                LabeledContent {
                    Text(subagent)
                        .font(Theme.Typography.dataMono)
                        .foregroundStyle(Theme.ink)
                } label: {
                    Label("Subagent Model", systemImage: "cpu")
                }
            }

            if let procs = lb.activeProcesses {
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        Label("Live Agent Processes", systemImage: "waveform.path.ecg")
                            .font(Theme.Typography.body)
                            .foregroundStyle(Theme.ink)
                        Spacer()
                        Text("\(procs.total) running")
                            .font(Theme.Typography.dataMono)
                            .foregroundStyle(procs.total > 0 ? Theme.live : Theme.muted)
                    }
                    HStack(spacing: 8) {
                        processChip(name: "Claude", count: procs.claude)
                        processChip(name: "Codex", count: procs.codex)
                        processChip(name: "Antigravity", count: procs.antigravity)
                    }
                }
                .padding(.vertical, 2)
            }
        } header: {
            Text("Routing & Live Activity")
        } footer: {
            footerText(for: lb)
        }
    }

    @ViewBuilder
    private func footerText(for lb: LoadBalancerStatus) -> some View {
        let checked = Self.parseISO8601(lb.checkedAt)
        let proxy = lb.proxyBaseUrl?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let checked, let proxy, !proxy.isEmpty {
            HStack(spacing: 4) {
                Text("Checked")
                Text(checked, style: .relative)
                Text("ago · \(proxy)")
            }
            .font(.footnote)
        } else if let checked {
            HStack(spacing: 4) {
                Text("Checked")
                Text(checked, style: .relative)
                Text("ago")
            }
            .font(.footnote)
        } else if let proxy, !proxy.isEmpty {
            Text("Proxy \(proxy)")
        }
    }

    @ViewBuilder
    private func providerPoolsSection(_ lb: LoadBalancerStatus) -> some View {
        if !lb.providers.isEmpty {
            Section("Providers") {
                ForEach(lb.providers) { pool in
                    providerPoolRow(pool)
                }
            }
        }
    }

    private func providerPoolRow(_ pool: LoadBalancerProviderPool) -> some View {
        let tint = Self.providerStatusColor(pool.normalizedStatus)
        let showReset = pool.normalizedStatus == "exhausted"
            || pool.normalizedStatus == "degraded"
            || pool.activeAccounts < pool.totalAccounts
        let resetText = Self.formattedResetDate(pool.nextResetAt)

        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Circle()
                    .fill(tint)
                    .frame(width: 9, height: 9)
                Text(pool.displayLabel)
                    .font(Theme.Typography.body.weight(.semibold))
                    .foregroundStyle(Theme.ink)
                Spacer()
                pill(Self.providerStatusLabel(pool.normalizedStatus), tint: tint)
            }

            HStack(spacing: 12) {
                Text("\(pool.activeAccounts)/\(pool.totalAccounts) active")
                    .font(Theme.Typography.secondary.weight(.semibold).monospacedDigit())
                    .foregroundStyle(pool.activeAccounts > 0 ? Theme.ink : Theme.alert)
                Text("\(pool.availableModels) live model\(pool.availableModels == 1 ? "" : "s")")
                    .font(Theme.Typography.caption)
                    .foregroundStyle(Theme.muted)
            }

            if let resetText, showReset {
                HStack(spacing: 4) {
                    Image(systemName: "clock")
                        .font(.caption2)
                    Text("Next reset \(resetText)")
                }
                .font(Theme.Typography.caption)
                .foregroundStyle(pool.normalizedStatus == "exhausted" ? Theme.alert : Theme.caution)
            }
        }
        .padding(.vertical, 3)
    }

    @ViewBuilder
    private func accountSections(_ lb: LoadBalancerStatus) -> some View {
        ForEach(lb.providers.filter { !$0.accounts.isEmpty }) { pool in
            let emailCounts = Dictionary(grouping: pool.accounts, by: \.normalizedEmailKey).mapValues(\.count)
            Section {
                ForEach(pool.accounts) { account in
                    let duplicateEmail = (emailCounts[account.normalizedEmailKey] ?? 0) > 1
                    accountRow(account, forceShowOrg: duplicateEmail)
                }
            } header: {
                HStack {
                    Text("\(pool.displayLabel) Accounts")
                    Spacer()
                    Text("\(pool.activeAccounts)/\(pool.totalAccounts) active")
                        .font(Theme.Typography.dataMono)
                }
            }
        }
    }

    private func accountRow(_ account: LoadBalancerAccount, forceShowOrg: Bool) -> some View {
        let statusTint = Self.accountStatusColor(account)
        let orgLabel = account.displayOrganization(forceShow: forceShowOrg)
        let overageLabel = Self.overageTag(account.overageReason)
        let resetText = Self.formattedResetDate(account.resetAt)

        return VStack(alignment: .leading, spacing: 7) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Circle()
                    .fill(statusTint)
                    .frame(width: 7, height: 7)
                VStack(alignment: .leading, spacing: 2) {
                    Text(account.displayEmail)
                        .font(Theme.Typography.secondary.weight(.medium))
                        .foregroundStyle(account.disabled ? Theme.muted : Theme.ink)
                        .lineLimit(1)
                    if let orgLabel {
                        Text(orgLabel)
                            .font(Theme.Typography.caption)
                            .foregroundStyle(Theme.muted)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 6)
                pill(Self.accountStatusLabel(status: account.status, disabled: account.disabled), tint: statusTint)
            }

            if let pct = account.clampedUtilizationPct {
                let barColor = Self.utilizationBarColor(pct: pct, account: account)
                let windowSuffix = account.window.flatMap { raw -> String? in
                    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                    return trimmed.isEmpty ? nil : " (\(trimmed))"
                } ?? ""
                HStack(spacing: 8) {
                    GeometryReader { geo in
                        ZStack(alignment: .leading) {
                            RoundedRectangle(cornerRadius: 3, style: .continuous)
                                .fill(Theme.surfaceFill)
                            RoundedRectangle(cornerRadius: 3, style: .continuous)
                                .fill(barColor)
                                .frame(width: max(pct > 0 ? 4 : 0, geo.size.width * (pct / 100.0)))
                        }
                    }
                    .frame(height: 6)

                    Text("\(Int(pct.rounded()))%\(windowSuffix)")
                        .font(Theme.Typography.dataMono)
                        .foregroundStyle(pct >= 90 ? Theme.alert : Theme.muted)
                        .fixedSize()
                }
            }

            if overageLabel != nil || resetText != nil {
                HStack(spacing: 8) {
                    if let overageLabel {
                        pill(overageLabel, tint: Theme.caution)
                    }
                    Spacer(minLength: 4)
                    if let resetText {
                        HStack(spacing: 3) {
                            Image(systemName: "clock")
                                .font(.caption2)
                            Text("Resets \(resetText)")
                        }
                        .font(Theme.Typography.caption)
                        .foregroundStyle(Theme.muted)
                    }
                }
            }
        }
        .padding(.vertical, 3)
    }

    private func topConsumersSection(_ consumers: [LoadBalancerConsumer]) -> some View {
        Section {
            ForEach(Array(consumers.prefix(10))) { item in
                VStack(alignment: .leading, spacing: 5) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(item.displayTitle)
                            .font(Theme.Typography.secondary.weight(.medium))
                            .foregroundStyle(Theme.ink)
                            .lineLimit(2)
                        Spacer(minLength: 4)
                        if item.recent48h {
                            pill("48h", tint: Theme.caution)
                        }
                    }

                    HStack(spacing: 6) {
                        if let project = item.project?.trimmingCharacters(in: .whitespacesAndNewlines), !project.isEmpty {
                            Text(project)
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(Theme.muted)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(Theme.surfaceFill, in: Capsule())
                                .lineLimit(1)
                        }
                        if let provider = item.providerLabel {
                            Text(provider)
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(Theme.ink)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(Theme.surfaceFill, in: Capsule())
                        }
                    }

                    let summary = Self.tokenSummary(for: item)
                    HStack(spacing: 8) {
                        if item.turns > 0 {
                            Text("\(item.turns.formatted(.number)) turns")
                                .font(Theme.Typography.dataMono)
                                .foregroundStyle(Theme.muted)
                        }
                        if !summary.isEmpty {
                            Text(summary)
                                .font(Theme.Typography.dataMono)
                                .foregroundStyle(Theme.ink)
                        }
                    }
                }
                .padding(.vertical, 3)
            }
        } header: {
            Text("Top Token Consumers (7d)")
        } footer: {
            Text("Sessions with the highest output and cache-read volume over the past 7 days.")
        }
    }

    // MARK: - Components

    private func processChip(name: String, count: Int) -> some View {
        HStack(spacing: 4) {
            Text(name)
                .font(.caption2.weight(.medium))
                .foregroundStyle(Theme.muted)
            Text("\(count)")
                .font(.caption2.weight(.bold).monospacedDigit())
                .foregroundStyle(count > 0 ? Theme.ink : Theme.muted)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .frame(maxWidth: .infinity)
        .background(Theme.surfaceFill, in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
    }

    private func pill(_ text: String, tint: Color) -> some View {
        Text(text)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(tint)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(tint.opacity(0.14), in: Capsule())
            .fixedSize()
    }

    // MARK: - Data Loading

    private func load(forceRefresh: Bool) async {
        guard !isLoading else { return }
        isLoading = true
        defer { isLoading = false }
        do {
            status = try await model.client.fetchLoadBalancerStatus(forceRefresh: forceRefresh)
            errorMessage = nil
        } catch {
            // Preserve last-known-good account data on transient timeouts.
            errorMessage = status == nil
                ? error.localizedDescription
                : "Refresh failed (showing last known status): \(error.localizedDescription)"
        }
    }

    // MARK: - Formatting Helpers

    @MainActor
    private static let resetDateFormatter: DateFormatter = {
        let df = DateFormatter()
        df.locale = .current
        df.timeZone = .current
        df.dateFormat = "EEE MMM d, h:mm a"
        return df
    }()

    @MainActor
    private static func formattedResetDate(_ iso: String?) -> String? {
        guard let date = parseISO8601(iso) else { return nil }
        return resetDateFormatter.string(from: date)
    }

    private static func parseISO8601(_ raw: String?) -> Date? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = fractional.date(from: trimmed) { return date }
        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]
        return plain.date(from: trimmed)
    }

    private static func formatTokens(_ count: Int64) -> String {
        let d = Double(count)
        if d >= 1_000_000_000 {
            return String(format: "%.2fB", d / 1_000_000_000)
        }
        if d >= 1_000_000 {
            return String(format: "%.1fM", d / 1_000_000)
        }
        if d >= 1_000 {
            return String(format: "%.1fK", d / 1_000)
        }
        return "\(count)"
    }

    private static func tokenSummary(for item: LoadBalancerConsumer) -> String {
        var parts: [String] = []
        if item.outputTokens > 0 {
            parts.append("\(formatTokens(item.outputTokens)) out")
        }
        if item.cacheReadTokens > 0 {
            parts.append("\(formatTokens(item.cacheReadTokens)) cache")
        } else if item.cacheCreateTokens > 0 {
            parts.append("\(formatTokens(item.cacheCreateTokens)) cache write")
        }
        if parts.isEmpty, item.totalBytes > 0 {
            parts.append(ByteCountFormatter.string(fromByteCount: item.totalBytes, countStyle: .file))
        }
        return parts.joined(separator: " · ")
    }

    private static func providerStatusLabel(_ raw: String) -> String {
        switch raw.lowercased() {
        case "healthy", "ok", "active": return "Healthy"
        case "degraded", "partial", "warning": return "Degraded"
        case "exhausted", "down", "unavailable", "offline": return "Exhausted"
        default:
            let clean = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            return clean.isEmpty ? "Unknown" : clean.replacingOccurrences(of: "_", with: " ").capitalized
        }
    }

    private static func providerStatusColor(_ raw: String) -> Color {
        switch raw.lowercased() {
        case "healthy", "ok", "active": return Color.green
        case "degraded", "partial", "warning": return Theme.caution
        case "exhausted", "down", "unavailable", "offline": return Theme.alert
        default: return Theme.muted
        }
    }

    private static func accountStatusLabel(status: String?, disabled: Bool) -> String {
        let clean = (status ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch clean {
        case "active", "healthy", "ok": return "Active"
        case "quota_held", "exhausted", "rate_limited", "quota_exceeded": return "Quota Held"
        case "paused", "disabled": return "Paused"
        case "reauth", "reauth_required", "needs_reauth", "auth_error", "expired", "unauthorized": return "Reauth"
        case "": return disabled ? "Paused" : "Active"
        default: return clean.replacingOccurrences(of: "_", with: " ").capitalized
        }
    }

    private static func accountStatusColor(_ account: LoadBalancerAccount) -> Color {
        switch account.normalizedStatus {
        case "active", "healthy", "ok": return Color.green
        case "quota_held", "exhausted", "rate_limited", "quota_exceeded": return Theme.alert
        case "reauth", "reauth_required", "needs_reauth", "auth_error", "expired", "unauthorized": return Theme.caution
        case "paused", "disabled": return Theme.muted
        default: return account.disabled ? Theme.muted : Color.green
        }
    }

    private static func utilizationBarColor(pct: Double, account: LoadBalancerAccount) -> Color {
        let st = account.normalizedStatus
        if pct >= 90 || st == "quota_held" || st == "exhausted" || st == "rate_limited" {
            return Theme.alert
        }
        if pct >= 70 || st == "reauth" || st == "reauth_required" || st == "needs_reauth" {
            return Theme.caution
        }
        return Color.green
    }

    private static func overageTag(_ raw: String?) -> String? {
        guard let clean = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !clean.isEmpty else {
            return nil
        }
        switch clean.lowercased() {
        case "out_of_credits", "insufficient_credits", "no_credits": return "Out of credits"
        case "org_level_disabled", "overage_disabled", "disabled": return "Overage off"
        default:
            let words = clean.replacingOccurrences(of: "_", with: " ")
            return words.prefix(1).uppercased() + words.dropFirst()
        }
    }
}
