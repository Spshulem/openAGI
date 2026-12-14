import Foundation
import SupervisorChannelsKit
import SwiftUI

// MARK: - Models

/// A single unresponded "yes NN" approval prompt found in recent Supervisor chat history.
struct PendingApprovalPulseItem: Identifiable, Equatable, Sendable {
    let code: String
    let label: String?
    let messageID: UUID
    let timestamp: Date

    var id: String { "\(messageID.uuidString):\(code)" }

    var approveTitle: String {
        guard let label, !label.isEmpty else { return "Approve \(code)" }
        return "Approve \(code) · \(label)"
    }
}

/// An agent reference dispatched by a Supervisor message, anchored to its source message.
struct DispatchedAgentEntry: Identifiable, Equatable, Sendable {
    let ref: DispatchedAgentRef
    let messageID: UUID
    let messageTimestamp: Date

    var id: String { ref.threadKey }
}

/// Visual status category for a dispatched coding agent joined against live fleet threads.
enum DispatchedAgentLiveStatus: Equatable, Sendable {
    case running
    case waitingOnYou
    case done
    case failed

    var sortRank: Int {
        switch self {
        case .running: return 0
        case .waitingOnYou: return 1
        case .failed: return 2
        case .done: return 3
        }
    }
}

/// Resolved presentation for an inline or sheet live agent card.
struct DispatchedAgentPresentation: Equatable, Sendable {
    let ref: DispatchedAgentRef
    let liveThread: FleetThread?
    let title: String
    let project: String?
    let host: String?
    let status: DispatchedAgentLiveStatus
    let statusLabel: String
    let detail: String?

    var isWorking: Bool {
        status == .running
    }

    static func resolve(
        ref: DispatchedAgentRef,
        threads: [FleetThread],
        hierarchy: FleetHierarchyResponse? = nil
    ) -> DispatchedAgentPresentation {
        let liveThread = threads.first(where: { $0.key == ref.threadKey })
        let hierarchyMatch = liveThread == nil ? findHierarchySession(key: ref.threadKey, in: hierarchy) : nil

        let title: String = {
            if let liveTitle = trimmed(liveThread?.title) { return liveTitle }
            if let refTitle = trimmed(ref.title) { return refTitle }
            if let hTitle = trimmed(hierarchyMatch?.session.title) { return hTitle }
            if let liveThread { return SupervisorFormat.name(liveThread) }
            return SupervisorFormat.formatOpaqueKey(ref.threadKey)
        }()

        let project = trimmed(liveThread?.project)
            ?? trimmed(ref.project)
            ?? trimmed(hierarchyMatch?.projectName)

        let host = trimmed(ref.host) ?? trimmed(hierarchyMatch?.session.host)

        let rawState = (liveThread?.state ?? hierarchyMatch?.session.state ?? ref.state ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()

        let hasCIError = SupervisorFormat.ciFailing(liveThread?.pr?.ci)
        let hasError = liveThread?.error != nil
        let hasBlockers = !(liveThread?.blockers.isEmpty ?? true)
        let needsYouCount = hierarchyMatch?.session.needsYouCount ?? 0

        let (status, statusLabel): (DispatchedAgentLiveStatus, String) = {
            if rawState == "failed"
                || rawState == "error"
                || rawState == "errored"
                || rawState == "crashed"
                || rawState == "blocked"
                || rawState == "infra-blocked"
                || hasError
                || hasCIError
                || hasBlockers
            {
                if liveThread?.error?.kind == "usage-limit" {
                    return (.failed, "Usage limit")
                }
                if hasCIError {
                    return (.failed, "CI failed")
                }
                if rawState.contains("block") || hasBlockers {
                    return (.failed, "Blocked")
                }
                return (.failed, "Failed")
            }

            if rawState == "needs-human"
                || rawState == "ready-needs-human"
                || rawState == "waiting-human"
                || rawState == "waiting-approval"
                || rawState == "needs-approval"
                || rawState == "needs-you"
                || rawState == "awaiting-input"
                || needsYouCount > 0
            {
                return (.waitingOnYou, "Waiting on you")
            }

            if rawState == "done"
                || rawState == "completed"
                || rawState == "complete"
                || rawState == "finished"
                || rawState == "merged"
                || rawState == "idle"
                || rawState == "idle-no-pr"
                || rawState == "archived"
                || rawState == "stopped"
            {
                if rawState == "merged" {
                    return (.done, "Merged")
                }
                return (.done, "Done")
            }

            if liveThread?.live == true
                || rawState == "running"
                || rawState == "initializing"
                || rawState == "queued"
                || rawState == "dispatched"
                || rawState == "working"
                || rawState == "waiting-ci"
                || rawState == "active"
                || rawState == "starting"
                || rawState == "in_progress"
                || rawState == "in-progress"
            {
                if rawState == "waiting-ci" {
                    return (.running, "Waiting on CI")
                }
                if rawState == "queued" {
                    return (.running, "Queued")
                }
                return (.running, "Running")
            }

            // Freshly dispatched reference not yet reflected in a fleet snapshot.
            return (.running, "Running")
        }()

        let detail = trimmed(liveThread?.reason)
            ?? trimmed(liveThread?.blockers.first)
            ?? trimmed(hierarchyMatch?.session.snippet)
            ?? cleanActionLabel(ref.action)

        return DispatchedAgentPresentation(
            ref: ref,
            liveThread: liveThread,
            title: title,
            project: project,
            host: host,
            status: status,
            statusLabel: statusLabel,
            detail: detail
        )
    }

    private static func findHierarchySession(
        key: String,
        in hierarchy: FleetHierarchyResponse?
    ) -> (projectName: String, session: FleetHierarchySession)? {
        guard let hierarchy else { return nil }
        for proj in hierarchy.projects {
            for theme in proj.themes {
                if let match = theme.sessions.first(where: { $0.key == key }) {
                    return (proj.name, match)
                }
            }
        }
        return nil
    }

    private static func cleanActionLabel(_ raw: String?) -> String? {
        guard let value = trimmed(raw) else { return nil }
        let lower = value.lowercased()
        switch lower {
        case "spawn", "spawned", "create", "created": return "Started session"
        case "dispatch", "dispatched": return "Dispatched"
        case "nudge", "nudged": return "Nudged"
        case "reply", "replied", "send", "sent": return "Sent follow-up"
        default: return value
        }
    }

    private static func trimmed(_ raw: String?) -> String? {
        guard let value = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else {
            return nil
        }
        return value
    }
}

// MARK: - Pure Testable Parser

/// Pure helper that scans recent Supervisor messages to track:
/// 1. Still-unresponded `"yes NN"` approval prompts across turns, excluding codes
///    already answered by a subsequent owner message (e.g. `"yes 12"`, `"approve all"`,
///    `"cancel 12"`, `"no 12"`, `"cancel all"`).
/// 2. Dispatched agent references anchored to their source messages.
enum SupervisorChatPulseParser {
    private static let blanketClearPattern =
        #"(?i)\b(?:approve|yes|confirm|cancel|no|deny|reject|dismiss)\s+all\b"#
    private static let singleCodeAnswerPattern =
        #"(?i)\b(?:yes|no|cancel|approve|deny|reject|confirm|skip)\s+['"\u2018\u2019\u201C\u201D`#]*(\d{2,3})\b"#
    private static let codeListPhrasePattern =
        #"(?i)\b(?:yes|no|cancel|approve|deny|reject|confirm|skip)\s+[\d,\s&and#`'"\u2018\u2019\u201C\u201D]+"#
    private static let bareCodePattern = #"\b(\d{2,3})\b"#
    private static let fallbackPromptPattern =
        #"(?i)\b(?:reply|type|send|confirm\s+with)\s+['"\u2018\u2019\u201C\u201D`]*yes\s+(\d{2,3})['"\u2018\u2019\u201C\u201D`]*(?:\s+to\s+([^\n]+))?"#

    /// Returns all still-unresponded `"yes NN"` approval prompts across the recent
    /// Supervisor transcript in chronological order.
    static func unrespondedApprovals(
        in messages: [ChatMessage],
        queuedTexts: [String] = [],
        limit: Int = 40
    ) -> [PendingApprovalPulseItem] {
        let slice = limit > 0 ? Array(messages.suffix(limit)) : messages
        var order: [String] = []
        var openByCode: [String: PendingApprovalPulseItem] = [:]

        for message in slice {
            switch message.role {
            case .assistant:
                guard !message.isStreaming, !message.isFailed else { continue }
                let prompts = extractPrompts(from: message.text)
                for prompt in prompts {
                    if openByCode[prompt.code] == nil {
                        order.append(prompt.code)
                    }
                    openByCode[prompt.code] = PendingApprovalPulseItem(
                        code: prompt.code,
                        label: prompt.label,
                        messageID: message.id,
                        timestamp: message.timestamp
                    )
                }
            case .user:
                applyOwnerResponse(message.text, order: &order, openByCode: &openByCode)
            }
        }

        for queued in queuedTexts {
            applyOwnerResponse(queued, order: &order, openByCode: &openByCode)
        }

        return order.compactMap { openByCode[$0] }
    }

    /// Collects all unique agents dispatched from recent Supervisor messages,
    /// keeping the latest dispatch metadata per `threadKey`, ordered most-recent-first.
    static func dispatchedAgents(
        in messages: [ChatMessage],
        limit: Int = 60
    ) -> [DispatchedAgentEntry] {
        let slice = limit > 0 ? Array(messages.suffix(limit)) : messages
        var order: [String] = []
        var latestByKey: [String: DispatchedAgentEntry] = [:]

        for message in slice where message.role == .assistant {
            guard let agents = message.dispatchedAgents, !agents.isEmpty else { continue }
            for ref in agents where !ref.threadKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                if let existingIdx = order.firstIndex(of: ref.threadKey) {
                    order.remove(at: existingIdx)
                }
                order.append(ref.threadKey)
                latestByKey[ref.threadKey] = DispatchedAgentEntry(
                    ref: ref,
                    messageID: message.id,
                    messageTimestamp: ref.at ?? message.timestamp
                )
            }
        }

        return order.reversed().compactMap { latestByKey[$0] }
    }

    /// Resolves a `FleetThread` suitable for opening `FleetConversationView` from a
    /// `DispatchedAgentRef`, preferring live fleet threads and hierarchy metadata.
    static func resolveThread(
        for ref: DispatchedAgentRef,
        in threads: [FleetThread],
        hierarchy: FleetHierarchyResponse? = nil
    ) -> FleetThread {
        if let existing = threads.first(where: { $0.key == ref.threadKey }) {
            return existing
        }
        if let hierarchy {
            for proj in hierarchy.projects {
                for theme in proj.themes {
                    if let session = theme.sessions.first(where: { $0.key == ref.threadKey }) {
                        return FleetThread(
                            key: session.key,
                            title: session.title ?? ref.title,
                            project: proj.name,
                            workspace: proj.name,
                            repo: proj.repo,
                            state: session.state ?? ref.state,
                            pr: session.prRefs.first.map { FleetPR(ref: $0) },
                            live: (session.state ?? ref.state)?.lowercased() == "running"
                        )
                    }
                }
            }
        }
        return FleetThread(
            key: ref.threadKey,
            title: ref.title,
            project: ref.project,
            workspace: ref.project,
            state: ref.state,
            live: ref.state?.lowercased() == "running"
        )
    }

    // MARK: - Internal Extraction Helpers

    private static func extractPrompts(from text: String) -> [ApprovalCodePromptItem] {
        var items = ApprovalCodeParser.extractAll(from: text)
        var seen = Set(items.map(\.code))

        if let regex = try? NSRegularExpression(pattern: fallbackPromptPattern) {
            let fullRange = NSRange(text.startIndex..<text.endIndex, in: text)
            for match in regex.matches(in: text, range: fullRange) {
                guard match.numberOfRanges > 1,
                      let codeRange = Range(match.range(at: 1), in: text) else { continue }
                let code = String(text[codeRange])
                guard seen.insert(code).inserted else { continue }
                var label: String? = nil
                if match.numberOfRanges > 2,
                   match.range(at: 2).location != NSNotFound,
                   let rawRange = Range(match.range(at: 2), in: text) {
                    let trimmed = String(text[rawRange])
                        .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ".,;:")))
                    if !trimmed.isEmpty {
                        label = trimmed.count > 44 ? String(trimmed.prefix(43)).trimmingCharacters(in: .whitespaces) + "…" : trimmed
                    }
                }
                items.append(ApprovalCodePromptItem(code: code, label: label))
            }
        }
        return items
    }

    private static func applyOwnerResponse(
        _ text: String,
        order: inout [String],
        openByCode: inout [String: PendingApprovalPulseItem]
    ) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !openByCode.isEmpty else { return }

        if matches(blanketClearPattern, in: trimmed) {
            order.removeAll()
            openByCode.removeAll()
            return
        }

        var answeredCodes = Set<String>()

        if let singleRx = try? NSRegularExpression(pattern: singleCodeAnswerPattern) {
            let range = NSRange(trimmed.startIndex..<trimmed.endIndex, in: trimmed)
            for match in singleRx.matches(in: trimmed, range: range) {
                if match.numberOfRanges > 1, let r = Range(match.range(at: 1), in: trimmed) {
                    answeredCodes.insert(String(trimmed[r]))
                }
            }
        }

        // Also handle list-style answers like "yes 12, 34" or "cancel 12 and 34".
        if let listRx = try? NSRegularExpression(pattern: codeListPhrasePattern),
           let numRx = try? NSRegularExpression(pattern: bareCodePattern) {
            let fullRange = NSRange(trimmed.startIndex..<trimmed.endIndex, in: trimmed)
            for match in listRx.matches(in: trimmed, range: fullRange) {
                guard let phraseRange = Range(match.range, in: trimmed) else { continue }
                let phrase = String(trimmed[phraseRange])
                let phraseNS = NSRange(phrase.startIndex..<phrase.endIndex, in: phrase)
                for numMatch in numRx.matches(in: phrase, range: phraseNS) {
                    if numMatch.numberOfRanges > 1, let r = Range(numMatch.range(at: 1), in: phrase) {
                        answeredCodes.insert(String(phrase[r]))
                    }
                }
            }
        }

        guard !answeredCodes.isEmpty else { return }
        for code in answeredCodes {
            openByCode.removeValue(forKey: code)
        }
        order.removeAll { answeredCodes.contains($0) }
    }

    private static func matches(_ pattern: String, in text: String) -> Bool {
        guard let rx = try? NSRegularExpression(pattern: pattern) else { return false }
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        return rx.firstMatch(in: text, range: range) != nil
    }
}

// MARK: - Inline Live Agent Cards (Under Supervisor Assistant Messages)

struct DispatchedAgentCardsList: View {
    @Environment(\.themeSurfaceSchema) private var surfaceSchema
    @Environment(\.themeAccentPalette) private var accentPalette

    let agents: [DispatchedAgentRef]
    let liveThreads: [FleetThread]
    let hierarchy: FleetHierarchyResponse?
    let onOpen: (FleetThread) -> Void
    let onReply: (DispatchedAgentRef) -> Void

    var body: some View {
        let _ = surfaceSchema
        let _ = accentPalette
        VStack(alignment: .leading, spacing: 6) {
            ForEach(agents) { ref in
                let presentation = DispatchedAgentPresentation.resolve(
                    ref: ref,
                    threads: liveThreads,
                    hierarchy: hierarchy
                )
                DispatchedAgentCardRow(
                    presentation: presentation,
                    onOpen: {
                        let resolved = SupervisorChatPulseParser.resolveThread(
                            for: ref,
                            in: liveThreads,
                            hierarchy: hierarchy
                        )
                        onOpen(resolved)
                    },
                    onReply: { onReply(ref) }
                )
            }
        }
        .padding(.top, 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("dispatched-agents-list")
    }
}

struct DispatchedAgentCardRow: View {
    @Environment(\.themeSurfaceSchema) private var surfaceSchema
    @Environment(\.themeAccentPalette) private var accentPalette

    let presentation: DispatchedAgentPresentation
    let onOpen: () -> Void
    let onReply: () -> Void

    private var statusColor: Color {
        switch presentation.status {
        case .running: return Theme.live
        case .waitingOnYou: return Theme.caution
        case .done: return Theme.muted
        case .failed: return Theme.alert
        }
    }

    private var metadataLine: String {
        let parts = [presentation.project, presentation.detail]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        let _ = surfaceSchema
        let _ = accentPalette
        HStack(alignment: .center, spacing: 10) {
            statusIndicator
                .frame(width: 16, height: 16)

            VStack(alignment: .leading, spacing: 2) {
                Text(presentation.title)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(Theme.ink)
                    .lineLimit(1)
                    .truncationMode(.tail)

                HStack(spacing: 4) {
                    Text(presentation.statusLabel)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(statusColor)
                        .lineLimit(1)

                    if !metadataLine.isEmpty {
                        Text("· \(metadataLine)")
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            HStack(spacing: 6) {
                Button(action: onReply) {
                    Text("Reply")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(Theme.ink)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(Theme.surfaceFill, in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                                .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Reply to \(presentation.title)")
                .accessibilityIdentifier("dispatched-agent-reply-\(presentation.ref.threadKey)")

                Button(action: onOpen) {
                    Text("Open →")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(presentation.isWorking ? Theme.live : Theme.ink)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(
                            presentation.isWorking ? Theme.live.opacity(0.14) : Theme.surfaceActive,
                            in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                                .strokeBorder(
                                    presentation.isWorking ? Theme.live.opacity(0.32) : Theme.edge,
                                    lineWidth: Theme.hairlineWidth
                                )
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Open \(presentation.title)")
                .accessibilityIdentifier("dispatched-agent-open-\(presentation.ref.threadKey)")
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("dispatched-agent-card-\(presentation.ref.threadKey)")
    }

    @ViewBuilder
    private var statusIndicator: some View {
        switch presentation.status {
        case .running:
            ZStack {
                Circle()
                    .fill(Theme.live.opacity(0.22))
                    .frame(width: 13, height: 13)
                Circle()
                    .fill(Theme.live)
                    .frame(width: 7, height: 7)
            }
            .accessibilityHidden(true)
        case .waitingOnYou:
            Circle()
                .fill(Theme.caution)
                .frame(width: 8, height: 8)
                .accessibilityHidden(true)
        case .done:
            Image(systemName: "checkmark.circle.fill")
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(Theme.muted)
                .accessibilityHidden(true)
        case .failed:
            Circle()
                .fill(Theme.alert)
                .frame(width: 8, height: 8)
                .accessibilityHidden(true)
        }
    }
}

// MARK: - Sticky 1-Line Chat Pulse Bar

struct SupervisorChatPulseBar: View {
    @Environment(\.themeSurfaceSchema) private var surfaceSchema
    @Environment(\.themeAccentPalette) private var accentPalette

    let waitingCount: Int
    let workingAgentsCount: Int
    let dispatchedAgentCount: Int
    private var showsAgents: Bool { dispatchedAgentCount > 0 || workingAgentsCount > 0 }
    private var agentLabel: String {
        workingAgentsCount > 0 ? "\(workingAgentsCount) \(workingAgentsCount == 1 ? "agent" : "agents") working" : "Agents in this chat"
    }
    let onTapWaiting: () -> Void
    let onTapAgents: () -> Void

    // The decision count is not the number of approval codes. Keep each
    // destination separately tappable even on the cover display.
    var compact: some View {
        HStack(spacing: 2) {
            if waitingCount > 0 {
                compactCount(waitingCount, icon: "hand.raised.fill", tint: Theme.caution, action: onTapWaiting)
                    .accessibilityLabel("\(waitingCount) approvals waiting for you")
                    .accessibilityIdentifier("supervisor-pulse-approvals")
            }
            if showsAgents {
                compactCount(workingAgentsCount > 0 ? workingAgentsCount : dispatchedAgentCount, icon: "person.2.fill",
                             tint: workingAgentsCount > 0 ? Theme.live : Theme.muted, action: onTapAgents)
                    .accessibilityLabel(agentLabel)
                    .accessibilityIdentifier("supervisor-pulse-agents")
            }
        }
        .fixedSize()
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("supervisor-chat-pulse-bar")
    }

    private func compactCount(_ count: Int, icon: String, tint: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 4) {
                Image(systemName: icon).foregroundStyle(tint)
                Text("\(count)").monospacedDigit().foregroundStyle(Theme.ink)
            }
            .font(.caption.weight(.semibold))
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
            .padding(.horizontal, 6)
            .frame(minWidth: 44, minHeight: 28)
            .background(tint.opacity(0.1), in: Capsule())
            .frame(minHeight: 44)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
    }

    var body: some View {
        let _ = surfaceSchema
        let _ = accentPalette
        if waitingCount > 0 || showsAgents {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    if waitingCount > 0 {
                        Button(action: onTapWaiting) {
                            HStack(spacing: 6) {
                                Circle()
                                    .fill(Theme.caution)
                                    .frame(width: 7, height: 7)
                                Text("\(waitingCount) waiting for you")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(Theme.ink)
                                    .lineLimit(1)
                            }
                            .padding(.horizontal, 11)
                            .padding(.vertical, 6)
                            .background(Theme.surfaceFill, in: Capsule())
                            .overlay(Capsule().strokeBorder(Theme.caution.opacity(0.38), lineWidth: Theme.hairlineWidth))
                            .contentShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("\(waitingCount) approvals waiting for you")
                        .accessibilityIdentifier("supervisor-pulse-approvals")
                    }

                    if showsAgents {
                        Button(action: onTapAgents) {
                            HStack(spacing: 6) {
                                Image(systemName: "record.circle")
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(workingAgentsCount > 0 ? Theme.live : Theme.muted)
                                Text(agentLabel)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(Theme.ink)
                                    .lineLimit(1)
                            }
                            .padding(.horizontal, 11)
                            .padding(.vertical, 6)
                            .background(Theme.surfaceFill, in: Capsule())
                            .overlay(Capsule().strokeBorder(Theme.live.opacity(0.38), lineWidth: Theme.hairlineWidth))
                            .contentShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(agentLabel)
                        .accessibilityIdentifier("supervisor-pulse-agents")
                    }
                }
                .padding(.horizontal, 14)
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("supervisor-chat-pulse-bar")
        }
    }
}

// MARK: - Pending Approvals Pulse Sheet

struct PendingApprovalsPulseSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.themeSurfaceSchema) private var surfaceSchema
    @Environment(\.themeAccentPalette) private var accentPalette

    let items: [PendingApprovalPulseItem]
    let onApproveAll: () -> Void
    let onCancelAll: () -> Void
    let onApprove: (PendingApprovalPulseItem) -> Void
    let onCancel: (PendingApprovalPulseItem) -> Void
    let onJump: (PendingApprovalPulseItem) -> Void

    var body: some View {
        let _ = surfaceSchema
        let _ = accentPalette
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if items.isEmpty {
                        VStack(spacing: 8) {
                            Image(systemName: "checkmark.circle")
                                .font(.title2)
                                .foregroundStyle(Theme.live)
                            Text("All caught up")
                                .font(.headline)
                                .foregroundStyle(Theme.ink)
                            Text("No unresponded approvals remain in this chat.")
                                .font(Theme.Typography.secondary)
                                .foregroundStyle(Theme.muted)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 36)
                    } else {
                        if items.count > 1 {
                            HStack(spacing: 8) {
                                Button {
                                    onApproveAll()
                                    dismiss()
                                } label: {
                                    Label("Approve all (\(items.count))", systemImage: "checkmark.circle.fill")
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(Theme.onAccent)
                                        .frame(maxWidth: .infinity)
                                        .padding(.vertical, 10)
                                        .background(Theme.live, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("pulse-sheet-approve-all")

                                Button {
                                    onCancelAll()
                                    dismiss()
                                } label: {
                                    Text("Cancel all")
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(Theme.ink)
                                        .padding(.horizontal, 14)
                                        .padding(.vertical, 10)
                                        .background(Theme.surfaceFill, in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
                                        .overlay(
                                            RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous)
                                                .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                                        )
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("pulse-sheet-cancel-all")
                            }
                        }

                        ForEach(items) { item in
                            VStack(alignment: .leading, spacing: 10) {
                                HStack(alignment: .firstTextBaseline, spacing: 8) {
                                    Text("yes \(item.code)")
                                        .font(Theme.Typography.dataMono.weight(.semibold))
                                        .foregroundStyle(Theme.caution)
                                        .padding(.horizontal, 7)
                                        .padding(.vertical, 3)
                                        .background(Theme.caution.opacity(0.14), in: RoundedRectangle(cornerRadius: 6, style: .continuous))

                                    Text(item.label ?? "Pending approval")
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(Theme.ink)
                                        .lineLimit(2)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                }

                                HStack(spacing: 8) {
                                    Button {
                                        onApprove(item)
                                        if items.count <= 1 { dismiss() }
                                    } label: {
                                        Text("Approve \(item.code)")
                                            .font(.caption.weight(.semibold))
                                            .foregroundStyle(Theme.onAccent)
                                            .padding(.horizontal, 12)
                                            .padding(.vertical, 7)
                                            .background(Theme.live, in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityIdentifier("pulse-sheet-approve-\(item.code)")

                                    Button {
                                        dismiss()
                                        onJump(item)
                                    } label: {
                                        Text("Jump")
                                            .font(.caption.weight(.medium))
                                            .foregroundStyle(Theme.ink)
                                            .padding(.horizontal, 11)
                                            .padding(.vertical, 7)
                                            .background(Theme.surfaceFill, in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
                                            .overlay(
                                                RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                                                    .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                                            )
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityIdentifier("pulse-sheet-jump-\(item.code)")

                                    Spacer(minLength: 0)

                                    Button {
                                        onCancel(item)
                                        if items.count <= 1 { dismiss() }
                                    } label: {
                                        Text("Cancel")
                                            .font(.caption.weight(.medium))
                                            .foregroundStyle(Theme.muted)
                                            .padding(.horizontal, 11)
                                            .padding(.vertical, 7)
                                            .background(Theme.surfaceFill, in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
                                            .overlay(
                                                RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                                                    .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
                                            )
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityIdentifier("pulse-sheet-cancel-\(item.code)")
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
                }
                .padding(Theme.gutter)
            }
            .background(Theme.canvas)
            .navigationTitle("Waiting for You")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

// MARK: - Dispatched Agents Pulse Sheet

struct DispatchedAgentsPulseSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.themeSurfaceSchema) private var surfaceSchema
    @Environment(\.themeAccentPalette) private var accentPalette

    let entries: [DispatchedAgentEntry]
    let liveThreads: [FleetThread]
    let hierarchy: FleetHierarchyResponse?
    let onOpen: (FleetThread) -> Void
    let onReply: (DispatchedAgentRef) -> Void

    private var sortedPresentations: [DispatchedAgentPresentation] {
        entries
            .map { entry in
                DispatchedAgentPresentation.resolve(
                    ref: entry.ref,
                    threads: liveThreads,
                    hierarchy: hierarchy
                )
            }
            .sorted { lhs, rhs in
                if lhs.status.sortRank != rhs.status.sortRank {
                    return lhs.status.sortRank < rhs.status.sortRank
                }
                return lhs.title.localizedCaseInsensitiveCompare(rhs.title) == .orderedAscending
            }
    }

    var body: some View {
        let _ = surfaceSchema
        let _ = accentPalette
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 8) {
                    if sortedPresentations.isEmpty {
                        VStack(spacing: 8) {
                            Image(systemName: "terminal")
                                .font(.title2)
                                .foregroundStyle(Theme.muted)
                            Text("No agents dispatched yet")
                                .font(.headline)
                                .foregroundStyle(Theme.ink)
                            Text("Agents started or nudged from this Supervisor chat will appear here.")
                                .font(Theme.Typography.secondary)
                                .foregroundStyle(Theme.muted)
                                .multilineTextAlignment(.center)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 36)
                    } else {
                        ForEach(sortedPresentations, id: \.ref.threadKey) { presentation in
                            DispatchedAgentCardRow(
                                presentation: presentation,
                                onOpen: {
                                    let thread = SupervisorChatPulseParser.resolveThread(
                                        for: presentation.ref,
                                        in: liveThreads,
                                        hierarchy: hierarchy
                                    )
                                    dismiss()
                                    onOpen(thread)
                                },
                                onReply: {
                                    dismiss()
                                    onReply(presentation.ref)
                                }
                            )
                        }
                    }
                }
                .padding(Theme.gutter)
            }
            .background(Theme.canvas)
            .navigationTitle("Agents in This Chat")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

// MARK: - Standalone Replying-To Agent Chip

/// Used when `ChatConversationView` is hosted outside `SupervisorView` and the
/// owner taps Reply on an inline Live Agent Card.
struct StandaloneAgentReplyChip: View {
    @Environment(\.themeSurfaceSchema) private var surfaceSchema
    @Environment(\.themeAccentPalette) private var accentPalette

    let agentTitle: String
    let onClear: () -> Void

    var body: some View {
        let _ = surfaceSchema
        let _ = accentPalette
        HStack(spacing: 6) {
            Image(systemName: "arrowshape.turn.up.left.fill")
                .font(.caption2)
                .foregroundStyle(Theme.live)
                .accessibilityHidden(true)
            Text("Replying to \(agentTitle)")
                .font(Theme.Typography.caption.weight(.medium))
                .foregroundStyle(Theme.ink)
                .lineLimit(1)
                .truncationMode(.tail)
            Spacer(minLength: 0)
            Button(action: onClear) {
                Image(systemName: "xmark.circle.fill")
                    .font(.footnote)
                    .foregroundStyle(Theme.muted)
                    .frame(width: 32, height: 32)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Clear reply target")
            .accessibilityIdentifier("standalone-agent-reply-clear")
        }
        .padding(.leading, 10)
        .padding(.trailing, 4)
        .frame(minHeight: 34)
        .background(Theme.surfaceFill, in: RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.pillRadius, style: .continuous)
                .strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth)
        )
        .padding(.horizontal, 14)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("standalone-agent-reply-chip")
    }
}
