import SwiftUI
import SupervisorChannelsKit

enum SupervisorQuestionItems {
    /// Older hubs can return the same item twice, or an item with no id.
    /// Keep the first row so SwiftUI never receives duplicate identities.
    static func unique(_ items: [SupervisorQuestionItem]) -> [SupervisorQuestionItem] {
        var seen = Set<String>()
        return items.filter { item in
            let raw = item.itemId.trimmingCharacters(in: .whitespacesAndNewlines)
            let key = raw.isEmpty ? "index:\(item.index)" : raw
            return seen.insert(key).inserted
        }
    }
}

// Needs You asks that carry several independent questions (card.questionItems,
// src/fleet/decision-items.js). Each question is shown on its own: compactly
// on the deck card, in full on the decision screen and the Thread sheet, and
// one at a time in the walkthrough sheet ("Review N questions"). Answers are
// drafts on this phone until the owner sends them, and only the questions
// the owner answered or skipped are sent (`answer_items`). A recommendation
// is text: nothing is preselected, approved in bulk, or sent for the owner.
// Cards with a single question keep the decision contract (#391) unchanged.

// MARK: - Drafts

/// What the owner has picked or typed for one question, not yet sent.
struct QuestionItemDraft: Codable, Equatable, Sendable {
    var answer: String?
    var skip: Bool = false

    /// The answer as it would be sent: trimmed, nil when blank.
    var sendableAnswer: String? {
        guard let text = answer?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return nil }
        return text
    }

    var isEmpty: Bool { sendableAnswer == nil && !skip }
}

/// Drafts kept on this phone per question id and item id, so closing the
/// walkthrough and opening it again resumes where the owner left off.
struct QuestionItemsDraftStore {
    let defaults: UserDefaults

    init(defaults: UserDefaults) {
        self.defaults = defaults
    }

    /// The app's store. UI tests get their own domain, emptied once per
    /// launch, so a previous run's drafts never leak into the next.
    @MainActor static let shared: QuestionItemsDraftStore = {
        guard ProcessInfo.processInfo.arguments.contains("--ui-testing") else {
            return QuestionItemsDraftStore(defaults: .standard)
        }
        let suite = "openagi.uitest.question-items"
        UserDefaults().removePersistentDomain(forName: suite)
        return QuestionItemsDraftStore(defaults: UserDefaults(suiteName: suite) ?? .standard)
    }()

    static func key(questionID: String, itemID: String) -> String {
        "openagi.questionItems.\(questionID).item.\(itemID)"
    }

    static func pageKey(questionID: String) -> String {
        "openagi.questionItems.\(questionID).page"
    }

    func draft(questionID: String, itemID: String) -> QuestionItemDraft? {
        guard let data = defaults.data(forKey: Self.key(questionID: questionID, itemID: itemID)),
              let draft = try? JSONDecoder().decode(QuestionItemDraft.self, from: data),
              !draft.isEmpty else { return nil }
        return draft
    }

    func drafts(questionID: String, items: [SupervisorQuestionItem]) -> [String: QuestionItemDraft] {
        var out: [String: QuestionItemDraft] = [:]
        for item in items {
            if let draft = draft(questionID: questionID, itemID: item.itemId) { out[item.itemId] = draft }
        }
        return out
    }

    func save(_ draft: QuestionItemDraft?, questionID: String, itemID: String) {
        let key = Self.key(questionID: questionID, itemID: itemID)
        if let draft, !draft.isEmpty, let data = try? JSONEncoder().encode(draft) {
            defaults.set(data, forKey: key)
        } else {
            defaults.removeObject(forKey: key)
        }
    }

    func page(questionID: String) -> Int? {
        defaults.object(forKey: Self.pageKey(questionID: questionID)) as? Int
    }

    func savePage(_ page: Int, questionID: String) {
        defaults.set(page, forKey: Self.pageKey(questionID: questionID))
    }

    func clearAll(questionID: String, items: [SupervisorQuestionItem]) {
        for item in items { save(nil, questionID: questionID, itemID: item.itemId) }
        defaults.removeObject(forKey: Self.pageKey(questionID: questionID))
    }
}

// MARK: - Payload

/// What one `answer_items` request carries: each answered question with its
/// own answer, and the ids the owner chose to skip. Questions already sent
/// (queued or delivered) and questions without a draft are left out; there
/// is no group reply and no recommendation applied on the owner's behalf.
struct QuestionItemsPayload: Equatable {
    var answers: [SupervisorQuestionItemAnswer]
    var skip: [String]

    var isEmpty: Bool { answers.isEmpty && skip.isEmpty }

    static func build(items: [SupervisorQuestionItem], drafts: [String: QuestionItemDraft]) -> QuestionItemsPayload {
        var answers: [SupervisorQuestionItemAnswer] = []
        var skip: [String] = []
        for item in items where !item.state.isSent {
            guard let draft = drafts[item.itemId] else { continue }
            if let answer = draft.sendableAnswer {
                answers.append(SupervisorQuestionItemAnswer(itemId: item.itemId, answer: answer))
            } else if draft.skip && item.state.status != "skipped" {
                skip.append(item.itemId)
            }
        }
        return QuestionItemsPayload(answers: answers, skip: skip)
    }

    /// "Send 2 answers", "Send 2 answers, skip 1", "Skip 1 question".
    var sendLabel: String {
        func plural(_ n: Int, _ word: String) -> String { "\(n) \(word)\(n == 1 ? "" : "s")" }
        switch (answers.count, skip.count) {
        case (0, 0): return "Send answers"
        case (let n, 0): return "Send \(plural(n, "answer"))"
        case (0, let k): return "Skip \(plural(k, "question"))"
        case (let n, let k): return "Send \(plural(n, "answer")), skip \(k)"
        }
    }
}

// MARK: - State labels

/// How a question's state reads everywhere: what was sent and confirmed,
/// what is waiting, what failed (answer kept, retry offered), what was
/// skipped, and what is only a draft on this phone.
struct QuestionItemStatusStyle: Equatable {
    let text: String
    let symbol: String
    let tone: Tone
    let spoken: String

    enum Tone: Equatable { case muted, live, done, alert }

    var color: Color {
        switch tone {
        case .muted: return Theme.muted
        case .live: return Theme.live
        case .done: return .green
        case .alert: return Theme.alert
        }
    }

    static func of(_ item: SupervisorQuestionItem, draft: QuestionItemDraft? = nil) -> QuestionItemStatusStyle {
        switch item.state.status {
        case "delivered":
            return .init(text: "Delivered", symbol: "checkmark.circle.fill", tone: .done, spoken: "Delivered")
        case "queued":
            return .init(text: "Queued", symbol: "clock", tone: .live, spoken: "Sent, waiting to be delivered")
        case "failed":
            if draft?.sendableAnswer != nil && draft?.sendableAnswer != item.state.answer {
                return .init(text: "Draft", symbol: "pencil", tone: .live, spoken: "Changed answer, not sent")
            }
            return .init(text: "Failed", symbol: "exclamationmark.triangle.fill", tone: .alert, spoken: "Failed to send, answer kept")
        default:
            if draft?.sendableAnswer != nil {
                return .init(text: "Draft", symbol: "pencil", tone: .live, spoken: "Draft, not sent")
            }
            if draft?.skip == true && item.state.status != "skipped" {
                return .init(text: "Will skip", symbol: "forward", tone: .muted, spoken: "Will be skipped, not sent")
            }
            if item.state.status == "skipped" {
                return .init(text: "Skipped", symbol: "forward", tone: .muted, spoken: "Skipped, still open")
            }
            return .init(text: "Not answered", symbol: "circle", tone: .muted, spoken: "Not answered")
        }
    }
}

struct QuestionItemStatusBadge: View {
    let style: QuestionItemStatusStyle

    var body: some View {
        Label(style.text, systemImage: style.symbol)
            .font(.caption.weight(.semibold))
            .foregroundStyle(style.color)
            .lineLimit(1)
            .fixedSize()
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(style.spoken)
    }
}

enum QuestionItemsText {
    /// "3 · Canvas pages", or "Main decision" for index 0.
    static func title(_ item: SupervisorQuestionItem) -> String {
        item.index == 0 ? item.displayLabel : "\(item.index) · \(item.displayLabel)"
    }

    /// "10 questions · 1 delivered · 1 skipped · 1 failed".
    static func summary(_ counts: SupervisorQuestionItemsSummary) -> String {
        var parts = ["\(counts.total) question\(counts.total == 1 ? "" : "s")"]
        if counts.delivered > 0 { parts.append("\(counts.delivered) delivered") }
        if counts.queued > 0 { parts.append("\(counts.queued) queued") }
        if counts.failed > 0 { parts.append("\(counts.failed) failed") }
        if counts.skipped > 0 { parts.append("\(counts.skipped) skipped") }
        if counts.unanswered > 0 { parts.append("\(counts.unanswered) not answered") }
        return parts.joined(separator: " · ")
    }

    /// "Review 9 questions": the open ones, else all of them.
    static func reviewLabel(_ counts: SupervisorQuestionItemsSummary) -> String {
        let n = counts.open > 0 ? counts.open : counts.total
        return "Review \(n) question\(n == 1 ? "" : "s")"
    }

    /// A choice the recommendation names exactly (case and a final period
    /// aside). Anything looser stays text only.
    static func isRecommended(_ choice: String, by recommendation: String?) -> Bool {
        func key(_ text: String) -> String {
            var t = DecisionContract.normalized(text)
            while t.hasSuffix(".") { t.removeLast() }
            return t
        }
        guard let recommendation, !key(recommendation).isEmpty else { return false }
        return key(choice) == key(recommendation)
    }
}

// MARK: - Result relay

/// Hands an `answer_items` result (with the hub's fresh state) back to the
/// Supervisor so every surface shows the new item states at once.
struct QuestionItemsResultHandler: @unchecked Sendable {
    let handle: @MainActor (FleetCardActResult) -> Void
}

private struct QuestionItemsResultHandlerKey: EnvironmentKey {
    static let defaultValue = QuestionItemsResultHandler(handle: { _ in })
}

extension EnvironmentValues {
    var questionItemsResultHandler: QuestionItemsResultHandler {
        get { self[QuestionItemsResultHandlerKey.self] }
        set { self[QuestionItemsResultHandlerKey.self] = newValue }
    }
}

/// Which card's walkthrough is open, and at which question.
struct QuestionWalkthroughStart: Identifiable {
    let card: SupervisorCard
    var itemID: String? = nil

    var id: String { card.id + "#" + (itemID ?? "") }
}

// MARK: - Walkthrough model

@MainActor
@Observable
final class QuestionWalkthroughModel {
    typealias Sender = @MainActor (_ answers: [SupervisorQuestionItemAnswer], _ skip: [String]) async throws -> FleetCardActResult

    let cardID: String
    let questionID: String
    private(set) var items: [SupervisorQuestionItem]
    private(set) var drafts: [String: QuestionItemDraft]
    private(set) var sending = false
    private(set) var note: SupervisorFormat.Note?
    private(set) var pageIndex: Int

    private let store: QuestionItemsDraftStore

    init(card: SupervisorCard, startItemID: String? = nil, store: QuestionItemsDraftStore) {
        let questionKey = card.questionId ?? card.id
        let list = SupervisorQuestionItems.unique(card.questionItems)
        let saved = store.drafts(questionID: questionKey, items: list)
        self.cardID = card.id
        self.questionID = questionKey
        self.items = list
        self.store = store
        self.drafts = saved
        if let startItemID, let index = list.firstIndex(where: { $0.itemId == startItemID }) {
            self.pageIndex = index
        } else if let page = store.page(questionID: questionKey), list.indices.contains(page) {
            self.pageIndex = page
        } else {
            // Resume at the first question still waiting for the owner.
            self.pageIndex = list.firstIndex { $0.state.isOpen && saved[$0.itemId] == nil }
                ?? list.firstIndex { $0.state.isOpen }
                ?? 0
        }
    }

    var current: SupervisorQuestionItem? {
        items.indices.contains(pageIndex) ? items[pageIndex] : nil
    }

    /// Newer item states from the hub (a queued answer delivered or failed
    /// in the background) replace the sheet's copy; the owner's unsent
    /// drafts stay unless that question is now sent.
    func reconcile(_ fresh: [SupervisorQuestionItem]) {
        guard !fresh.isEmpty else { return }
        let byID = Dictionary(SupervisorQuestionItems.unique(fresh).map { ($0.itemId, $0) }, uniquingKeysWith: { first, _ in first })
        let updated = items.map { byID[$0.itemId] ?? $0 }
        guard updated != items else { return }
        items = updated
        for item in updated where item.state.isSent && drafts[item.itemId] != nil {
            drafts[item.itemId] = nil
            store.save(nil, questionID: questionID, itemID: item.itemId)
        }
        if current?.state.isSent == true, let nextOpen = updated.firstIndex(where: { $0.state.isOpen }) {
            pageIndex = nextOpen
            store.savePage(nextOpen, questionID: questionID)
        }
    }

    var payload: QuestionItemsPayload { QuestionItemsPayload.build(items: items, drafts: drafts) }

    var counts: SupervisorQuestionItemsSummary { SupervisorQuestionItemsSummary(items: items) }

    func draft(for itemID: String) -> QuestionItemDraft? { drafts[itemID] }

    /// Picks a choice as the draft answer; picking it again clears it.
    func select(_ choice: String, for itemID: String) {
        guard isEditable(itemID) else { return }
        if drafts[itemID]?.answer == choice {
            setDraft(nil, for: itemID)
        } else {
            setDraft(QuestionItemDraft(answer: choice, skip: false), for: itemID)
        }
    }

    func setText(_ text: String, for itemID: String) {
        guard isEditable(itemID) else { return }
        setDraft(text.isEmpty ? nil : QuestionItemDraft(answer: text, skip: false), for: itemID)
    }

    /// Marks the current question to be skipped (it stays open) and moves on.
    func skipCurrent() {
        guard let item = current, isEditable(item.itemId) else { return }
        setDraft(QuestionItemDraft(answer: nil, skip: true), for: item.itemId)
        next()
    }

    func clearDraft(for itemID: String) {
        setDraft(nil, for: itemID)
    }

    func next() {
        go(to: pageIndex + 1)
    }

    func back() {
        go(to: pageIndex - 1)
    }

    /// Moves to a page and remembers it, so reopening resumes there.
    func go(to index: Int) {
        guard items.indices.contains(index) else { return }
        pageIndex = index
        store.savePage(index, questionID: questionID)
    }

    var canGoBack: Bool { pageIndex > 0 }
    var canGoNext: Bool { pageIndex < items.count - 1 }

    private func isEditable(_ itemID: String) -> Bool {
        guard let item = items.first(where: { $0.itemId == itemID }) else { return false }
        return !item.state.isSent && !sending
    }

    private func setDraft(_ draft: QuestionItemDraft?, for itemID: String) {
        let kept = (draft?.isEmpty ?? true) ? nil : draft
        drafts[itemID] = kept
        store.save(kept, questionID: questionID, itemID: itemID)
    }

    /// Sends every drafted answer and skip in one request.
    @discardableResult
    func send(using sender: Sender) async -> FleetCardActResult? {
        await deliver(payload, using: sender)
    }

    /// Sends one failed question again with its kept (or changed) answer.
    @discardableResult
    func retry(_ itemID: String, using sender: Sender) async -> FleetCardActResult? {
        guard let item = items.first(where: { $0.itemId == itemID }), item.state.status == "failed",
              let answer = drafts[itemID]?.sendableAnswer ?? item.state.answer?.trimmingCharacters(in: .whitespacesAndNewlines),
              !answer.isEmpty else { return nil }
        return await deliver(QuestionItemsPayload(answers: [SupervisorQuestionItemAnswer(itemId: itemID, answer: answer)], skip: []),
                             using: sender)
    }

    /// The longest answer the hub accepts; longer is refused, never cut.
    static let answerMax = 1200

    private func deliver(_ payload: QuestionItemsPayload, using sender: Sender) async -> FleetCardActResult? {
        guard !payload.isEmpty, !sending else { return nil }
        if let long = payload.answers.first(where: { $0.answer.count > Self.answerMax }) {
            note = .init(text: "An answer is too long (\(long.answer.count) characters; the limit is \(Self.answerMax)). Shorten it or send the details in the chat; nothing was sent.", isAlert: true)
            return nil
        }
        sending = true
        note = nil
        defer { sending = false }
        do {
            let result = try await sender(payload.answers, payload.skip)
            apply(result, sent: payload)
            return result
        } catch let refusal as FleetCardActRefusal {
            note = .init(text: SupervisorFormat.refusalNote(refusal, op: "answer_items").text + " Your answers are kept on this phone.", isAlert: true)
        } catch let error as DaemonError {
            let failure = SupervisorFormat.failureNote(error)
            note = .init(text: failure.text + " Your answers are kept on this phone.", isAlert: failure.isAlert)
        } catch {
            note = .init(text: "Can't reach OpenAGI. Your answers are kept on this phone.", isAlert: true)
        }
        return nil
    }

    /// Takes the hub's item states. Drafts of questions that were sent or
    /// skipped are cleared; a failed question keeps its answer for Retry.
    func apply(_ result: FleetCardActResult, sent: QuestionItemsPayload) {
        if !result.items.isEmpty {
            let byID = Dictionary(result.items.map { ($0.itemId, $0) }, uniquingKeysWith: { first, _ in first })
            items = items.map { byID[$0.itemId] ?? $0 }
        }
        let touched = Set(sent.answers.map(\.itemId) + sent.skip)
        for item in items where touched.contains(item.itemId) {
            switch item.state.status {
            case "delivered", "queued":
                setDraft(nil, for: item.itemId)
            case "skipped":
                if drafts[item.itemId]?.sendableAnswer == nil { setDraft(nil, for: item.itemId) }
            default:
                break
            }
        }
        if items.allSatisfy(\.state.isSent) {
            store.clearAll(questionID: questionID, items: items)
        }
        let fallback: String
        switch result.status {
        case "delivered": fallback = "Delivered to the agent."
        case "queued": fallback = "Sent. It reaches the agent once the Mac can type."
        case "skipped": fallback = "Skipped questions stay open."
        default: fallback = result.ok ? "Sent." : "Could not deliver the answers; they are kept to retry."
        }
        note = .init(text: result.message ?? fallback, isAlert: !result.ok)
    }
}

// MARK: - Card (compact)

/// The questions on the deck card: one line each with its state.
struct QuestionItemsCompactList: View {
    let card: SupervisorCard
    var drafts: [String: QuestionItemDraft] = [:]

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(QuestionItemsText.summary(card.questionItemsCounts).uppercased())
                .font(.caption.weight(.bold))
                .foregroundStyle(Theme.muted)
                .accessibilityIdentifier("question-items-summary")
            ForEach(SupervisorQuestionItems.unique(card.questionItems)) { item in
                let style = QuestionItemStatusStyle.of(item, draft: drafts[item.itemId])
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text("\(Text(QuestionItemsText.title(item)).fontWeight(.semibold)): \(DecisionContract.clean(item.question) ?? item.question)")
                        .font(.caption)
                        .foregroundStyle(item.state.isSent ? Theme.muted : Theme.ink)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    QuestionItemStatusBadge(style: style)
                }
                .accessibilityElement(children: .combine)
                .accessibilityValue(style.text)
                .accessibilityIdentifier("question-item-row-\(item.index)")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("question-items-compact")
    }
}

// MARK: - Detail / Thread (full)

/// Every question in full: its choices or free text, the agent's
/// recommendation (text only), what it unblocks, and its state. Each row
/// opens the walkthrough at that question; a failed one offers Retry.
/// The body is one row per question so it sits in a List section.
struct QuestionItemsFullList: View {
    let card: SupervisorCard
    let drafts: [String: QuestionItemDraft]
    var idPrefix = "question-item"
    let onOpen: (String?) -> Void
    let onRetry: (SupervisorQuestionItem) -> Void
    var retryingItemID: String? = nil

    var body: some View {
        ForEach(SupervisorQuestionItems.unique(card.questionItems)) { item in
            QuestionItemFullRow(item: item, draft: drafts[item.itemId], idPrefix: idPrefix,
                                retrying: retryingItemID == item.itemId,
                                onOpen: { onOpen(item.itemId) },
                                onRetry: { onRetry(item) })
        }
    }
}

struct QuestionItemFullRow: View {
    let item: SupervisorQuestionItem
    let draft: QuestionItemDraft?
    var idPrefix = "question-item"
    var retrying = false
    let onOpen: () -> Void
    let onRetry: () -> Void

    var body: some View {
        let style = QuestionItemStatusStyle.of(item, draft: draft)
        VStack(alignment: .leading, spacing: 5) {
            VStack(alignment: .leading, spacing: 5) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(QuestionItemsText.title(item))
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(Theme.muted)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    QuestionItemStatusBadge(style: style)
                }
                Text(DecisionContract.clean(item.question) ?? item.question)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(Theme.ink)
                    .fixedSize(horizontal: false, vertical: true)
                if let context = DecisionContract.clean(item.context),
                   context.caseInsensitiveCompare(DecisionContract.clean(item.question) ?? "") != .orderedSame {
                    Text(context)
                        .font(.footnote)
                        .foregroundStyle(Theme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if !item.choices.isEmpty {
                    Text("Choices: \(item.choices.joined(separator: " · "))\(item.freeText ? " · or type an answer" : "")")
                        .font(.footnote)
                        .foregroundStyle(Theme.ink.opacity(0.9))
                        .fixedSize(horizontal: false, vertical: true)
                } else {
                    Text("Typed answer")
                        .font(.footnote)
                        .foregroundStyle(Theme.muted)
                }
                if let rec = DecisionContract.clean(item.recommendation) {
                    Text("\(Text("Agent's recommendation:").fontWeight(.semibold)) \(rec)")
                        .font(.footnote)
                        .foregroundStyle(Theme.live)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let unblocks = DecisionContract.clean(item.unblocks) {
                    Text("\(Text("Unblocks:").fontWeight(.semibold)) \(unblocks)")
                        .font(.footnote)
                        .foregroundStyle(Theme.ink.opacity(0.9))
                        .fixedSize(horizontal: false, vertical: true)
                }
                if !item.prs.isEmpty {
                    QuestionItemPrListView(prs: item.prs, editable: false, onDraftSelection: nil)
                }
                if let answer = item.state.answer, item.state.status != "unanswered" && item.state.status != "skipped" {
                    Text("\(Text("Your answer:").fontWeight(.semibold)) \(answer)")
                        .font(.footnote)
                        .foregroundStyle(Theme.ink)
                        .fixedSize(horizontal: false, vertical: true)
                } else if let drafted = draft?.sendableAnswer {
                    Text("\(Text("Draft (not sent):").fontWeight(.semibold)) \(drafted)")
                        .font(.footnote)
                        .foregroundStyle(Theme.ink)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if item.state.status == "failed", let detail = DecisionContract.clean(item.state.detail) {
                    Text("Not delivered: \(detail)")
                        .font(.footnote)
                        .foregroundStyle(Theme.alert)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .accessibilityElement(children: .combine)
            .accessibilityValue(style.text)
            .accessibilityIdentifier("\(idPrefix)-full-\(item.index)")

            // Separate buttons, never wrapped in another accessible element.
            HStack(spacing: 12) {
                Button(item.state.isSent ? "View" : (draft == nil && item.state.status != "failed" ? "Answer" : "Change")) {
                    onOpen()
                }
                .buttonStyle(.borderless)
                .font(.footnote.weight(.semibold))
                .accessibilityIdentifier("\(idPrefix)-open-\(item.index)")
                if item.state.status == "failed", item.state.answer != nil || draft?.sendableAnswer != nil {
                    Button(retrying ? "Retrying…" : "Retry") {
                        onRetry()
                    }
                    .buttonStyle(.borderless)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Theme.alert)
                    .disabled(retrying)
                    .accessibilityIdentifier("\(idPrefix)-retry-\(item.index)")
                }
            }
        }
        .padding(.vertical, 2)
    }
}

/// The questions section shared by the decision screen and the Thread
/// sheet: a summary, "Review N questions", and every question in full. It
/// owns the walkthrough sheet so it can open from inside another sheet.
struct QuestionItemsSection: View {
    let card: SupervisorCard
    /// "needs-you" or "thread": prefixes the accessibility identifiers.
    var idPrefix: String

    @Environment(AppModel.self) private var model
    @Environment(\.questionItemsResultHandler) private var resultHandler
    @State private var walkthrough: QuestionWalkthroughStart?
    @State private var retryingItemID: String?
    @State private var retryNote: SupervisorFormat.Note?
    @State private var draftsVersion = 0
    /// Item states from results this section received itself, shown until
    /// the hub's refreshed card carries them.
    @State private var latest: [String: SupervisorQuestionItem] = [:]

    /// The card with the newest known item states.
    private var shownCard: SupervisorCard {
        guard !latest.isEmpty else { return card }
        var shown = card
        shown.questionItems = card.questionItems.map { item in
            guard let newer = latest[item.itemId], newer.state != item.state else { return item }
            // The hub's copy wins once it has moved past what this section saw.
            return item.state.isSent ? item : newer
        }
        shown.questionItemsSummary = SupervisorQuestionItemsSummary(items: shown.questionItems)
        return shown
    }

    var body: some View {
        let card = shownCard
        let questionID = card.questionId ?? card.id
        let _ = draftsVersion
        let drafts = QuestionItemsDraftStore.shared.drafts(questionID: questionID, items: card.questionItems)
        let counts = card.questionItemsCounts
        VStack(alignment: .leading, spacing: 6) {
            Text(QuestionItemsText.summary(counts))
                .font(.footnote.weight(.semibold))
                .foregroundStyle(Theme.muted)
                .accessibilityIdentifier("\(idPrefix)-question-items-summary")
            Text("Each question is answered on its own. Skipped ones stay open; nothing is approved in bulk.")
                .font(.footnote)
                .foregroundStyle(Theme.muted)
                .fixedSize(horizontal: false, vertical: true)
            Button {
                walkthrough = QuestionWalkthroughStart(card: card)
            } label: {
                Text(QuestionItemsText.reviewLabel(counts))
                    .font(.subheadline.weight(.semibold))
                    .frame(maxWidth: .infinity, minHeight: 36)
            }
            .buttonStyle(.borderedProminent)
            .accessibilityIdentifier("\(idPrefix)-review-items")
            if let retryNote {
                NoteText(note: retryNote)
            }
        }
        .sheet(item: $walkthrough, onDismiss: { draftsVersion += 1 }) { start in
            QuestionWalkthroughSheet(card: start.card, startItemID: start.itemID, liveItems: shownCard.questionItems)
                // Results from this sheet update this list directly, then
                // go on to the Supervisor as before.
                .environment(\.questionItemsResultHandler, QuestionItemsResultHandler { result in
                    for item in result.items { latest[item.itemId] = item }
                    resultHandler.handle(result)
                })
        }
        QuestionItemsFullList(
            card: card,
            drafts: drafts,
            idPrefix: "\(idPrefix)-question-item",
            onOpen: { itemID in walkthrough = QuestionWalkthroughStart(card: card, itemID: itemID) },
            // Retry opens the walkthrough at that question: the kept answer
            // is shown and resent from there, one send path for every retry.
            onRetry: { item in walkthrough = QuestionWalkthroughStart(card: card, itemID: item.itemId) },
            retryingItemID: retryingItemID
        )
        // The hub's refreshed card is the source of truth once it arrives.
        .onChange(of: self.card.questionItems) { _, _ in latest = [:] }
    }
}

private struct NoteText: View {
    let note: SupervisorFormat.Note

    var body: some View {
        Text(note.text)
            .font(.footnote)
            .foregroundStyle(note.isAlert ? Theme.alert : Theme.muted)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier("question-items-note")
    }
}

// MARK: - Per-PR User Stories & Checkboxes

enum QuestionItemPrDraftFormatter {
    static func label(for pr: SupervisorQuestionItemPr) -> String {
        if let n = pr.number { return "#\(n)" }
        return pr.ref
    }

    static func draft(prs: [SupervisorQuestionItemPr], selectedRefs: Set<String>) -> String {
        let resolved = prs.filter(\.isResolved)
        let picked = resolved.filter { selectedRefs.contains($0.ref) }
        let skipped = resolved.filter { !selectedRefs.contains($0.ref) }
        if picked.isEmpty {
            return "Do not merge any of these PRs"
        }
        let pickedLabels = picked.map(label(for:)).joined(separator: ", ")
        if skipped.isEmpty {
            return "Merge all \(picked.count) PRs: \(pickedLabels)"
        }
        let skippedLabels = skipped.map(label(for:)).joined(separator: ", ")
        return "Merge \(pickedLabels) (skip \(skippedLabels))"
    }
}

struct QuestionItemPrListView: View {
    let prs: [SupervisorQuestionItemPr]
    let editable: Bool
    let onDraftSelection: ((String) -> Void)?

    @State private var selectedRefs: Set<String> = []
    @State private var initialized = false

    private var resolvedCount: Int { prs.filter(\.isResolved).count }
    private var selectedResolvedCount: Int { prs.filter { $0.isResolved && selectedRefs.contains($0.ref) }.count }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(prs) { pr in
                row(pr)
            }
            if editable, resolvedCount > 0, let onDraftSelection {
                HStack(spacing: 8) {
                    Button("Merge \(selectedResolvedCount)") {
                        onDraftSelection(QuestionItemPrDraftFormatter.draft(prs: prs, selectedRefs: selectedRefs))
                    }
                    .buttonStyle(.borderedProminent)
                    .font(.footnote.weight(.semibold))
                    .disabled(selectedResolvedCount == 0)
                    .accessibilityIdentifier("question-item-pr-merge-selected")

                    Button("None") {
                        selectedRefs.removeAll()
                        onDraftSelection(QuestionItemPrDraftFormatter.draft(prs: prs, selectedRefs: []))
                    }
                    .buttonStyle(.bordered)
                    .font(.footnote.weight(.semibold))
                    .accessibilityIdentifier("question-item-pr-merge-none")
                }
            }
        }
        .onAppear {
            guard !initialized else { return }
            initialized = true
            selectedRefs = Set(prs.filter(\.isResolved).map(\.ref))
        }
    }

    @ViewBuilder
    private func row(_ pr: SupervisorQuestionItemPr) -> some View {
        let checked = selectedRefs.contains(pr.ref)
        HStack(alignment: .top, spacing: 8) {
            if editable && pr.isResolved {
                Button {
                    if checked { selectedRefs.remove(pr.ref) } else { selectedRefs.insert(pr.ref) }
                } label: {
                    Image(systemName: checked ? "checkmark.square.fill" : "square")
                        .font(.body)
                        .foregroundStyle(checked ? Theme.live : Theme.muted)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(checked ? "Deselect \(QuestionItemPrDraftFormatter.label(for: pr))" : "Select \(QuestionItemPrDraftFormatter.label(for: pr))")
            } else {
                Image(systemName: pr.isResolved ? "checkmark.square" : "questionmark.square")
                    .font(.body)
                    .foregroundStyle(Theme.muted)
            }
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(QuestionItemPrDraftFormatter.label(for: pr))
                        .font(.footnote.weight(.bold).monospacedDigit())
                        .foregroundStyle(Theme.ink)
                    if pr.isResolved, let title = pr.title, !title.isEmpty {
                        Text(title)
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(Theme.ink)
                            .fixedSize(horizontal: false, vertical: true)
                    } else {
                        Text(pr.reason ?? "Details unavailable")
                            .font(.footnote)
                            .foregroundStyle(Theme.muted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if pr.isDraft {
                        Text("DRAFT")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(Theme.caution)
                    }
                    if let ci = pr.ciState?.uppercased(), !ci.isEmpty {
                        Text(ci == "SUCCESS" ? "CI ✓" : (ci == "FAILURE" || ci == "ERROR" ? "CI ✗" : "CI …"))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(ci == "SUCCESS" ? Color.green : (ci == "FAILURE" || ci == "ERROR" ? Theme.alert : Theme.muted))
                    }
                }
                if pr.isResolved, let story = pr.userStory, !story.isEmpty {
                    Text(story)
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let urlStr = pr.url, let url = URL(string: urlStr) {
                    Link("Open on GitHub", destination: url)
                        .font(.caption.weight(.medium))
                }
            }
        }
    }
}

// MARK: - Walkthrough sheet

/// One question per page. A tapped choice or typed text is a draft; only
/// "Send" sends, and only what the owner drafted.
struct QuestionWalkthroughSheet: View {
    @Environment(AppModel.self) private var appModel
    @Environment(\.questionItemsResultHandler) private var resultHandler
    @Environment(\.dismiss) private var dismiss
    @State private var model: QuestionWalkthroughModel

    /// The card's current items as the hub reports them while the sheet is
    /// open (nil: only the sheet's own sends update it).
    private let liveItems: [SupervisorQuestionItem]?

    init(card: SupervisorCard, startItemID: String? = nil, store: QuestionItemsDraftStore? = nil,
         liveItems: [SupervisorQuestionItem]? = nil) {
        _model = State(initialValue: QuestionWalkthroughModel(card: card, startItemID: startItemID,
                                                              store: store ?? .shared))
        self.liveItems = liveItems
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                if let item = model.current {
                    page(item)
                        .padding(.horizontal, 20)
                        .padding(.vertical, 16)
                        .id(item.itemId)
                }
            }
            .scrollDismissesKeyboard(.interactively)
            .safeAreaInset(edge: .bottom) { footer }
            .navigationTitle("Questions")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .accessibilityIdentifier("question-walkthrough-done")
                }
            }
        }
        .accessibilityIdentifier("question-walkthrough")
        .onChange(of: liveItems ?? []) { _, fresh in model.reconcile(fresh) }
    }

    private var sender: QuestionWalkthroughModel.Sender {
        let client = appModel.client
        let cardID = model.cardID
        return { answers, skip in
            try await client.fleetAnswerCardItems(id: cardID, answers: answers, skip: skip,
                                                  idempotencyKey: SupervisorDeviceAction.newID(prefix: "ios"))
        }
    }

    private func page(_ item: SupervisorQuestionItem) -> some View {
        let draft = model.draft(for: item.itemId)
        let style = QuestionItemStatusStyle.of(item, draft: draft)
        let editable = !item.state.isSent
        return VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 6) {
                Text("\(model.pageIndex + 1) of \(model.items.count)")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Theme.muted)
                    .monospacedDigit()
                    .accessibilityIdentifier("question-walkthrough-progress")
                ProgressView(value: Double(model.pageIndex + 1), total: Double(max(model.items.count, 1)))
                    .accessibilityHidden(true)
            }

            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .firstTextBaseline) {
                    Text(QuestionItemsText.title(item))
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(Theme.muted)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    QuestionItemStatusBadge(style: style)
                        .accessibilityIdentifier("question-walkthrough-state")
                }
                Text(DecisionContract.clean(item.question) ?? item.question)
                    .font(.title3.weight(.semibold))
                    .foregroundStyle(Theme.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("question-walkthrough-question")
                if let context = DecisionContract.clean(item.context),
                   context.caseInsensitiveCompare(DecisionContract.clean(item.question) ?? "") != .orderedSame {
                    Text(context)
                        .font(.subheadline)
                        .foregroundStyle(Theme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            if let rec = DecisionContract.clean(item.recommendation) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Agent's recommendation")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(Theme.live)
                    Text(rec)
                        .font(.subheadline)
                        .foregroundStyle(Theme.ink)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("question-walkthrough-recommendation")
            }
            if let unblocks = DecisionContract.clean(item.unblocks) {
                Text("\(Text("Unblocks:").fontWeight(.semibold)) \(unblocks)")
                    .font(.subheadline)
                    .foregroundStyle(Theme.ink.opacity(0.9))
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("question-walkthrough-unblocks")
            }

            if !item.prs.isEmpty {
                QuestionItemPrListView(
                    prs: item.prs,
                    editable: editable && !model.sending,
                    onDraftSelection: editable ? { draftText in
                        model.setText(draftText, for: item.itemId)
                    } : nil
                )
            }

            stateBanner(item, draft: draft)

            if editable {
                if !item.choices.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(Array(item.choices.enumerated()), id: \.offset) { index, choice in
                            QuestionChoiceButton(
                                text: choice,
                                selected: draft?.answer == choice,
                                recommended: QuestionItemsText.isRecommended(choice, by: item.recommendation),
                                enabled: !model.sending
                            ) {
                                model.select(choice, for: item.itemId)
                            }
                            .accessibilityIdentifier("question-choice-\(index)")
                        }
                    }
                }
                if item.freeText {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(item.choices.isEmpty ? "Your answer" : "Or type an answer")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Theme.muted)
                        TextField("Type your answer", text: textBinding(for: item), axis: .vertical)
                            .lineLimit(2...6)
                            .textFieldStyle(.roundedBorder)
                            .disabled(model.sending)
                            .accessibilityIdentifier("question-free-text")
                    }
                }
                if draft?.sendableAnswer != nil || draft?.skip == true {
                    HStack {
                        Text(draft?.skip == true ? "Will be skipped when you send. It stays open." : "Draft — not sent until you tap Send.")
                            .font(.footnote)
                            .foregroundStyle(Theme.muted)
                        Spacer(minLength: 8)
                        Button("Clear") { model.clearDraft(for: item.itemId) }
                            .font(.footnote.weight(.semibold))
                            .accessibilityIdentifier("question-walkthrough-clear")
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func stateBanner(_ item: SupervisorQuestionItem, draft: QuestionItemDraft?) -> some View {
        switch item.state.status {
        case "delivered", "queued":
            VStack(alignment: .leading, spacing: 2) {
                Text(item.state.status == "delivered" ? "Delivered to the agent" : "Sent — waiting to be delivered")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(item.state.status == "delivered" ? Color.green : Theme.live)
                if let answer = item.state.answer {
                    Text("Your answer: \(answer)")
                        .font(.subheadline)
                        .foregroundStyle(Theme.ink)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("question-walkthrough-sent")
        case "failed":
            VStack(alignment: .leading, spacing: 6) {
                Text("Not delivered\(DecisionContract.clean(item.state.detail).map { ": \($0)" } ?? "")")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Theme.alert)
                    .fixedSize(horizontal: false, vertical: true)
                if let answer = item.state.answer {
                    Text("Your answer (kept): \(answer)")
                        .font(.subheadline)
                        .foregroundStyle(Theme.ink)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Button(model.sending ? "Retrying…" : "Retry") {
                    Task {
                        if let result = await model.retry(item.itemId, using: sender) { resultHandler.handle(result) }
                    }
                }
                .buttonStyle(.bordered)
                .disabled(model.sending)
                .accessibilityIdentifier("question-walkthrough-retry")
            }
        case "skipped":
            Text("Skipped earlier. It is still open; answer it now or leave it.")
                .font(.footnote)
                .foregroundStyle(Theme.muted)
                .fixedSize(horizontal: false, vertical: true)
        default:
            EmptyView()
        }
    }

    private func textBinding(for item: SupervisorQuestionItem) -> Binding<String> {
        Binding(
            get: {
                guard let answer = model.draft(for: item.itemId)?.answer else { return "" }
                // A picked choice shows as the selected button, not as typed text.
                return item.choices.contains(answer) ? "" : answer
            },
            set: { model.setText($0, for: item.itemId) }
        )
    }

    private var footer: some View {
        let payload = model.payload
        let current = model.current
        let canSkip = current.map { !$0.state.isSent } ?? false
        return VStack(spacing: 8) {
            if let note = model.note {
                NoteText(note: note)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            HStack(spacing: 10) {
                Button {
                    model.back()
                } label: {
                    Label("Back", systemImage: "chevron.left")
                }
                .disabled(!model.canGoBack)
                .accessibilityIdentifier("question-walkthrough-back")
                Spacer()
                Button("Skip") {
                    model.skipCurrent()
                }
                .disabled(!canSkip || model.sending)
                .accessibilityIdentifier("question-walkthrough-skip")
                Spacer()
                Button {
                    model.next()
                } label: {
                    Label("Next", systemImage: "chevron.right")
                        .labelStyle(TrailingIconLabelStyle())
                }
                .disabled(!model.canGoNext)
                .accessibilityIdentifier("question-walkthrough-next")
            }
            .font(.subheadline.weight(.semibold))
            Button {
                Task {
                    if let result = await model.send(using: sender) { resultHandler.handle(result) }
                }
            } label: {
                Text(model.sending ? "Sending…" : payload.sendLabel)
                    .font(.subheadline.weight(.semibold))
                    .frame(maxWidth: .infinity, minHeight: 40)
            }
            .buttonStyle(.borderedProminent)
            .disabled(payload.isEmpty || model.sending)
            .accessibilityIdentifier("question-walkthrough-send")
        }
        .padding(.horizontal, 20)
        .padding(.top, 10)
        .padding(.bottom, 8)
        .background(.bar)
    }
}

private struct TrailingIconLabelStyle: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 4) {
            configuration.title
            configuration.icon
        }
    }
}

/// One choice as one button. Selected is a draft (filled, checkmark); the
/// recommended tag marks a choice the agent named exactly, and never
/// selects it.
struct QuestionChoiceButton: View {
    let text: String
    let selected: Bool
    let recommended: Bool
    var enabled = true
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                    .foregroundStyle(selected ? Color.white : Theme.muted)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text(text)
                        .font(.subheadline.weight(selected ? .semibold : .medium))
                        .foregroundStyle(selected ? Color.white : (enabled ? Theme.ink : Theme.muted))
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                    if recommended {
                        DecisionRecommendedTag(onFilled: selected)
                            .accessibilityHidden(true)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .frame(minHeight: 44)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background {
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(selected ? Theme.live.opacity(enabled ? 1 : 0.45) : Color.clear)
            }
            .overlay {
                if !selected {
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .strokeBorder(Theme.edge.opacity(enabled ? 0.9 : 0.35), lineWidth: 1)
                }
            }
            .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        // One accessible button per choice (#391): label is the choice,
        // value says whether it is the draft and whether it is recommended.
        .accessibilityLabel(text)
        .accessibilityValue([selected ? "Selected" : nil, recommended ? "Recommended" : nil].compactMap { $0 }.joined(separator: ", "))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

// MARK: - Docked Question Stepper & Answered Summary (Antigravity-style)

struct AnsweredQuestionPair: Equatable, Identifiable {
    let id: String
    let question: String
    let answer: String
}

struct AnsweredQuestionsSummary: Equatable, Identifiable {
    let id: String
    let pairs: [AnsweredQuestionPair]
}

enum SupervisorQuestionStepperPresentation {
    private static let yesNoStarters: Set<String> = [
        "should", "shall", "is", "are", "do", "does", "did", "can", "could", "may", "will", "would", "must", "has", "have",
        "deploy", "merge", "publish", "ship", "release", "send", "push", "delete", "remove", "drop", "create", "add",
        "run", "start", "stop", "approve", "close", "open", "update", "retry", "restart", "keep", "use", "enable", "disable",
        "switch", "allow", "proceed", "continue", "confirm", "submit", "apply", "install", "upgrade", "migrate", "revert",
        "rollback", "post", "share", "trigger", "rerun", "re-run", "rebuild", "archive", "unblock", "pin", "unpin", "reset", "clear"
    ]

    private static let boilerplateContextPhrases: [String] = [
        "needs your decision",
        "waiting for your input",
        "answer them one at a time",
        "separate questions need your answers"
    ]

    static func effectiveChoices(for item: SupervisorQuestionItem) -> [String] {
        if !item.choices.isEmpty { return item.choices }
        let trimmed = item.question.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasSuffix("?") else { return [] }
        let lower = trimmed.lowercased()
        if lower.contains(" or ") || lower.contains(", or ") { return [] }
        let afterLabel: String
        if let colonRange = lower.range(of: ": ") {
            afterLabel = String(lower[colonRange.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
        } else {
            afterLabel = lower
        }
        guard let firstWord = afterLabel.split(whereSeparator: { !$0.isLetter && $0 != "-" }).first else {
            return []
        }
        return yesNoStarters.contains(String(firstWord)) ? ["Yes", "No"] : []
    }

    private static func normalizedKey(_ text: String) -> String {
        text.lowercased()
            .components(separatedBy: CharacterSet.alphanumerics.inverted)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
    }

    private static func clamp(_ text: String, maxLength: Int) -> String {
        guard text.count > maxLength else { return text }
        let prefix = String(text.prefix(maxLength))
        if let end = prefix.lastIndex(where: { $0 == "." || $0 == "!" || $0 == "?" }),
           prefix.distance(from: prefix.startIndex, to: end) >= maxLength / 2 {
            return String(prefix[...end]).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if let space = prefix.lastIndex(of: " "),
           prefix.distance(from: prefix.startIndex, to: space) >= maxLength / 2 {
            return String(prefix[..<space]).trimmingCharacters(in: .whitespacesAndNewlines) + "…"
        }
        return prefix.trimmingCharacters(in: .whitespacesAndNewlines) + "…"
    }

    static func cardTitle(card: SupervisorCard, item: SupervisorQuestionItem) -> String? {
        let cleaned = card.headline.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return nil }
        let titleKey = normalizedKey(cleaned)
        let qKey = normalizedKey(item.question)
        guard !titleKey.isEmpty else { return nil }
        if titleKey == qKey || (!qKey.isEmpty && (titleKey.contains(qKey) || qKey.contains(titleKey))) {
            return nil
        }
        return clamp(cleaned, maxLength: 90)
    }

    static func dockContext(item: SupervisorQuestionItem, card: SupervisorCard) -> String? {
        let candidates: [String?] = [
            item.context,
            card.brief?.whatChanged,
            card.brief?.currentState,
            card.brief?.context,
            card.summary,
            card.agentSummary
        ]
        let qKey = normalizedKey(item.question)
        let titleKey = cardTitle(card: card, item: item).map(normalizedKey) ?? ""
        for raw in candidates {
            guard let cleaned = raw?.trimmingCharacters(in: .whitespacesAndNewlines), cleaned.count >= 12 else { continue }
            let key = normalizedKey(cleaned)
            guard !key.isEmpty else { continue }
            let lower = cleaned.lowercased()
            if boilerplateContextPhrases.contains(where: { lower.contains($0) }) { continue }
            if key == qKey || (!titleKey.isEmpty && key == titleKey) { continue }
            if !qKey.isEmpty && qKey.count >= 16 && (key == qKey || key.hasPrefix(qKey) && key.count <= qKey.count + 10) {
                continue
            }
            return clamp(cleaned, maxLength: 220)
        }
        return nil
    }
}

/// Docked above the iOS Supervisor composer whenever an open card has
/// structured `questionItems`. Lets the owner step through every question with
/// numbered tap rows, inline "Other" text, Skip, and Continue/Send without ever
/// hitting a multi-question text error.
struct SupervisorQuestionStepperDock: View {
    @Environment(AppModel.self) private var appModel
    @Environment(\.questionItemsResultHandler) private var resultHandler
    let card: SupervisorCard
    let onDismiss: () -> Void
    let onSubmitted: (AnsweredQuestionsSummary) -> Void
    let onOpenDetails: (() -> Void)?
    let onDismissCard: (() -> Void)?

    @State private var model: QuestionWalkthroughModel
    @State private var customText = ""
    @State private var editingOther = false
    @FocusState private var otherFocused: Bool

    init(
        card: SupervisorCard,
        store: QuestionItemsDraftStore? = nil,
        onDismiss: @escaping () -> Void,
        onSubmitted: @escaping (AnsweredQuestionsSummary) -> Void,
        onOpenDetails: (() -> Void)? = nil,
        onDismissCard: (() -> Void)? = nil
    ) {
        self.card = card
        self.onDismiss = onDismiss
        self.onSubmitted = onSubmitted
        self.onOpenDetails = onOpenDetails
        self.onDismissCard = onDismissCard
        _model = State(initialValue: QuestionWalkthroughModel(card: card, store: store ?? .shared))
    }

    private var sender: QuestionWalkthroughModel.Sender {
        let client = appModel.client
        let cardID = model.cardID
        return { answers, skip in
            try await client.fleetAnswerCardItems(
                id: cardID,
                answers: answers,
                skip: skip,
                idempotencyKey: SupervisorDeviceAction.newID(prefix: "ios")
            )
        }
    }

    var body: some View {
        if let item = model.current {
            let draft = model.draft(for: item.itemId)
            let choices = SupervisorQuestionStepperPresentation.effectiveChoices(for: item)
            let cardTitleText = SupervisorQuestionStepperPresentation.cardTitle(card: card, item: item)
            let contextText = SupervisorQuestionStepperPresentation.dockContext(item: item, card: card)
            let isLast = !model.canGoNext
            let payload = model.payload
            VStack(alignment: .leading, spacing: 8) {
                // Metadata strip: #project, PR badge, Q pager, collapse
                HStack(spacing: 6) {
                    if let proj = card.project?.trimmingCharacters(in: .whitespacesAndNewlines), !proj.isEmpty {
                        Text("#\(proj)")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(Theme.muted)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(Theme.ink.opacity(0.07), in: Capsule())
                            .lineLimit(1)
                    }
                    if let prRef = card.prRef?.trimmingCharacters(in: .whitespacesAndNewlines), !prRef.isEmpty {
                        let prLabel = prRef.split(separator: "#").last.map { "PR #\($0)" } ?? prRef
                        Text(prLabel)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(Theme.live)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(Theme.live.opacity(0.12), in: Capsule())
                            .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                    if model.items.count > 1 {
                        HStack(spacing: 4) {
                            Button { model.back(); syncOtherField() } label: {
                                Image(systemName: "arrow.left").font(.caption.weight(.semibold))
                                    .frame(width: 26, height: 26)
                            }
                            .disabled(!model.canGoBack)
                            Text("Q \(model.pageIndex + 1)/\(model.items.count)")
                                .font(.caption2.weight(.semibold))
                                .monospacedDigit()
                                .foregroundStyle(Theme.muted)
                            Button { model.next(); syncOtherField() } label: {
                                Image(systemName: "arrow.right").font(.caption.weight(.semibold))
                                    .frame(width: 26, height: 26)
                            }
                            .disabled(!model.canGoNext)
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(Theme.muted)
                    }
                    Button(action: onDismiss) {
                        Image(systemName: "chevron.down")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Theme.muted)
                            .frame(width: 26, height: 26)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Collapse questions")
                    if let onDismissCard {
                        Button(action: onDismissCard) {
                            Image(systemName: "xmark")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(Theme.muted)
                                .frame(width: 26, height: 26)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Dismiss card")
                    }
                }

                if let cardTitleText {
                    Text(cardTitleText)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(Theme.muted)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }

                // Header: ? question
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "questionmark.circle")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Theme.live)
                        .padding(.top, 2)
                        .accessibilityHidden(true)
                    Text(item.question)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Theme.ink)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }

                // Context, recommendation & unblocks
                if contextText != nil || item.recommendation != nil || item.unblocks != nil {
                    VStack(alignment: .leading, spacing: 3) {
                        if let contextText {
                            Text(contextText)
                                .font(.caption)
                                .foregroundStyle(Theme.muted)
                                .lineLimit(3)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        if let rec = item.recommendation?.trimmingCharacters(in: .whitespacesAndNewlines), !rec.isEmpty {
                            Text("Recommended: \(rec)")
                                .font(.caption.weight(.medium))
                                .foregroundStyle(Theme.live)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        if let unblocks = item.unblocks?.trimmingCharacters(in: .whitespacesAndNewlines), !unblocks.isEmpty {
                            Text("Unblocks: \(unblocks)")
                                .font(.caption2)
                                .foregroundStyle(Theme.muted)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .padding(.leading, 24)
                }

                // Numbered selectable rows
                VStack(spacing: 5) {
                    ForEach(Array(choices.enumerated()), id: \.offset) { idx, choice in
                        let selected = draft?.answer == choice
                        let recommended = QuestionItemsText.isRecommended(choice, by: item.recommendation)
                            || choice.localizedCaseInsensitiveContains("(recommended)")
                        Button {
                            editingOther = false
                            otherFocused = false
                            customText = ""
                            model.select(choice, for: item.itemId)
                        } label: {
                            HStack(spacing: 8) {
                                Text("\(idx + 1)")
                                    .font(.caption.weight(.bold))
                                    .monospacedDigit()
                                    .foregroundStyle(selected ? Color.white : Theme.muted)
                                    .frame(width: 20, height: 20)
                                    .background(selected ? Theme.live : Theme.ink.opacity(0.08), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                                Text(choice)
                                    .font(.footnote.weight(selected ? .semibold : .regular))
                                    .foregroundStyle(Theme.ink)
                                    .multilineTextAlignment(.leading)
                                    .fixedSize(horizontal: false, vertical: true)
                                Spacer(minLength: 4)
                                if recommended {
                                    Text("Recommended")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(Theme.live)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(Theme.live.opacity(0.12), in: Capsule())
                                }
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 7)
                            .frame(maxWidth: .infinity, minHeight: 38, alignment: .leading)
                            .background(selected ? Theme.live.opacity(0.12) : Theme.ink.opacity(0.03), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .strokeBorder(selected ? Theme.live.opacity(0.6) : Theme.edge.opacity(0.5), lineWidth: 1)
                            )
                        }
                        .buttonStyle(.plain)
                        .disabled(model.sending || item.state.isSent)
                    }

                    if item.freeText {
                        let otherIdx = choices.count + 1
                        HStack(spacing: 8) {
                            Text("\(otherIdx)")
                                .font(.caption.weight(.bold))
                                .monospacedDigit()
                                .foregroundStyle(editingOther ? Color.white : Theme.muted)
                                .frame(width: 20, height: 20)
                                .background(editingOther ? Theme.live : Theme.ink.opacity(0.08), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                            TextField("Other (write your answer)", text: $customText)
                                .font(.footnote)
                                .textFieldStyle(.plain)
                                .focused($otherFocused)
                                .onChange(of: customText) { _, val in
                                    editingOther = !val.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                                    model.setText(val, for: item.itemId)
                                }
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .frame(maxWidth: .infinity, minHeight: 38, alignment: .leading)
                        .background(editingOther ? Theme.live.opacity(0.10) : Theme.ink.opacity(0.03), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .strokeBorder(editingOther ? Theme.live.opacity(0.6) : Theme.edge.opacity(0.5), lineWidth: 1)
                        )
                    }
                }

                if let note = model.note {
                    NoteText(note: note)
                }

                HStack(spacing: 8) {
                    if let onOpenDetails {
                        Button("Details", action: onOpenDetails)
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(Theme.live)
                            .padding(.horizontal, 4)
                            .frame(minHeight: 34)
                    }
                    Spacer()
                    Button("Skip") {
                        model.skipCurrent()
                        if model.canGoNext { model.next(); syncOtherField() }
                    }
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Theme.muted)
                    .disabled(model.sending || item.state.isSent)
                    .padding(.horizontal, 10)
                    .frame(minHeight: 34)

                    if isLast {
                        Button {
                            Task {
                                let pairs = model.items.compactMap { q -> AnsweredQuestionPair? in
                                    guard let ans = model.draft(for: q.itemId)?.sendableAnswer else { return nil }
                                    return AnsweredQuestionPair(id: q.itemId, question: q.question, answer: ans)
                                }
                                if let result = await model.send(using: sender) {
                                    resultHandler.handle(result)
                                    if !pairs.isEmpty {
                                        onSubmitted(AnsweredQuestionsSummary(id: card.id, pairs: pairs))
                                    }
                                    if !model.items.contains(where: { $0.state.isOpen }) {
                                        onDismiss()
                                    }
                                }
                            }
                        } label: {
                            Text(model.sending ? "Sending…" : "Send")
                                .font(.footnote.weight(.semibold))
                                .padding(.horizontal, 14)
                                .frame(minHeight: 34)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(Theme.live)
                        .disabled(payload.isEmpty || model.sending)
                    } else {
                        Button {
                            model.next()
                            syncOtherField()
                        } label: {
                            Text("Continue")
                                .font(.footnote.weight(.semibold))
                                .padding(.horizontal, 14)
                                .frame(minHeight: 34)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(Theme.live)
                        .disabled(model.sending)
                    }
                }
            }
            .padding(12)
            .background(Theme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Theme.edge, lineWidth: Theme.hairlineWidth))
            .accessibilityIdentifier("supervisor-question-stepper-dock")
            .onAppear { syncOtherField() }
            .onChange(of: card.questionItems) { _, fresh in model.reconcile(fresh) }
        }
    }

    private func syncOtherField() {
        guard let item = model.current, let answer = model.draft(for: item.itemId)?.answer else {
            customText = ""
            editingOther = false
            return
        }
        let choices = SupervisorQuestionStepperPresentation.effectiveChoices(for: item)
        if choices.contains(answer) {
            customText = ""
            editingOther = false
        } else {
            customText = answer
            editingOther = !answer.isEmpty
        }
    }
}

struct SupervisorAnsweredQuestionsSummaryCard: View {
    let summary: AnsweredQuestionsSummary
    let onDismiss: () -> Void
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: expanded ? 8 : 0) {
            HStack(spacing: 8) {
                Button {
                    withAnimation(.spring(duration: 0.2)) {
                        expanded.toggle()
                    }
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "checkmark.circle.fill")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Theme.live)
                        Text("\(summary.pairs.count) answered")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Theme.ink)
                            .lineLimit(1)
                        Text("Working")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(Theme.live)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(Theme.live.opacity(0.12), in: Capsule())
                        Spacer(minLength: 4)
                        Image(systemName: expanded ? "chevron.up" : "chevron.down")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(Theme.muted)
                    }
                    .frame(minHeight: 34)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(summary.pairs.count) answered, Working. \(expanded ? "Hide" : "Show") details.")

                Button(action: onDismiss) {
                    Image(systemName: "xmark")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Theme.muted)
                        .frame(width: 32, height: 32)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Dismiss answered summary")
            }

            if expanded {
                ScrollView {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(summary.pairs) { pair in
                            VStack(alignment: .leading, spacing: 1) {
                                Text(pair.question)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(Theme.ink)
                                    .lineLimit(2)
                                Text(pair.answer)
                                    .font(.caption)
                                    .foregroundStyle(Theme.muted)
                                    .lineLimit(2)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                }
                .frame(maxHeight: 160)
                .scrollBounceBehavior(.basedOnSize)
            }
        }
        .padding(.horizontal, 11)
        .padding(.vertical, expanded ? 8 : 3)
        .frame(maxWidth: ChatColumn.maxWidth)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: expanded ? 14 : 20, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: expanded ? 14 : 20, style: .continuous)
                .strokeBorder(Theme.edge.opacity(0.7), lineWidth: Theme.hairlineWidth)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("supervisor-answered-questions-summary")
    }
}
