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
