import SwiftUI

enum SupervisorQuestionStepperLogic {
  static func isRecommendedOption(_ option: String, item: FleetQuestionItem) -> Bool {
    if let rec = item.recommendedChoice,
       FleetDecisionPresentation.identity(rec).lowercased() == FleetDecisionPresentation.identity(option).lowercased() {
      return true
    }
    let trimmed = option.trimmingCharacters(in: .whitespacesAndNewlines)
    let lower = trimmed.lowercased()
    return lower.hasPrefix("(recommended)")
      || lower.hasPrefix("recommended:")
      || lower.hasSuffix("(recommended)")
  }

  static func displayOptionText(_ option: String) -> String {
    var text = option.trimmingCharacters(in: .whitespacesAndNewlines)
    for prefix in ["(Recommended)", "(recommended)", "Recommended:", "recommended:"] {
      if text.hasPrefix(prefix) {
        text = String(text.dropFirst(prefix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
        break
      }
    }
    for suffix in ["(Recommended)", "(recommended)"] {
      if text.hasSuffix(suffix) {
        text = String(text.dropLast(suffix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
        break
      }
    }
    return text.isEmpty ? option : text
  }

  static func nextIndex(
    after current: Int,
    items: [FleetQuestionItem],
    answers: [String: String],
    skipped: Set<String>
  ) -> Int? {
    guard !items.isEmpty else { return nil }
    // Prefer the next unanswered/unskipped item ahead, then wrap around.
    if current + 1 < items.count {
      for idx in (current + 1)..<items.count {
        let id = items[idx].itemId
        let hasAnswer = !(answers[id]?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        if !hasAnswer && !skipped.contains(id) {
          return idx
        }
      }
      return current + 1
    }
    for idx in 0..<current {
      let id = items[idx].itemId
      let hasAnswer = !(answers[id]?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
      if !hasAnswer && !skipped.contains(id) {
        return idx
      }
    }
    return nil
  }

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
    "separate questions need your answers",
    "questions are unchanged",
    "remain unchanged"
  ]

  static func effectiveChoices(for item: FleetQuestionItem) -> [String] {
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

  private static func clampAtBoundary(_ text: String, maxLength: Int) -> String {
    guard text.count > maxLength else { return text }
    let prefix = String(text.prefix(maxLength))
    if let sentenceEnd = prefix.lastIndex(where: { $0 == "." || $0 == "!" || $0 == "?" }),
       prefix.distance(from: prefix.startIndex, to: sentenceEnd) >= maxLength / 2 {
      return String(prefix[...sentenceEnd]).trimmingCharacters(in: .whitespacesAndNewlines)
    }
    if let space = prefix.lastIndex(of: " "),
       prefix.distance(from: prefix.startIndex, to: space) >= maxLength / 2 {
      return String(prefix[..<space]).trimmingCharacters(in: .whitespacesAndNewlines) + "…"
    }
    return prefix.trimmingCharacters(in: .whitespacesAndNewlines) + "…"
  }

  static func cardTitle(card: FleetCardBrief, question: FleetQuestion, item: FleetQuestionItem) -> String? {
    let raw = (card.headline ?? question.title).trimmingCharacters(in: .whitespacesAndNewlines)
    let cleaned = FleetDecisionPresentation.displayText(raw).trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleaned.isEmpty else { return nil }
    let titleKey = normalizedKey(cleaned)
    let qKey = normalizedKey(item.question)
    guard !titleKey.isEmpty else { return nil }
    if titleKey == qKey || (!qKey.isEmpty && (titleKey.contains(qKey) || qKey.contains(titleKey))) {
      return nil
    }
    return clampAtBoundary(cleaned, maxLength: 100)
  }

  static func contextSummary(item: FleetQuestionItem, card: FleetCardBrief, question: FleetQuestion) -> String? {
    let candidates: [String?] = [
      item.context,
      card.whatChanged,
      card.currentState,
      card.context,
      card.summary,
      card.decisionView?.status.blocked.first,
      card.decisionView?.status.done.first,
      question.body
    ]
    let qKey = normalizedKey(item.question)
    let titleKey = cardTitle(card: card, question: question, item: item).map(normalizedKey) ?? ""
    for raw in candidates {
      guard let raw else { continue }
      let cleaned = FleetDecisionPresentation.displayText(raw).trimmingCharacters(in: .whitespacesAndNewlines)
      guard cleaned.count >= 12 else { continue }
      let key = normalizedKey(cleaned)
      guard !key.isEmpty else { continue }
      let lower = cleaned.lowercased()
      if boilerplateContextPhrases.contains(where: { lower.contains($0) }) { continue }
      if cleaned.hasSuffix(":") && cleaned.count <= 80 { continue }
      if key == qKey || (!titleKey.isEmpty && key == titleKey) { continue }
      if !qKey.isEmpty && qKey.count >= 16 && (key == qKey || key.hasPrefix(qKey) && key.count <= qKey.count + 10) {
        continue
      }
      let hasPrListOrMultiline = cleaned.contains("\n") || cleaned.range(of: #"#\d{2,}"#, options: .regularExpression) != nil
      return clampAtBoundary(cleaned, maxLength: hasPrListOrMultiline ? 650 : 240)
    }
    return nil
  }

  static func openItems(from items: [FleetQuestionItem], recentlyAnswered: Set<String> = []) -> [FleetQuestionItem] {
    items.filter { FleetQuestionItemsLogic.isEditable($0) && !recentlyAnswered.contains($0.itemId) }
  }

  static func expandedContext(context: String, details: String?) -> String {
    let cleanContext = FleetDecisionPresentation.displayText(context).trimmingCharacters(in: .whitespacesAndNewlines)
    var seenKeys: [String] = []
    var paragraphs: [String] = []

    func appendIfDistinct(_ raw: String) {
      let trimmed = FleetDecisionPresentation.displayText(raw).trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty else { return }
      let key = normalizedKey(trimmed)
      guard !key.isEmpty else { return }
      if seenKeys.contains(where: { existing in
        existing == key
          || (existing.count >= 24 && key.count >= 24 && (existing.contains(key) || key.contains(existing)))
      }) {
        return
      }
      seenKeys.append(key)
      paragraphs.append(trimmed)
    }

    appendIfDistinct(cleanContext)
    if let details {
      for chunk in details.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n\n") {
        let lines = chunk.components(separatedBy: "\n").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        if lines.count > 1 && lines.allSatisfy({ $0.count >= 40 }) {
          for line in lines { appendIfDistinct(line) }
        } else {
          appendIfDistinct(lines.joined(separator: " "))
        }
      }
    }
    return paragraphs.joined(separator: "\n\n")
  }

  static func buildSummaryPairs(
    items: [FleetQuestionItem],
    answers: [String: String]
  ) -> [AnsweredQuestionPair] {
    items.compactMap { item in
      guard let raw = answers[item.itemId]?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
        return nil
      }
      return AnsweredQuestionPair(question: item.question, answer: raw)
    }
  }
}

/// Antigravity-style compact question stepper docked directly above the Supervisor chat composer.
struct SupervisorQuestionStepperDock: View {
  @ObservedObject var fleet: FleetConsumer
  @ObservedObject var appearance: WorkspaceAppearanceStore

  @State private var cardIndex = 0
  @State private var questionIndex = 0
  @State private var draftAnswers: [String: [String: String]] = [:]
  @State private var otherTexts: [String: [String: String]] = [:]
  @State private var skippedByCard: [String: Set<String>] = [:]
  @State private var isCollapsed = false
  @State private var isSubmitting = false
  @State private var showMoreContext = false

  private var visibleEntries: [(question: FleetQuestion, card: FleetCardBrief)] {
    fleet.activeStructuredQuestionCards
  }

  var body: some View {
    let entries = visibleEntries
    if entries.isEmpty {
      EmptyView()
    } else {
      let clampedCardIdx = min(max(cardIndex, 0), entries.count - 1)
      let entry = entries[clampedCardIdx]
      let question = entry.question
      let card = entry.card
      let items = SupervisorQuestionStepperLogic.openItems(
        from: card.questionItems,
        recentlyAnswered: fleet.recentlyAnsweredStepperItems(for: question.id)
      )
      if !items.isEmpty {
      let clampedQIdx = min(max(questionIndex, 0), max(0, items.count - 1))
      let item = items[clampedQIdx]
      let sourceBadge = sourceLabel(for: question)
      let choices = SupervisorQuestionStepperLogic.effectiveChoices(for: item)
      let cardTitleText = SupervisorQuestionStepperLogic.cardTitle(card: card, question: question, item: item)
      let contextText = SupervisorQuestionStepperLogic.contextSummary(item: item, card: card, question: question)
      let recommendationText: String? = {
        guard item.recommendedChoice == nil,
              let rec = item.recommendation?.trimmingCharacters(in: .whitespacesAndNewlines),
              !rec.isEmpty else { return nil }
        return rec
      }()
      let unblocksText: String? = {
        guard let u = item.unblocks?.trimmingCharacters(in: .whitespacesAndNewlines), !u.isEmpty else { return nil }
        return u
      }()
      let answers = draftAnswers[question.id] ?? [:]
      let skipped = skippedByCard[question.id] ?? []
      let currentAnswer = answers[item.itemId] ?? ""
      let otherValue = otherTexts[question.id]?[item.itemId] ?? ""
      let isLast = clampedQIdx >= items.count - 1
      let canSubmit = !answers.values.filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }.isEmpty

      VStack(alignment: .leading, spacing: isCollapsed ? 0 : 8) {
        // Meta strip: source badge, optional PR badge, distinct card title, Q pager, collapse, dismiss
        HStack(spacing: 6) {
          Text(sourceBadge)
            .font(.system(size: 10, weight: .semibold))
            .foregroundStyle(appearance.muted)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(appearance.surfaceActive, in: Capsule())
            .lineLimit(1)

          if let prRef = card.prRef?.trimmingCharacters(in: .whitespacesAndNewlines), !prRef.isEmpty {
            let prLabel = prRef.split(separator: "#").last.map { "PR #\($0)" } ?? prRef
            if let rawUrl = card.prUrl,
               let url = URL(string: rawUrl),
               let scheme = url.scheme?.lowercased(),
               scheme == "http" || scheme == "https" {
              Button {
                NSWorkspace.shared.open(url)
              } label: {
                HStack(spacing: 2) {
                  Text(prLabel)
                  Image(systemName: "arrow.up.right").font(.system(size: 8.5, weight: .semibold))
                }
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(appearance.accent)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(appearance.accentSoft, in: Capsule())
              }
              .buttonStyle(.plain)
              .help("Open \(prRef) in browser")
            } else {
              Text(prLabel)
                .font(.system(size: 10, weight: .medium))
                .foregroundStyle(appearance.muted)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(appearance.surfaceActive, in: Capsule())
                .lineLimit(1)
            }
          }

          if let cardTitleText {
            Text(cardTitleText)
              .font(.system(size: 10.5, weight: .medium))
              .foregroundStyle(appearance.muted)
              .lineLimit(1)
              .truncationMode(.tail)
          }

          Spacer(minLength: 4)

          if items.count > 1 {
            HStack(spacing: 4) {
              Button {
                questionIndex = max(0, clampedQIdx - 1)
                showMoreContext = false
              } label: {
                Image(systemName: "arrow.left").font(.system(size: 10, weight: .semibold))
              }
              .buttonStyle(.plain)
              .disabled(clampedQIdx == 0)
              .foregroundStyle(clampedQIdx == 0 ? appearance.muted.opacity(0.4) : appearance.inkSecondary)

              Text("Q \(clampedQIdx + 1)/\(items.count)")
                .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                .foregroundStyle(appearance.muted)

              Button {
                questionIndex = min(items.count - 1, clampedQIdx + 1)
                showMoreContext = false
              } label: {
                Image(systemName: "arrow.right").font(.system(size: 10, weight: .semibold))
              }
              .buttonStyle(.plain)
              .disabled(isLast)
              .foregroundStyle(isLast ? appearance.muted.opacity(0.4) : appearance.inkSecondary)
            }
          }

          Button {
            withAnimation(.easeInOut(duration: 0.15)) { isCollapsed.toggle() }
          } label: {
            Image(systemName: isCollapsed ? "chevron.up" : "chevron.down")
              .font(.system(size: 10.5, weight: .semibold))
              .foregroundStyle(appearance.muted)
              .frame(width: 18, height: 18)
          }
          .buttonStyle(.plain)
          .help(isCollapsed ? "Expand question" : "Collapse question")

          Button {
            Task {
              await fleet.dismissStructuredQuestionCard(question, card: card)
              questionIndex = 0
              showMoreContext = false
            }
          } label: {
            Image(systemName: "xmark")
              .font(.system(size: 10.5, weight: .semibold))
              .foregroundStyle(appearance.muted)
              .frame(width: 22, height: 22)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .help("Dismiss this card")
        }

        // Main question headline
        HStack(alignment: .top, spacing: 7) {
          Image(systemName: "questionmark.circle")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(appearance.accent)
            .padding(.top, 1)
          VStack(alignment: .leading, spacing: 2) {
            if let lbl = item.label?.trimmingCharacters(in: .whitespacesAndNewlines),
               !lbl.isEmpty,
               lbl.lowercased() != "main decision" {
              Text(lbl)
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(appearance.muted)
                .textCase(.uppercase)
            }
            Text(FleetDecisionPresentation.displayText(item.question))
              .font(.system(size: 12.5, weight: .semibold))
              .foregroundStyle(appearance.ink)
              .lineLimit(isCollapsed ? 1 : 3)
              .fixedSize(horizontal: false, vertical: true)
          }
        }

        if !isCollapsed {
          // Context, recommendation & unblocks
          if contextText != nil || recommendationText != nil || unblocksText != nil {
            VStack(alignment: .leading, spacing: 3) {
              if let contextText {
                let expandedText = SupervisorQuestionStepperLogic.expandedContext(context: contextText, details: card.details)
                let hasExtra = expandedText != contextText
                Text(showMoreContext ? expandedText : contextText)
                  .font(.system(size: 11.5))
                  .foregroundStyle(appearance.inkSecondary)
                  .lineLimit(showMoreContext ? nil : (contextText.contains("\n") ? 6 : 3))
                  .fixedSize(horizontal: false, vertical: true)
                if contextText.count > 140 || hasExtra {
                  Button(showMoreContext ? "Less" : "More") {
                    withAnimation(.easeInOut(duration: 0.12)) { showMoreContext.toggle() }
                  }
                  .buttonStyle(.plain)
                  .font(.system(size: 10.5, weight: .semibold))
                  .foregroundStyle(appearance.accent)
                }
              }
              if let recommendationText {
                Text("Recommended: \(recommendationText)")
                  .font(.system(size: 11, weight: .medium))
                  .foregroundStyle(appearance.accent)
                  .fixedSize(horizontal: false, vertical: true)
              }
              if let unblocksText {
                Text("Unblocks: \(unblocksText)")
                  .font(.system(size: 10.5))
                  .foregroundStyle(appearance.muted)
                  .fixedSize(horizontal: false, vertical: true)
              }
            }
            .padding(.leading, 20)
          }

          // Numbered selectable option rows
          VStack(alignment: .leading, spacing: 4) {
            ForEach(Array(choices.enumerated()), id: \.offset) { optIdx, choice in
              let selected = FleetDecisionPresentation.identity(currentAnswer) == FleetDecisionPresentation.identity(choice)
              let isRec = SupervisorQuestionStepperLogic.isRecommendedOption(choice, item: item)
              let displayText = SupervisorQuestionStepperLogic.displayOptionText(choice)
              Button {
                setAnswer(selected ? "" : choice, questionId: question.id, itemId: item.itemId)
                clearOtherText(questionId: question.id, itemId: item.itemId)
              } label: {
                HStack(alignment: .top, spacing: 8) {
                  Text("\(optIdx + 1)")
                    .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                    .foregroundStyle(selected ? appearance.accentForeground : appearance.muted)
                    .frame(width: 18, height: 18)
                    .background(selected ? appearance.accent : appearance.surfaceActive, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                  HStack(spacing: 6) {
                    if isRec {
                      Text("Recommended")
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(appearance.accent)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(appearance.accentSoft, in: Capsule())
                    }
                    Text(displayText)
                      .font(.system(size: 12, weight: selected ? .semibold : .regular))
                      .foregroundStyle(appearance.ink)
                      .multilineTextAlignment(.leading)
                      .fixedSize(horizontal: false, vertical: true)
                  }
                  Spacer(minLength: 4)
                  if selected {
                    Image(systemName: "checkmark")
                      .font(.system(size: 11, weight: .bold))
                      .foregroundStyle(appearance.accent)
                  }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(selected ? appearance.accentSoft.opacity(0.65) : Color.clear, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                .overlay(
                  RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .strokeBorder(selected ? appearance.accent.opacity(0.55) : Color.clear, lineWidth: 0.75)
                )
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
            }

            // Inline "Other (write your answer)" row
            if item.freeText {
              let otherBinding = Binding<String>(
                get: { otherValue },
                set: { newVal in
                  setOtherText(newVal, questionId: question.id, itemId: item.itemId)
                  setAnswer(newVal, questionId: question.id, itemId: item.itemId)
                }
              )
              HStack(spacing: 8) {
                Text("\(choices.count + 1)")
                  .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                  .foregroundStyle(appearance.muted)
                  .frame(width: 18, height: 18)
                  .background(appearance.surfaceActive, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                TextField("Other (write your answer)", text: otherBinding)
                  .textFieldStyle(.plain)
                  .font(.system(size: 12))
                  .foregroundStyle(appearance.ink)
              }
              .padding(.horizontal, 8)
              .padding(.vertical, 6)
              .background(appearance.surface.opacity(0.6), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            }
          }

          if let note = fleet.itemNotes[question.id] ?? fleet.notes[question.id] {
            Text(note.text)
              .font(.system(size: 11, weight: note.isError ? .medium : .regular))
              .foregroundStyle(note.isError ? Color.red.opacity(0.9) : appearance.muted)
              .fixedSize(horizontal: false, vertical: true)
              .padding(.leading, 20)
          }

          // Footer row
          HStack(spacing: 8) {
            if entries.count > 1 {
              Button {
                cardIndex = (clampedCardIdx + 1) % entries.count
                questionIndex = 0
                showMoreContext = false
              } label: {
                Text("Card \(clampedCardIdx + 1)/\(entries.count) · Next ↻")
                  .font(.system(size: 10.5, weight: .medium))
                  .foregroundStyle(appearance.muted)
                  .padding(.horizontal, 7)
                  .padding(.vertical, 3)
                  .background(appearance.surfaceActive, in: Capsule())
              }
              .buttonStyle(.plain)
              .help("Switch to the next waiting Needs You card")
            }

            if let chat = question.openChat ?? question.chats.first,
               let title = FleetChatOpener.buttonTitle(chat) {
              Button {
                fleet.openChat(chat)
              } label: {
                Label("\(title) ↗", systemImage: "arrow.up.right.square")
                  .font(.system(size: 11, weight: .medium))
              }
              .buttonStyle(.plain)
              .foregroundStyle(appearance.accent)
            }

            Spacer(minLength: 4)

            if isSubmitting {
              ProgressView().controlSize(.mini)
            }

            Button("Skip") {
              var s = skippedByCard[question.id] ?? []
              s.insert(item.itemId)
              skippedByCard[question.id] = s
              if let next = SupervisorQuestionStepperLogic.nextIndex(after: clampedQIdx, items: items, answers: answers, skipped: s) {
                questionIndex = next
              } else {
                Task { await submit(question: question, card: card) }
              }
            }
            .buttonStyle(.plain)
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(appearance.muted)
            .disabled(isSubmitting)

            Button {
              if let next = SupervisorQuestionStepperLogic.nextIndex(after: clampedQIdx, items: items, answers: answers, skipped: skipped),
                 !isLast {
                questionIndex = next
              } else {
                Task { await submit(question: question, card: card) }
              }
            } label: {
              HStack(spacing: 4) {
                Text(isLast ? "Send" : "Continue")
                  .font(.system(size: 11.5, weight: .semibold))
                Text("↵")
                  .font(.system(size: 10.5, weight: .medium))
                  .opacity(0.8)
              }
              .foregroundStyle(appearance.accentForeground)
              .padding(.horizontal, 12)
              .padding(.vertical, 5)
              .background(appearance.accent, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            }
            .buttonStyle(.plain)
            .disabled(isSubmitting || (isLast && !canSubmit && skipped.isEmpty))
          }
        }
      }
      .padding(12)
      .background(appearance.elevated, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: 12, style: .continuous)
          .strokeBorder(appearance.edgeStrong, lineWidth: 0.75)
      )
      }
    }
  }

  private func sourceLabel(for q: FleetQuestion) -> String {
    if let app = q.openChat?.appName, let proj = q.project, !proj.isEmpty {
      return "\(app) · #\(proj)"
    }
    if let app = q.openChat?.appName {
      return app
    }
    if let proj = q.project, !proj.isEmpty {
      return "#\(proj)"
    }
    return "Agent Question"
  }

  private func setAnswer(_ value: String, questionId: String, itemId: String) {
    var map = draftAnswers[questionId] ?? [:]
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty {
      map.removeValue(forKey: itemId)
    } else {
      map[itemId] = trimmed
      skippedByCard[questionId]?.remove(itemId)
    }
    draftAnswers[questionId] = map
  }

  private func setOtherText(_ value: String, questionId: String, itemId: String) {
    var map = otherTexts[questionId] ?? [:]
    map[itemId] = value
    otherTexts[questionId] = map
  }

  private func clearOtherText(questionId: String, itemId: String) {
    otherTexts[questionId]?.removeValue(forKey: itemId)
  }

  private func submit(question: FleetQuestion, card: FleetCardBrief) async {
    isSubmitting = true
    defer { isSubmitting = false }
    let answers = draftAnswers[question.id] ?? [:]
    let skipped = skippedByCard[question.id] ?? []
    await fleet.submitStructuredQuestionCard(question: question, card: card, answers: answers, skipped: skipped)
    draftAnswers.removeValue(forKey: question.id)
    otherTexts.removeValue(forKey: question.id)
    skippedByCard.removeValue(forKey: question.id)
    questionIndex = 0
  }
}

/// Compact summary card shown after answering structured questions (matching the "2 questions" answered block).
struct SupervisorAnsweredQuestionsSummaryCard: View {
  let summary: AnsweredQuestionSummary
  @ObservedObject var appearance: WorkspaceAppearanceStore
  let onDismiss: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 6) {
        Image(systemName: "questionmark.square")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(appearance.muted)
        Text("\(summary.pairs.count) question\(summary.pairs.count == 1 ? "" : "s")")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(appearance.muted)
        Text("· \(summary.sourceLabel)")
          .font(.system(size: 10.5))
          .foregroundStyle(appearance.muted.opacity(0.8))
          .lineLimit(1)
        Spacer(minLength: 4)
        Text("Working")
          .font(.system(size: 10, weight: .semibold))
          .foregroundStyle(appearance.accent)
          .padding(.horizontal, 6)
          .padding(.vertical, 2)
          .background(appearance.accentSoft, in: Capsule())
        Button(action: onDismiss) {
          Image(systemName: "xmark")
            .font(.system(size: 9.5, weight: .semibold))
            .foregroundStyle(appearance.muted)
        }
        .buttonStyle(.plain)
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 7)

      Divider().opacity(0.45)

      ForEach(Array(summary.pairs.enumerated()), id: \.offset) { idx, pair in
        if idx > 0 { Divider().opacity(0.35) }
        VStack(alignment: .leading, spacing: 2) {
          Text(pair.question)
            .font(.system(size: 11.5, weight: .semibold))
            .foregroundStyle(appearance.ink)
            .fixedSize(horizontal: false, vertical: true)
          Text(pair.answer)
            .font(.system(size: 11.5))
            .foregroundStyle(appearance.muted)
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
      }
    }
    .background(appearance.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 10, style: .continuous)
        .strokeBorder(appearance.edge, lineWidth: 0.6)
    )
  }
}
