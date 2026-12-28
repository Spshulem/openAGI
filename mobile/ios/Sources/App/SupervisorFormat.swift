import Foundation
import SupervisorChannelsKit

// Everything the Supervisor screen decides about words and order, kept pure
// so it can be pinned by tests: health order, thread names, state labels in
// plain words, PR chips and links, and what a delivery result says. Mirrors
// Android's SupervisorFormat.kt word for word, which follows the /fleet web
// page (src/fleet/page.js), so the phones and the dashboard describe the
// same thread the same way.
enum SupervisorFormat {
    static func answerOptions(_ question: FleetQuestion) -> [String] {
        question.options.filter {
            let option = $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return !option.isEmpty && !["dismiss", "open thread", "opened"].contains(option)
        }
    }

    static func threadKeys(_ question: FleetQuestion) -> [String] {
        var seen = Set<String>()
        return ([question.threadKey].compactMap { $0 } + (question.threadKeys ?? []))
            .filter { !$0.isEmpty && seen.insert($0).inserted }
    }

    static let starters = ["What's running?", "What needs me?", "Which threads are red?"]

    // Worst first: what needs a person, then what needs a look, then what is
    // fine, then what is out of scope. Within a colour, most recent first.
    static let healthOrder: [FleetHealth] = [.red, .yellow, .green, .gray]

    static func sorted(_ threads: [FleetThread]) -> [FleetThread] {
        threads.sorted { lhs, rhs in
            let left = healthOrder.firstIndex(of: FleetHealth.of(lhs)) ?? healthOrder.count
            let right = healthOrder.firstIndex(of: FleetHealth.of(rhs)) ?? healthOrder.count
            if left != right { return left < right }
            let leftAt = lhs.lastActivityAt ?? .distantPast
            let rightAt = rhs.lastActivityAt ?? .distantPast
            if leftAt != rightAt { return leftAt > rightAt }
            return name(lhs).lowercased() < name(rhs).lowercased()
        }
    }

    // "3 red · 5 yellow · 12 green", zero counts left out.
    static func summary(_ threads: [FleetThread]) -> String {
        var counts: [FleetHealth: Int] = [:]
        for thread in threads { counts[FleetHealth.of(thread), default: 0] += 1 }
        return healthOrder.compactMap { health in counts[health].map { "\($0) \(health.rawValue)" } }
            .joined(separator: " · ")
    }

    static func healthLabel(_ health: FleetHealth) -> String {
        switch health {
        case .red: return "Red"
        case .yellow: return "Yellow"
        case .green: return "Green"
        case .gray: return "Gray"
        }
    }

    static func cleanWorkspace(_ workspace: String?) -> String? {
        guard let ws = nonBlank(workspace)?.trimmingCharacters(in: .whitespacesAndNewlines) else { return nil }
        if ws.range(of: #"^wks_[0-9a-f]+$"#, options: [.regularExpression, .caseInsensitive]) != nil {
            return nil
        }
        return ws
    }

    static func formatOpaqueKey(_ key: String) -> String {
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let colon = trimmed.firstIndex(of: ":") else { return trimmed }
        let prefix = String(trimmed[..<colon]).lowercased()
        guard ["paseo", "codex", "claude", "conductor", "antigravity"].contains(prefix) else { return trimmed }
        let rest = String(trimmed[trimmed.index(after: colon)...])
        guard rest.count >= 8 else { return trimmed }
        let rawId: String
        if prefix == "paseo", let dot = rest.firstIndex(of: "."), dot < rest.index(before: rest.endIndex) {
            rawId = String(rest[rest.index(after: dot)...])
        } else {
            rawId = rest
        }
        let providerLabel = prefix == "antigravity" ? "Antigravity" : capitalizedFirst(prefix)
        return "\(providerLabel) session · \(rawId.prefix(8))"
    }

    static func name(_ thread: FleetThread) -> String {
        if let workspace = cleanWorkspace(thread.workspace) { return workspace }
        if let title = nonBlank(thread.title) { return title }
        if let key = nonBlank(thread.key) { return formatOpaqueKey(key) }
        return "Untitled thread"
    }

    static func statusBadge(thread: FleetThread, card: SupervisorCard? = nil) -> (health: FleetHealth, label: String) {
        let ciRaw = card?.ciState ?? card?.prContext?.ciState ?? thread.pr?.ci?.state
        let ci = ciRaw.flatMap { ciLabel(FleetCI(state: $0)) }
        if card?.kind == "ci_failed" || (card != nil && ["FAILURE", "ERROR"].contains(ciRaw?.uppercased() ?? "")) {
            return (.red, [card?.kindLabel ?? "CI Failed", ci].compactMap { $0 }.joined(separator: " · "))
        }
        if card?.kind == "merge_ready" || card?.kind == "pr_ready" {
            return (.green, [card?.kindLabel ?? "PR Ready", ci].compactMap { $0 }.joined(separator: " · "))
        }
        if let card, card.needsYou, card.kind != "completed" {
            return (.yellow, "Needs you")
        }
        if let state = nonBlank(thread.state) {
            let rawHealth = FleetHealth.of(thread)
            let health = (rawHealth == .gray && card != nil) ? .yellow : rawHealth
            return (health, "\(healthLabel(health)) · \(stateLabel(state))")
        }
        if ["FAILURE", "ERROR"].contains(ciRaw?.uppercased() ?? "") {
            return (.red, [card?.kindLabel ?? "CI Failed", ci].compactMap { $0 }.joined(separator: " · "))
        }
        if let kindLabel = nonBlank(card?.kindLabel) {
            return (.yellow, [kindLabel, ci].compactMap { $0 }.joined(separator: " · "))
        }
        if let ci {
            return (.yellow, ci)
        }
        return (.gray, "Saved session")
    }

    static func diffStatLine(_ prContext: SupervisorPRContext?) -> String? {
        guard let prContext else { return nil }
        var parts: [String] = []
        if let add = prContext.additions, let del = prContext.deletions {
            parts.append("+\(add) / -\(del)")
        }
        if let files = prContext.changedFiles, files > 0 {
            parts.append("\(files) \(files == 1 ? "file" : "files")")
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    static func stateLabel(_ state: String?) -> String {
        switch state {
        case "needs-human": return "Needs you"
        case "ready-needs-human": return "Ready, needs a human"
        case "asked-in-scope": return "Asked, in scope"
        case "pr-not-ready": return "PR not ready"
        case "infra-blocked": return "Infra blocked"
        case "local-verify": return "Verifying on laptop"
        case "waiting-ci": return "Waiting on CI"
        case "running": return "Running"
        case "idle-no-pr": return "Idle, no PR"
        case "done": return "Done"
        case "excluded": return "Out of scope"
        case nil, "": return "Unknown"
        case let other?: return capitalizedFirst(other.replacingOccurrences(of: "-", with: " "))
        }
    }

    // "Scanned 3m ago · Auto-scan on" -- the header's one line of freshness.
    static func scanLine(lastTickAt: Date?, autoScan: Bool, now: Date) -> String {
        let scanned: String
        if let lastTickAt {
            let minutes = Int(now.timeIntervalSince(lastTickAt) / 60)
            scanned = minutes <= 0 ? "Scanned just now" : "Scanned \(RelativeTime.compact(minutes: minutes)) ago"
        } else {
            scanned = "Not scanned yet"
        }
        return scanned + (autoScan ? " · Auto-scan on" : " · Auto-scan off")
    }

    // At most one warning: a failed last scan outranks sources that could
    // not be read, since it means nothing on screen is current. Next, the
    // hub's freshness banner: which sources are paused, offline or failing,
    // why, their last good check and next try (at most three lines).
    // Optional "workbench" scan noise is filtered out so unpaired desktop
    // workbench probes don't alarm mobile users.
    static func warning(_ state: FleetState) -> String? {
        if let error = state.lastErrorText { return "Last scan failed: \(error)" }
        if let health = state.freshness?.health {
            return health.stoppedScanning
                ? (health.stoppedHeadline ?? "List may be out of date")
                : nil
        }
        if let banner = state.freshness?.banner {
            var seenSources = Set<String>()
            let nonWorkbenchLines = banner.lines
                .filter { !$0.lowercased().contains("workbench") }
                .filter { line in
                    // Older hubs could repeat one host/source with different
                    // detail text. The source name before the first colon is
                    // the stable identity; show one current line per source.
                    let key = line.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
                        .first.map(String.init) ?? line
                    return seenSources.insert(key).inserted
                }
            if !banner.lines.isEmpty && nonWorkbenchLines.isEmpty {
                // Banner was solely about optional workbench — stay silent.
            } else if banner.lines.isEmpty && banner.headline.lowercased().contains("workbench") {
                // Headline-only workbench banner — stay silent.
            } else {
                return ([banner.headline] + nonWorkbenchLines.prefix(3)).joined(separator: "\n")
            }
        }
        let failed = ((state.snapshot?.sourceErrorTexts.keys).map(Array.init) ?? [])
            .filter { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() != "workbench" }
        guard !failed.isEmpty else { return nil }
        return "Couldn't read " + failed.sorted().joined(separator: ", ") + " on the last scan."
    }

    static func modeLabel(_ mode: FleetMode) -> String {
        switch mode {
        case .observe: return "Observe"
        case .propose: return "Propose"
        case .auto: return "Auto"
        }
    }

    static func modeHint(_ mode: String?) -> String? {
        switch mode.flatMap(FleetMode.init(rawValue:)) {
        case .observe?: return "Watching only. Sends nothing."
        case .propose?: return "Plans nudges. You tap Send."
        case .auto?: return "Sends nudges on its own, a few per scan."
        case nil: return nil
        }
    }

    // "owner/repo#123" -> "#123"; anything else is shown as it came.
    static func prNumber(_ ref: String?) -> String? {
        guard let ref = nonBlank(ref) else { return nil }
        if let match = prRefParts(ref) { return "#" + match.number }
        return ref
    }

    static func ciLabel(_ ci: FleetCI?) -> String? {
        guard let state = nonBlank(ci?.state) else { return nil }
        switch state.uppercased() {
        case "SUCCESS": return "CI passing"
        case "FAILURE", "ERROR": return "CI failing"
        case "PENDING", "EXPECTED": return "CI running"
        default: return "CI " + state.lowercased()
        }
    }

    static func ciFailing(_ ci: FleetCI?) -> Bool {
        guard let ci else { return false }
        return ["FAILURE", "ERROR"].contains(ci.state?.uppercased() ?? "") || !ci.failing.isEmpty
    }

    // "#123 · CI failing" -- the chip on a thread row.
    static func prChip(_ pr: FleetPR?) -> String? {
        guard let number = prNumber(pr?.ref) else { return nil }
        return [number, ciLabel(pr?.ci)].compactMap { $0 }.joined(separator: " · ")
    }

    // Only a GitHub pull request URL opens; otherwise one is built from the
    // ref, and anything else stays text -- the same rule as the web page.
    static func prURL(_ pr: FleetPR?) -> URL? {
        if let url = pr?.url, url.range(of: #"^https://github\.com/[\w.-]+/[\w.-]+/pull/\d+$"#, options: .regularExpression) != nil {
            return URL(string: url)
        }
        guard let ref = pr?.ref, let parts = prRefParts(ref) else { return nil }
        return URL(string: "https://github.com/\(parts.repo)/pull/\(parts.number)")
    }

    // Proposed nudges waiting on Send that concern this thread.
    static func proposed(for thread: FleetThread, in actions: [FleetAction]) -> [FleetAction] {
        actions.filter { $0.status == "proposed" && ($0.threadKey == thread.key || $0.targetKey == thread.key) }
    }

    struct Note: Equatable {
        let text: String
        let isAlert: Bool

        var headline: String {
            guard isAlert else { return text }
            if text.localizedCaseInsensitiveContains("has not passed") {
                return "A required check hasn’t passed"
            }
            return text
        }

        var pullRequestURL: URL? {
            guard let range = text.range(of: #"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+#\d+"#, options: .regularExpression) else { return nil }
            return GitHubPRLink.url(fromRef: String(text[range]))
        }
    }

    // What happened to an answer or a sent nudge, in one line.
    // The hub's outcome for an answer or reply, or nil (an older hub).
    static func outcomeNote(_ outcome: String?, detail rawDetail: String?) -> Note? {
        let detail = nonBlank(rawDetail?.trimmingCharacters(in: .whitespacesAndNewlines))
        switch outcome {
        case "delivered": return Note(text: "Sent to the agent.", isAlert: false)
        // The hub says why it waits (a running turn, the Mac unable to type).
        case "queued": return Note(text: detail ?? "Queued. It goes to the agent as soon as it can take it.", isAlert: false)
        case "ambiguous":
            return Note(text: "May have reached the agent; not confirmed yet. Not sent again: check the chat before answering again.", isAlert: true)
        case "refused": return Note(text: "Not sent: " + (detail ?? "refused"), isAlert: true)
        default: return nil
        }
    }

    static func deliveryNote(_ delivery: FleetDelivery?, fallback: String) -> Note {
        // Held behind a permission prompt: the hub keeps it and sends it by
        // itself once the prompt is answered. Not a failure, but only when
        // the hub did queue it: blocked (it could not), failed or refused is
        // still a failure, and the owner's text must not be cleared.
        if delivery?.permissionRequired == true, !["blocked", "failed"].contains(delivery?.status ?? ""), delivery?.outcome != "refused" {
            return Note(text: "Held: waiting on a permission prompt in the agent's chat. It goes out by itself once that is answered.", isAlert: false)
        }
        if let note = outcomeNote(delivery?.outcome, detail: delivery?.detail) { return note }
        let detail = nonBlank(delivery?.detail?.trimmingCharacters(in: .whitespacesAndNewlines))
        switch delivery?.status {
        case "sent": return Note(text: "Sent to the agent.", isAlert: false)
        case "dry-run": return Note(text: "Saved. Dry run, nothing sent.", isAlert: false)
        case "blocked": return Note(text: "Not sent. Couldn't reach the agent" + (detail.map { ": \($0)" } ?? "."), isAlert: true)
        case "failed": return Note(text: "Saved. Send failed" + (detail.map { ": \($0)" } ?? "."), isAlert: true)
        default: return Note(text: fallback, isAlert: false)
        }
    }

    static func errorKindLabel(_ kind: String?) -> String {
        switch kind {
        case "session-limit": return "Session limit"
        case "model-limit": return "Model limit"
        case "usage-limit": return "Usage limit"
        case "overloaded": return "Provider overloaded"
        case "network": return "Network error"
        case "lb": return "Load balancer error"
        case "logged-out": return "Logged out"
        case "disk-full": return "Disk full"
        case nil, "": return "Error"
        case let other?: return capitalizedFirst(other.replacingOccurrences(of: "-", with: " "))
        }
    }

    // True only when a 503 payload explicitly says the fleet supervisor or
    // agent host is disabled — never for transient 503s like remote node
    // offline, model capacity/overload, or upstream timeouts.
    static func isSupervisorDisabledMessage(_ message: String?) -> Bool {
        guard let clean = nonBlank(message)?.lowercased() else { return false }
        return clean.contains("fleet supervisor is not available")
            || clean.contains("fleet supervisor disabled")
            || clean.contains("agent-host-disabled")
            || clean.contains("agent host disabled")
    }

    // "Needs you" wording when the daemon can't serve these routes. Only a
    // 404 or an explicit supervisor-disabled 503 means Supervisor isn't
    // running; other 503s surface their real server reason with retry guidance.
    static func errorCopy(_ error: DaemonError) -> (headline: String, detail: String) {
        switch error {
        case .notFound, .agentHostDisabled:
            return ("Supervisor isn't running on this daemon.", "Turn it on from the dashboard on your main, then pull to refresh.")
        case .server(503, let message):
            if isSupervisorDisabledMessage(message) {
                return ("Supervisor isn't running on this daemon.", "Turn it on from the dashboard on your main, then pull to refresh.")
            }
            if let clean = nonBlank(message) {
                let lower = clean.lowercased()
                if lower.contains("remote_node_offline") || lower.contains("remote node dispatch") {
                    return ("Remote coding host is offline or unreachable.", "\(clean) Check that the host is online, then tap Retry.")
                }
                if lower.contains("overloaded") || lower.contains("at capacity") || lower.contains("503") {
                    return ("Service is temporarily overloaded.", "\(clean) Tap Retry in a moment.")
                }
                if lower.contains("unreachable") {
                    return ("Host is temporarily unreachable.", "\(clean) Check connectivity and tap Retry.")
                }
                return (clean, "This service is temporarily unavailable. Tap Retry to try again.")
            }
            return ("Service is temporarily unavailable (HTTP 503).", "The host or upstream service may be busy or restarting. Tap Retry in a moment.")
        case .server(let code, let message):
            if let clean = nonBlank(message) {
                return (clean, "Server returned HTTP \(code). Tap Retry to try again.")
            }
            return ("Server returned HTTP \(code).", "Check your OpenAGI server and tap Retry.")
        case .unauthorized:
            return ("Supervisor isn't open to this phone.", "Update OpenAGI on your main. If the other tabs fail too, re-pair in Settings.")
        case .conflict:
            return ("Already answered or changed. Nothing was sent.", "It was answered, resolved or replaced before this went out. Review the current decision.")
        case .invalidThreadKey:
            return ("Can't open this thread.", "This thread identifier isn't recognized. Refresh Supervisor and try again.")
        case .mainConnection(let issue):
            return ("Main connection needs attention.", issue.message)
        default:
            return ("Can't reach OpenAGI.", "Check your connection and pull to refresh.")
        }
    }

    static func isUnavailable(_ error: DaemonError) -> Bool {
        switch error {
        case .notFound, .agentHostDisabled:
            return true
        case .server(503, let message):
            return isSupervisorDisabledMessage(message)
        default:
            return false
        }
    }

    static func isTimeout(_ error: DaemonError) -> Bool {
        if case .transport(let underlying) = error, (underlying as? URLError)?.code == .timedOut { return true }
        return false
    }

    // Why an answer or a Send did not go through. A timeout is not a
    // failure: the relay may still be delivering it. On a question or a
    // nudge, 404 (no longer open) and 409 (closed elsewhere while this ran)
    // mean the same thing to a person.
    static func failureNote(_ error: DaemonError) -> Note {
        if isTimeout(error) {
            return Note(text: "No word from the agent yet. Pull to refresh to see if it went through.", isAlert: false)
        }
        if error == .conflict || error == .notFound {
            return Note(text: errorCopy(.conflict).headline, isAlert: false)
        }
        if error == .invalidThreadKey {
            return Note(text: "Can't open this thread.", isAlert: true)
        }
        return Note(text: errorCopy(error).headline, isAlert: true)
    }

    // "3:40 PM" today, "Sep 28, 3:40 PM" otherwise.
    static func clockTime(_ date: Date, now: Date = Date(), calendar: Calendar = .current) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = calendar.timeZone
        formatter.dateFormat = calendar.isDate(date, inSameDayAs: now) ? "h:mm a" : "MMM d, h:mm a"
        return formatter.string(from: date)
    }

    static func agoPhrase(_ date: Date, now: Date = Date()) -> String {
        let minutes = Int(now.timeIntervalSince(date) / 60)
        return minutes <= 0 ? "just now" : RelativeTime.compact(minutes: minutes) + " ago"
    }

    static func isVisibleCard(_ card: SupervisorCard) -> Bool {
        !card.id.isEmpty && card.isVisibleCompiledDecision
    }

    static func isVisibleQuestion(_ question: FleetQuestion) -> Bool {
        !question.id.isEmpty
            && SupervisorAttentionCounting.isVisibleCompiledCard(status: question.compiledDecision?.status, needsYou: question.needsYou)
            && (question.compiledDecision?.isVisibleInInbox ?? true)
    }

    // Duet card deck: uses the daemon's enriched `cards` when present, or
    // synthesizes equivalent cards from `questions` + `snapshot.threads` when
    // connected to an older daemon or UI test fixture.
    static func resolvedCards(_ state: FleetState) -> [SupervisorCard] {
        let cards = state.cards.filter(isVisibleCard)
        if !cards.isEmpty { return cards }
        var hiddenQuestionIDs = Set<String>()
        for card in state.cards where !isVisibleCard(card) {
            if let qid = nonBlank(card.questionId) {
                hiddenQuestionIDs.insert(qid)
            } else if card.id.hasPrefix("question:") {
                let stripped = String(card.id.dropFirst("question:".count))
                if !stripped.isEmpty { hiddenQuestionIDs.insert(stripped) }
            }
        }
        let threads = state.snapshot?.threads ?? []
        return state.questions
            .filter { isVisibleQuestion($0) && !hiddenQuestionIDs.contains($0.id) }
            .map { synthesizeCard(from: $0, threads: threads) }
    }

    // Unified Inbox / Needs You feed: merges all actionable `state.cards` PLUS
    // every remaining actionable `state.questions` entry (deduplicated by
    // `questionId` / `id`), sorted highest-priority and newest first so Inbox
    // never truncates the full Needs You count.
    static func allActionableCards(_ state: FleetState) -> [SupervisorCard] {
        let actionableCards = state.cards.filter(isVisibleCard)
        var seenCardIDs = Set<String>()
        var seenQuestionIDs = Set<String>()
        var merged: [SupervisorCard] = []
        merged.reserveCapacity(actionableCards.count + state.questions.count)

        for card in state.cards where !isVisibleCard(card) {
            let syntheticQuestion = card.id.hasPrefix("question:") ? String(card.id.dropFirst("question:".count)) : nil
            if let qid = nonBlank(card.questionId) ?? nonBlank(syntheticQuestion) {
                seenQuestionIDs.insert(qid)
            }
        }

        for card in actionableCards {
            guard seenCardIDs.insert(card.id).inserted else { continue }
            let syntheticQuestion = card.id.hasPrefix("question:") ? String(card.id.dropFirst("question:".count)) : nil
            if let qid = nonBlank(card.questionId) ?? nonBlank(syntheticQuestion),
               !seenQuestionIDs.insert(qid).inserted { continue }
            merged.append(card)
        }

        let threads = state.snapshot?.threads ?? []
        for question in state.questions {
            guard isVisibleQuestion(question) else {
                continue
            }
            let syntheticID = "question:\(question.id)"
            if seenQuestionIDs.contains(question.id)
                || seenCardIDs.contains(question.id)
                || seenCardIDs.contains(syntheticID) {
                continue
            }
            seenQuestionIDs.insert(question.id)
            seenCardIDs.insert(syntheticID)
            merged.append(synthesizeCard(from: question, threads: threads))
        }

        return merged.sorted { lhs, rhs in
            let lhsPriority = actionablePriority(lhs)
            let rhsPriority = actionablePriority(rhs)
            if lhsPriority != rhsPriority { return lhsPriority < rhsPriority }
            let lhsDate = lhs.noticedAt ?? .distantPast
            let rhsDate = rhs.noticedAt ?? .distantPast
            if lhsDate != rhsDate { return lhsDate > rhsDate }
            return lhs.id < rhs.id
        }
    }

    private static func actionablePriority(_ card: SupervisorCard) -> Int {
        if card.risky || card.kind == "ci_failed" || card.blockingCount > 0 { return 0 }
        if card.kind == "merge_ready" || card.kind == "pr_ready" { return 1 }
        return 2
    }

    private static func synthesizeCard(from question: FleetQuestion, threads: [FleetThread]) -> SupervisorCard {
        let keys = threadKeys(question)
        let primaryKey = question.threadKey ?? keys.first
        let thread = primaryKey.flatMap { key in threads.first(where: { $0.key == key }) }
        let options = answerOptions(question)
        let isReady = question.kind == "ready"
        let primary: SupervisorCardAction? = if isReady {
            SupervisorCardAction(op: "merge", label: "Merge PR")
        } else if let first = options.first {
            SupervisorCardAction(op: "answer", label: capitalizedFirst(first), value: first)
        } else {
            nil
        }
        let cardID = "question:\(question.id)"
        let cardKind = isReady ? "merge_ready" : "agent_decision"
        let cardKindLabel = isReady ? "PR ready" : "Needs your decision"
        let fullCompiled: CompiledDecision? = {
            guard let compiled = question.compiledDecision else { return nil }
            let hasContent = !compiled.title.isEmpty || !compiled.ask.isEmpty || !compiled.situation.isEmpty
            return hasContent ? compiled : nil
        }()
        let cardHeadline = nonBlank(fullCompiled?.title)
            ?? nonBlank(question.decisionHeadline)
            ?? nonBlank(question.title)
            ?? thread.map(name)
            ?? "Needs review"
        let cardPRContext = thread?.pr.map { pr in
            SupervisorPRContext(
                ref: pr.ref,
                url: pr.url,
                title: pr.title,
                bodySummary: pr.bodySummary,
                additions: pr.additions,
                deletions: pr.deletions,
                changedFiles: pr.changedFiles,
                files: pr.files,
                ciState: pr.ci?.state
            )
        }
        return SupervisorCard(
            id: cardID,
            questionId: question.id,
            kind: cardKind,
            kindLabel: cardKindLabel,
            headline: cardHeadline,
            needsYou: question.needsYou,
            decisionHeadline: fullCompiled?.title ?? question.decisionHeadline,
            decisionFact: fullCompiled?.blocker ?? question.decisionFact,
            decisionSource: question.decisionSource,
            decisionAction: question.decisionAction,
            remainingItemIds: question.remainingItemIds,
            decisionItems: question.decisionItems,
            sessionTitle: nonBlank(thread?.title),
            summary: nonBlank(fullCompiled?.situation) ?? nonBlank(question.body),
            agentSummary: nonBlank(thread?.lastAgentText),
            threadKey: primaryKey,
            threadKeys: keys,
            repo: thread?.repo,
            branch: thread?.branch,
            workspace: cleanWorkspace(thread?.workspace),
            prRef: fullCompiled?.pr?.ref ?? question.prRef ?? thread?.pr?.ref,
            prUrl: fullCompiled?.pr?.url ?? thread?.pr?.url,
            ciState: fullCompiled?.pr?.ciState ?? thread?.pr?.ci?.state,
            noticedAt: question.createdAt,
            options: options,
            primaryAction: primary,
            secondaryAction: SupervisorCardAction(op: "defer", label: "Later"),
            prContext: cardPRContext,
            project: nonBlank(fullCompiled?.project) ?? nonBlank(thread?.project),
            compiledDecision: fullCompiled
        )
    }

    // Running, in CI and watched sessions: the hub's summary when it sent
    // one, otherwise counted from the snapshot. The toolbar pill and the
    // widgets share this so they never disagree.
    static func activeCounts(_ state: FleetState) -> (running: Int, waitingCi: Int, total: Int) {
        if let summary = state.activeSummary {
            return (summary.running, summary.waitingCi, summary.total)
        }
        let threads = (state.snapshot?.threads ?? []).filter { $0.state != "excluded" && $0.state != "done" }
        return (threads.filter { $0.state == "running" || $0.state == "local-verify" }.count,
                threads.filter { $0.state == "waiting-ci" }.count,
                threads.count)
    }

    // Compact toolbar pill: "2 running · 1 CI", "3 watched", or "0 active".
    static func activePill(_ state: FleetState) -> String {
        let (running, waitingCi, total) = activeCounts(state)
        var parts: [String] = []
        if running > 0 { parts.append("\(running) running") }
        if waitingCi > 0 { parts.append("\(waitingCi) CI") }
        if !parts.isEmpty { return parts.joined(separator: " · ") }
        return total > 0 ? "\(total) watched" : "0 active"
    }

    static func autonomyLine(_ autonomy: SupervisorAutonomy?) -> String? {
        guard let autonomy, autonomy.handledCount > 0 else { return nil }
        let noun = autonomy.handledCount == 1 ? "decision" : "decisions"
        return "Handled \(autonomy.handledCount) routine \(noun) · \(autonomy.autonomousPercent)% autonomous"
    }

    static let mergeOps: Set<String> = ["merge", "merge_and_deploy"]

    /// A card action OpenAGI refused, or answered in a form this app can't
    /// read. Its HTTP status and reason; "nothing was merged" for a merge
    /// only when the hub refused before acting.
    static func refusalNote(_ refusal: FleetCardActRefusal, op: String) -> Note {
        Note(text: refusal.message(merging: mergeOps.contains(op.lowercased())), isAlert: !refusal.isAlreadyHandled)
    }

    static func cardActNote(_ result: FleetCardActResult) -> Note {
        if result.partialFailure {
            let deliveredCount = result.groupedResults.filter(\.ok).count
            let failedTitles = result.failedTargets.map(\.title)
            if let copy = InboxPartialDeliveryCopy.format(deliveredCount: deliveredCount, failedTitles: failedTitles) {
                return Note(text: copy, isAlert: true)
            }
            return Note(text: nonBlank(result.message) ?? "Some threads did not receive your answer.", isAlert: true)
        }
        // A halted merge: "Nothing was merged" only when the hub's halt class
        // proves it (policy, refused, transient). "unknown" (GitHub could not
        // confirm, or saw it merged at another head) may have merged: the
        // hub's own words, with no such claim.
        if mergeOps.contains(result.kind ?? ""), !result.ok, result.outcome != "ambiguous", result.status != "unconfirmed" {
            let base = nonBlank(result.message) ?? "Merge halted. Check the PR on GitHub."
            let proven = ["policy", "refused", "transient"].contains(result.haltClass ?? "")
            guard proven, base.range(of: "nothing was merged", options: .caseInsensitive) == nil,
                  !base.lowercased().hasPrefix("not merged") else {
                return Note(text: base, isAlert: true)
            }
            return Note(text: base + (base.hasSuffix(".") ? "" : ".") + " Nothing was merged.", isAlert: true)
        }
        // Still running on the hub when it answered (or cut off by a hub
        // restart): its own words, which say it is not resent.
        if result.kind == "unconfirmed", let detail = nonBlank(result.message) {
            return Note(text: detail, isAlert: true)
        }
        if let note = outcomeNote(result.outcome, detail: result.delivery?.detail ?? result.message) { return note }
        let message = nonBlank(result.message)
        switch result.status {
        case "merged", "already_merged":
            return Note(text: message ?? "Merged pull request.", isAlert: false)
        case "watching_ci", "queued_when_green", "queued_auto_merge", "ci_pending_watch":
            return Note(text: message ?? "Watching CI — will ping when green.", isAlert: false)
        case "halted", "merge_blocked", "ci_failed", "sha_changed", "not_mergeable", "blocked", "closed", "confirmation_required":
            return Note(text: message ?? "Action halted safely — check PR or session status.", isAlert: true)
        case "archived_session":
            return Note(text: message ?? "Archived coding chat in Paseo.", isAlert: false)
        case "unarchived_session":
            return Note(text: message ?? "Restored coding chat in Paseo.", isAlert: false)
        case "snoozed":
            return Note(text: message ?? "Snoozed. It comes back later.", isAlert: false)
        case "deferred", "dismissed":
            return Note(text: message ?? "Dismissed notification.", isAlert: false)
        case "updated", "preference_saved", "reverted":
            return Note(text: message ?? "Preference updated.", isAlert: false)
        default:
            if !result.ok {
                return Note(text: message ?? "Action halted safely — check PR or session status.", isAlert: true)
            }
            return deliveryNote(result.delivery, fallback: message ?? "Sent to the agent.")
        }
    }

    static func fallbackSearchHits(_ threads: [FleetThread], query: String) -> [FleetSearchHit] {
        let lower = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !lower.isEmpty else { return [] }
        return threads.filter {
            ($0.title?.lowercased().contains(lower) ?? false)
                || ($0.workspace?.lowercased().contains(lower) ?? false)
                || ($0.repo?.lowercased().contains(lower) ?? false)
                || ($0.branch?.lowercased().contains(lower) ?? false)
                || ($0.pr?.ref?.lowercased().contains(lower) ?? false)
                || ($0.lastAgentText?.lowercased().contains(lower) ?? false)
        }.map { thread in
            FleetSearchHit(
                key: thread.key,
                title: thread.title,
                workspace: thread.workspace,
                repo: thread.repo,
                branch: thread.branch,
                state: thread.state,
                health: thread.health,
                snippet: nonBlank(thread.lastAgentText) ?? nonBlank(thread.reason),
                prRef: thread.pr?.ref,
                live: thread.live || thread.state == "running" || thread.state == "local-verify"
            )
        }
    }

    static func cadenceLabel(_ cadence: String) -> String {
        switch cadence {
        case "quiet_until_ready": return "Quiet until ready"
        case "detailed": return "Detailed updates"
        default: return "Balanced"
        }
    }

    static func mergePolicyLabel(_ policy: String) -> String {
        switch policy {
        case "admin_when_owner_approves": return "Admin merge if only review blocks (after tap)"
        case "queue_when_green": return "Queue merge when CI passes (after tap)"
        default: return "Confirm only when CI is green"
        }
    }

    private static func prRefParts(_ ref: String) -> (repo: String, number: String)? {
        guard ref.range(of: #"^[\w.-]+/[\w.-]+#\d+$"#, options: .regularExpression) != nil,
              let hash = ref.lastIndex(of: "#") else { return nil }
        return (String(ref[..<hash]), String(ref[ref.index(after: hash)...]))
    }

    private static func nonBlank(_ text: String?) -> String? {
        guard let text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return text
    }

    private static func capitalizedFirst(_ text: String) -> String {
        guard let first = text.first else { return text }
        return first.uppercased() + text.dropFirst()
    }

    /// Merges canonical `/coding/api/search` transcript hits (Antigravity, Codex,
    /// Claude, Conductor, Paseo, OpenCode) into `/fleet/api/search` results,
    /// deduplicating by thread key (`coding:<chatId>`) and chatId suffix so mobile
    /// search has full parity with desktop Command-K.
    static func mergeCodingSearchHits(
        _ codingHits: [CodingSearchHit],
        into fleetHits: [FleetSearchHit]
    ) -> [FleetSearchHit] {
        guard !codingHits.isEmpty else { return fleetHits }
        var out = fleetHits
        var seenKeys = Set(fleetHits.map { $0.key.lowercased() })
        var seenChatIDs = Set<String>()

        for hit in codingHits {
            let trimmedChatID = hit.chatId.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmedChatID.isEmpty, seenChatIDs.insert(trimmedChatID.lowercased()).inserted else { continue }
            let syntheticKey = "coding:\(trimmedChatID)"
            let lowerKey = syntheticKey.lowercased()
            let lowerChatID = trimmedChatID.lowercased()
            if seenKeys.contains(lowerKey)
                || seenKeys.contains(lowerChatID)
                || seenKeys.contains(where: { $0.hasSuffix(":" + lowerChatID) }) {
                continue
            }
            seenKeys.insert(lowerKey)
            let cleanedSnippet = hit.snippet
                .replacingOccurrences(of: "<mark>", with: "")
                .replacingOccurrences(of: "</mark>", with: "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let sourceDisplay = MobileSearchRanking.sourceBadge(forKey: trimmedChatID, sourceKind: hit.sourceKind)
                ?? (hit.sourceKind.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Imported" : hit.sourceKind.capitalized)
            let title = cleanedSnippet.isEmpty
                ? "Imported \(sourceDisplay) chat"
                : String(cleanedSnippet.prefix(72))
            out.append(FleetSearchHit(
                key: syntheticKey,
                title: title,
                workspace: sourceDisplay,
                repo: nil,
                branch: nil,
                state: hit.archived ? "archived" : "idle",
                health: nil,
                snippet: cleanedSnippet.isEmpty ? nil : cleanedSnippet,
                prRef: nil,
                score: nil,
                live: false
            ))
        }
        return out
    }
}

/// The two ways to put a decision card away. Later snoozes it and the hub
/// brings it back; it never asks first. Dismiss closes it for good and is
/// always confirmed. A "defer" never carries value "dismiss" from this app.
enum CardFollowUp {
    static let later = SupervisorCardAction(op: "defer", label: "Later")
    static let dismiss = SupervisorCardAction(op: "dismiss", label: "Dismiss", value: "dismiss", destructive: true)

    static func isDismiss(_ action: SupervisorCardAction) -> Bool {
        action.op.lowercased() == "dismiss"
    }

    static func isLater(_ action: SupervisorCardAction) -> Bool {
        action.op.lowercased() == "defer"
    }

    /// Completions and "open chat" cards are notices, not decisions: clearing
    /// one loses nothing, so their Done is not confirmed.
    static func isNotice(_ card: SupervisorCard) -> Bool {
        card.kind == "completed" || card.primaryAction?.op == "open_chat"
    }

    /// A preference prompt ("Ping less often?") is put away with its own
    /// secondary action ("Keep current", value keep:<id>), which the hub
    /// records. A generic dismiss is a no-op there and the card comes back.
    static func isPreference(_ card: SupervisorCard) -> Bool {
        card.kind == "preference" || card.id.hasPrefix("pref:")
    }

    /// The preference card's own "keep" action. Without one, a defer with no
    /// value lets the hub derive keep:<id>.
    static func keep(for card: SupervisorCard) -> SupervisorCardAction {
        card.secondaryAction ?? SupervisorCardAction(op: "defer", label: "Keep current")
    }
}
