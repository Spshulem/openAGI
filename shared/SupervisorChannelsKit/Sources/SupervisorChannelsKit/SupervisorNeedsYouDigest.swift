import Foundation

/// What counts as "Needs You", shared by the Mac and iPhone clients.
///
/// The hub marks every card and question with `needsYou`. FYIs, completions
/// without a verified owner blocker, and cards held for missing context come
/// through with `needsYou: false`: they stay addressable (Context, archive),
/// but they are not waiting on the owner. A missing flag means an older hub
/// and counts as actionable, the same default the decoders use.
///
/// Every badge, title count, and list in Needs You should go through this so
/// the sidebar number always equals the rows the owner can act on.
public enum SupervisorAttentionCounting {
    public static func isActionable(needsYou: Bool?) -> Bool {
        needsYou != false
    }

    /// Visibility gate for compiled/projected cards: `"enriching"` and `"auto_handled"`
    /// cards are never shown or counted in the owner-facing Inbox.
    public static func isVisibleCompiledCard(status: String?, needsYou: Bool?) -> Bool {
        if let normalizedStatus = status?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           normalizedStatus == "enriching" || normalizedStatus == "auto_handled" {
            return false
        }
        return isActionable(needsYou: needsYou)
    }

    /// Actionable decisions plus pending tool approvals: the one number the
    /// sidebar badge, window subtitle, toolbar pill, and Dock badge show.
    public static func needsYouTotal(needsYouFlags: [Bool?], pendingApprovals: Int) -> Int {
        needsYouFlags.filter(isActionable).count + max(0, pendingApprovals)
    }
}

/// A small, restrained marker for a Needs You row. Plain decisions carry no
/// badge at all: everything in the list is a decision, so saying so again on
/// every row is noise. A badge appears only when it changes what the owner
/// should do first.
public struct SupervisorNeedsYouBadge: Equatable, Sendable {
    public enum Tone: String, Equatable, Sendable {
        /// Informational (PR ready, approval): secondary text color.
        case neutral
        /// Needs a careful read (merge, deploy, delete, force-push).
        case caution
        /// Something is failing.
        case alert
    }

    public let text: String
    public let tone: Tone

    public init(text: String, tone: Tone) {
        self.text = text
        self.tone = tone
    }

    public static func make(kind: String?, risky: Bool, ciState: String?) -> SupervisorNeedsYouBadge? {
        let lowerKind = kind?.lowercased() ?? ""
        let ci = ciState?.uppercased() ?? ""
        if lowerKind == "ci_failed" || ci == "FAILURE" || ci == "ERROR" {
            return SupervisorNeedsYouBadge(text: "Checks failing", tone: .alert)
        }
        if lowerKind == "session-error" || lowerKind == "session_error" {
            return SupervisorNeedsYouBadge(text: "Session error", tone: .alert)
        }
        if risky {
            return SupervisorNeedsYouBadge(text: "Risky", tone: .caution)
        }
        if lowerKind == "merge_ready" || lowerKind == "pr_ready" || lowerKind == "ready" {
            return SupervisorNeedsYouBadge(text: "PR ready", tone: .neutral)
        }
        if lowerKind == "preference" {
            return SupervisorNeedsYouBadge(text: "Preference", tone: .neutral)
        }
        return nil
    }
}

/// One Needs You item, reduced to what a compact row needs (title plus one
/// line of why) and the ordered sections its detail surface shows.
///
/// Both clients feed it whatever their payload has; it drops empty and
/// repeated text so the same sentence never shows twice (the old cards
/// repeated the headline as the fact, the brief, and the agent context).
public struct SupervisorNeedsYouDigest: Equatable, Sendable {
    public enum SectionKind: String, CaseIterable, Equatable, Sendable {
        case goal
        case state
        case blocker
        case decision
        case recommendation
        case evidence

        public var title: String {
            switch self {
            case .goal: return "Goal"
            case .state: return "Situation"
            case .blocker: return "Why it needs you"
            case .decision: return "Decision"
            case .recommendation: return "Recommended"
            case .evidence: return "Evidence"
            }
        }
    }

    public struct Section: Identifiable, Equatable, Sendable {
        public let kind: SectionKind
        public let text: String
        /// Position in the digest: evidence can repeat, ids must not.
        public let ordinal: Int
        public var id: String { "\(kind.rawValue)-\(ordinal)" }
        public var title: String { kind.title }

        public init(kind: SectionKind, text: String, ordinal: Int = 0) {
            self.kind = kind
            self.text = text
            self.ordinal = ordinal
        }
    }

    public let title: String
    /// One plain line of why, for the row. Nil when nothing says more than
    /// the title already does.
    public let reason: String?
    /// Goal, where it stands, why it needs you, the decision, the
    /// recommendation, then evidence. Empty and repeated parts are dropped.
    public let sections: [Section]

    public static let reasonLimit = 160

    public init(
        headline: String,
        goal: String? = nil,
        state: String? = nil,
        blocker: String? = nil,
        decision: String? = nil,
        recommendation: String? = nil,
        evidence: [String?] = []
    ) {
        let cleanTitle = Self.clean(headline) ?? "Needs your decision"
        var seen: [String] = [Self.normalized(cleanTitle)]
        var out: [Section] = []

        func add(_ kind: SectionKind, _ raw: String?) {
            guard let text = Self.clean(raw) else { return }
            let norm = Self.normalized(text)
            guard !norm.isEmpty else { return }
            if seen.contains(where: { Self.repeats(norm, $0) }) { return }
            // If a later item is a fuller, less-truncated version of an earlier
            // item of the same kind (e.g. two Evidence excerpts cut at 180 vs
            // 240 chars), replace the shorter truncated one instead of showing both.
            if let existingIdx = out.firstIndex(where: {
                $0.kind == kind && Self.repeats(Self.normalized($0.text), norm)
            }) {
                let oldNorm = Self.normalized(out[existingIdx].text)
                if let sIdx = seen.firstIndex(of: oldNorm) {
                    seen[sIdx] = norm
                } else {
                    seen.append(norm)
                }
                out[existingIdx] = Section(kind: kind, text: text, ordinal: out[existingIdx].ordinal)
                return
            }
            seen.append(norm)
            out.append(Section(kind: kind, text: text, ordinal: out.count))
        }

        add(.goal, goal)
        add(.state, state)
        add(.blocker, blocker)
        add(.decision, decision)
        add(.recommendation, recommendation)
        for item in evidence { add(.evidence, item) }

        self.title = cleanTitle
        self.sections = out
        let why: [Section] = [.blocker, .decision, .state].compactMap { kind in out.first(where: { $0.kind == kind }) }
        self.reasonCandidates = why.map { Self.oneLine($0.text, limit: Self.reasonLimit) }.filter { !$0.isEmpty }
        self.reason = reasonCandidates.first
    }

    /// Constructs a digest directly from a compiled decision without generic fallback prose.
    public init(compiledDecision: CompiledDecision) {
        let headline = Self.clean(compiledDecision.title)
            ?? Self.clean(compiledDecision.ask)
            ?? ""

        let recLabel = Self.clean(compiledDecision.recommendation.label)
            ?? Self.clean(compiledDecision.recommendation.optionValue)
        let recRationale = Self.clean(compiledDecision.recommendation.rationale)
        let recommendationText: String?
        switch (recLabel, recRationale) {
        case let (label?, rationale?):
            if Self.repeats(Self.normalized(label), Self.normalized(rationale)) {
                recommendationText = rationale
            } else {
                recommendationText = "\(label) — \(rationale)"
            }
        case let (label?, nil):
            recommendationText = label
        case let (nil, rationale?):
            recommendationText = rationale
        case (nil, nil):
            recommendationText = nil
        }

        var evidenceItems: [String?] = []
        var seenURLs = Set<String>()
        if let pr = compiledDecision.pr {
            var prParts: [String] = []
            if !pr.ref.isEmpty {
                let fallbackRepo = pr.repo.isEmpty ? nil : pr.repo
                let explicitURL = pr.url.isEmpty ? nil : pr.url
                prParts.append(GitHubPRLink.markdown(
                    ref: pr.ref,
                    fallbackRepo: fallbackRepo,
                    explicitURL: explicitURL,
                    prefix: ""
                ))
            }
            if let prTitle = Self.clean(pr.title) {
                prParts.append(prTitle)
            }
            if let ci = Self.clean(pr.ciState) {
                prParts.append("CI: \(ci)")
            }
            if let review = Self.clean(pr.reviewDecision) {
                prParts.append("Review: \(review)")
            }
            if let unresolved = pr.unresolvedThreads, unresolved > 0 {
                prParts.append("\(unresolved) unresolved threads")
            }
            if !prParts.isEmpty {
                evidenceItems.append(prParts.joined(separator: " · "))
            }
            if let explicitPRURL = Self.clean(pr.url) {
                seenURLs.insert(explicitPRURL)
            }
            if let userStory = Self.clean(pr.userStory) {
                evidenceItems.append(userStory)
            }
            if let diffSummary = Self.clean(pr.diffSummary) {
                evidenceItems.append(diffSummary)
            }
        }

        for link in compiledDecision.links {
            guard let cleanURL = Self.clean(link.url),
                  TailscaleURLPolicy.isAllowedPreviewURLString(cleanURL),
                  seenURLs.insert(cleanURL).inserted else {
                continue
            }
            let cleanLabel = Self.clean(link.label)
            if let cleanLabel, cleanLabel != cleanURL {
                evidenceItems.append("[\(cleanLabel)](\(cleanURL))")
            } else {
                evidenceItems.append(cleanURL)
            }
        }

        for mediaItem in compiledDecision.media {
            guard let bestURL = Self.clean(mediaItem.previewUrl)
                ?? Self.clean(mediaItem.tailscaleUrl)
                ?? Self.clean(mediaItem.url),
                seenURLs.insert(bestURL).inserted else {
                continue
            }
            let cleanLabel = Self.clean(mediaItem.label)
            if let cleanLabel, cleanLabel != bestURL {
                evidenceItems.append("[\(cleanLabel)](\(bestURL))")
            } else {
                evidenceItems.append(bestURL)
            }
        }

        self.init(
            headline: headline,
            goal: compiledDecision.goal,
            state: compiledDecision.situation,
            blocker: compiledDecision.blocker,
            decision: compiledDecision.ask,
            recommendation: recommendationText,
            evidence: evidenceItems
        )
    }

    /// Returns a digest only if the compiled decision is visible in the owner-facing Inbox.
    public static func visibleDigest(for compiledDecision: CompiledDecision) -> SupervisorNeedsYouDigest? {
        guard compiledDecision.isVisibleInInbox else { return nil }
        return SupervisorNeedsYouDigest(compiledDecision: compiledDecision)
    }

    /// The row's why-line candidates, best first: why it needs you, the
    /// decision, where it stands.
    public let reasonCandidates: [String]

    /// One reason per row for a whole list. A reason that several rows share
    /// (a hub's generic "waiting for your answer") says nothing about any one
    /// of them, so such a row shows its own next candidate instead, when it
    /// has one that is not shared too.
    public static func rowReasons(for digests: [SupervisorNeedsYouDigest]) -> [String?] {
        guard digests.count > 2 else { return digests.map(\.reason) }
        var uses: [String: Int] = [:]
        for digest in digests {
            for candidate in Set(digest.reasonCandidates.map(normalized)) { uses[candidate, default: 0] += 1 }
        }
        return digests.map { digest in
            digest.reasonCandidates.first(where: { uses[normalized($0), default: 0] < 2 }) ?? digest.reason
        }
    }

    /// All sections of one kind, in order (evidence can have several).
    public func sections(_ kind: SectionKind) -> [Section] {
        sections.filter { $0.kind == kind }
    }

    // MARK: - Text helpers

    static func clean(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    /// Lowercased, whitespace-collapsed, without trailing punctuation: the
    /// form two texts are compared in.
    static func normalized(_ text: String) -> String {
        let collapsed = text
            .lowercased()
            .components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
        return collapsed.trimmingCharacters(in: CharacterSet(charactersIn: " .!?:;…"))
    }

    /// True when `text` adds nothing to `earlier`: the same words, or a
    /// fragment wholly contained in it.
    static func repeats(_ text: String, _ earlier: String) -> Bool {
        if text == earlier { return true }
        return text.count >= 12 && earlier.contains(text)
    }

    /// The first line, cut at a word boundary to `limit` characters.
    public static func oneLine(_ text: String, limit: Int) -> String {
        let firstLine = text
            .split(whereSeparator: \.isNewline)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .first(where: { !$0.isEmpty && !$0.allSatisfy { "#*-_>`".contains($0) } }) ?? ""
        let plain = firstLine
            .replacingOccurrences(of: "**", with: "")
            .replacingOccurrences(of: "__", with: "")
            .replacingOccurrences(of: "`", with: "")
            .trimmingCharacters(in: CharacterSet(charactersIn: "#>-* ").union(.whitespaces))
        guard plain.count > limit else { return plain }
        let cut = plain.prefix(limit)
        if let space = cut.lastIndex(of: " "), cut.distance(from: cut.startIndex, to: space) > limit / 2 {
            return String(cut[..<space]) + "…"
        }
        return String(cut) + "…"
    }
}

extension SupervisorNeedsYouDigest {
    /// The sections that say something new: one that repeats the headline or
    /// an earlier section (ignoring case, spacing and closing punctuation) is
    /// left out, so a decision reads each thing once.
    public static func distinct(_ sections: [Section], headline: String?) -> [Section] {
        func key(_ text: String) -> String {
            text.lowercased()
                .components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }.joined(separator: " ")
                .trimmingCharacters(in: CharacterSet(charactersIn: ".!?…:;, "))
        }
        var seen = Set<String>()
        if let headline { seen.insert(key(headline)) }
        return sections.filter { section in
            let k = key(section.text)
            return !k.isEmpty && seen.insert(k).inserted
        }
    }
}
