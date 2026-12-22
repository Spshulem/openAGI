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
  @State private var hiddenCardIds: Set<String> = []
  @State private var isCollapsed = false
  @State private var isSubmitting = false

  private var visibleEntries: [(question: FleetQuestion, card: FleetCardBrief)] {
    fleet.activeStructuredQuestionCards.filter { !hiddenCardIds.contains($0.question.id) }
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
      let items = card.questionItems
      let clampedQIdx = min(max(questionIndex, 0), max(0, items.count - 1))
      let item = items[clampedQIdx]
      let sourceBadge = sourceLabel(for: question)
      let answers = draftAnswers[question.id] ?? [:]
      let skipped = skippedByCard[question.id] ?? []
      let currentAnswer = answers[item.itemId] ?? ""
      let otherValue = otherTexts[question.id]?[item.itemId] ?? ""
      let isLast = clampedQIdx >= items.count - 1
      let canSubmit = !answers.values.filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }.isEmpty

      VStack(alignment: .leading, spacing: isCollapsed ? 0 : 8) {
        // Header bar
        HStack(spacing: 8) {
          Image(systemName: "questionmark.circle")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(appearance.accent)
          Text(FleetDecisionPresentation.displayText(item.question))
            .font(.system(size: 12.5, weight: .semibold))
            .foregroundStyle(appearance.ink)
            .lineLimit(isCollapsed ? 1 : 3)
            .fixedSize(horizontal: false, vertical: true)
          Spacer(minLength: 6)

          Text(sourceBadge)
            .font(.system(size: 10, weight: .medium))
            .foregroundStyle(appearance.muted)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(appearance.surfaceActive, in: Capsule())
            .lineLimit(1)

          if items.count > 1 {
            HStack(spacing: 4) {
              Button {
                questionIndex = max(0, clampedQIdx - 1)
              } label: {
                Image(systemName: "arrow.left").font(.system(size: 10, weight: .semibold))
              }
              .buttonStyle(.plain)
              .disabled(clampedQIdx == 0)
              .foregroundStyle(clampedQIdx == 0 ? appearance.muted.opacity(0.4) : appearance.inkSecondary)

              Text("\(clampedQIdx + 1)/\(items.count)")
                .font(.system(size: 11, weight: .semibold, design: .monospaced))
                .foregroundStyle(appearance.muted)

              Button {
                questionIndex = min(items.count - 1, clampedQIdx + 1)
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
            hiddenCardIds.insert(question.id)
          } label: {
            Image(systemName: "xmark")
              .font(.system(size: 10, weight: .semibold))
              .foregroundStyle(appearance.muted)
              .frame(width: 18, height: 18)
          }
          .buttonStyle(.plain)
          .help("Hide question dock (stays open in Needs You)")
        }

        if !isCollapsed {
          // Numbered selectable option rows
          VStack(alignment: .leading, spacing: 4) {
            ForEach(Array(item.choices.enumerated()), id: \.offset) { optIdx, choice in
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
                Text("\(item.choices.count + 1)")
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

          // Footer row
          HStack(spacing: 8) {
            if entries.count > 1 {
              Button {
                cardIndex = (clampedCardIdx + 1) % entries.count
                questionIndex = 0
              } label: {
                Text("\(clampedCardIdx + 1) of \(entries.count) waiting")
                  .font(.system(size: 10.5, weight: .medium))
                  .foregroundStyle(appearance.muted)
                  .padding(.horizontal, 7)
                  .padding(.vertical, 3)
                  .background(appearance.surfaceActive, in: Capsule())
              }
              .buttonStyle(.plain)
            }

            if question.answerIn == "agent app",
               let chat = question.openChat ?? question.chats.first,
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
