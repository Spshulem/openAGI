import SupervisorChannelsKit
import SwiftUI

// Pieces shared by the Supervisor tab's question cards and its opened
// Watching rows. Like the rest of the tab, nothing here keeps height-changing
// state of its own: what is open, loading or in flight lives on FleetConsumer,
// which OverlayView watches to resize the panel.

/// Where a chat is ("remote-dev · Remote dev setup (Conductor)") and the
/// button that opens it. With no link, the button brings the app forward and
/// the note says why it can't land in the chat; a Claude Code terminal
/// session has no button, only its folder and the note.
struct FleetOpenChatLine: View {
  @ObservedObject var fleet = FleetConsumer.shared
  let chat: FleetOpenChat
  var prefix = "In"

  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      HStack(alignment: .firstTextBaseline, spacing: 6) {
        Text("\(prefix) \(chat.label)")
          .font(.system(size: 10)).foregroundStyle(.secondary)
          .lineLimit(2)
          .help(chat.label)
        Spacer(minLength: 4)
        if let title = FleetChatOpener.buttonTitle(chat) {
          Button(title) { fleet.openChat(chat) }
            .buttonStyle(.borderless).font(.system(size: 10))
            .fixedSize()
            .help(chat.link == nil ? (chat.note ?? "Bring \(chat.appName ?? "the app") to the front") : "Open this exact chat")
        }
      }
      if chat.link == nil, let note = chat.note, !note.isEmpty {
        Text(note).font(.system(size: 10)).foregroundStyle(.tertiary).lineLimit(2)
      }
    }
  }
}

/// A question's words and its answers: the full text first when the ask is
/// risky (a release, deploy, delete or merge), then the options, Dismiss,
/// and the last result. Used inside an opened "Waiting on you" row.
struct FleetQuestionAnswer: View {
  @ObservedObject var fleet = FleetConsumer.shared
  @ObservedObject var app = AppState.shared
  let question: FleetQuestion

  @State private var inlineAnswerDraft: NeedsYouInlineAnswerDraft? = nil

  private var busy: Bool { fleet.inFlight.contains(question.id) || fleet.stillSending.contains(question.id) }
  private var offline: Bool { app.status == .down }

  var body: some View {
    let options = question.tappableOptions
    let decision = question.decisionPresentation(card: fleet.cardBriefs[question.id])
    VStack(alignment: .leading, spacing: 4) {
      if question.risky { FleetRiskyLabel() }
      Text(question.title)
        .font(.system(size: 11, weight: .semibold))
        .lineLimit(question.risky ? nil : 3)
        .fixedSize(horizontal: false, vertical: true)
      if let decision {
        NeedsYouDecisionSections(
          presentation: decision,
          style: .compact,
          fallbackRepo: fleet.cardBriefs[question.id]?.prRef.flatMap { GitHubPRLink.repo(fromRef: $0) },
          fallbackPRURL: fleet.cardBriefs[question.id]?.prUrl
        )
      } else if !question.body.isEmpty {
        Text(question.body).font(.system(size: 11)).foregroundStyle(.secondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      if let itemsCard = fleet.questionItemsCard(for: question) {
        NeedsYouQuestionList(question: question, card: itemsCard, style: .compact, maxRows: 3)
      }
      if decision == nil, question.risky, let context = question.displayAskContext {
        Text(context).font(.system(size: 11)).foregroundStyle(.secondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      if let asked = FleetQuestionAnswer.askedLine(question) {
        Text(asked).font(.system(size: 10)).foregroundStyle(.tertiary).lineLimit(1)
      }
      if question.answersInThread {
        Text(options.isEmpty ? "Answer this in the agent's own app." : "Or answer in the agent's own app.")
          .font(.system(size: 10)).foregroundStyle(.secondary)
      }
      HStack(spacing: 6) {
        if !options.isEmpty || fleet.questionItemsCard(for: question) != nil {
          FleetOptionButtons(question: question, options: options, inlineAnswerDraft: $inlineAnswerDraft)
            .disabled(busy || offline)
        }
        Button(inlineAnswerDraft == nil ? "Custom answer…" : "Hide custom") {
          if inlineAnswerDraft != nil {
            inlineAnswerDraft = nil
          } else {
            inlineAnswerDraft = NeedsYouInlineAnswerDraft.forOption(
              label: nil,
              headline: question.decisionHeadline ?? question.title
            )
          }
        }
        .buttonStyle(.borderless).font(.system(size: 10))
        .disabled(busy || offline)
        Button("Dismiss") { Task { await fleet.dismiss(question) } }
          .buttonStyle(.borderless).font(.system(size: 10))
          .disabled(busy || offline)
          .help("Close this question without answering")
        Spacer(minLength: 0)
        if busy { ProgressView().controlSize(.small) }
      }
      if let draftConfig = inlineAnswerDraft {
        NeedsYouInlineAnswerComposer(
          draftConfig: draftConfig,
          isBusy: busy,
          onSubmit: { answer in
            inlineAnswerDraft = nil
            Task { await fleet.submitCustomAnswer(question, text: answer) }
          },
          onCancel: {
            inlineAnswerDraft = nil
          }
        )
      }
      if let note = fleet.notes[question.id] {
        FleetNoteRow(note: note) { fleet.clearNote(question.id) }
      }
    }
    .onChange(of: question.id) { _, _ in
      inlineAnswerDraft = nil
    }
  }

  /// "Asked 3h ago" from the agent's ask time.
  static func askedLine(_ question: FleetQuestion, now: Date = Date()) -> String? {
    guard let at = question.askedTime.flatMap(FleetWatching.parseDate) else { return nil }
    return "Asked \(FleetThreadSummary.ago(at, now: now))"
  }
}

/// The options as buttons, side by side when they fit, else stacked. Shows
/// a capitalized label; the daemon gets the option exactly as offered.
/// Input-seeking options (e.g. "Choose a domain") open the inline Answer
/// Composer instead of blindly firing the placeholder text.
struct FleetOptionButtons: View {
  @ObservedObject var fleet = FleetConsumer.shared
  let question: FleetQuestion
  let options: [String]
  var inlineAnswerDraft: Binding<NeedsYouInlineAnswerDraft?>? = nil

  @State private var localInlineDraft: NeedsYouInlineAnswerDraft? = nil

  private var activeDraft: NeedsYouInlineAnswerDraft? {
    inlineAnswerDraft?.wrappedValue ?? localInlineDraft
  }

  private func setDraft(_ draft: NeedsYouInlineAnswerDraft?) {
    if let binding = inlineAnswerDraft {
      binding.wrappedValue = draft
    } else {
      localInlineDraft = draft
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      if let itemsCard = fleet.questionItemsCard(for: question) {
        // Several separate questions: one button opens them one at a time on
        // the detail screen. Nothing answers the group as a whole.
        if fleet.walkthroughs[question.id] == nil {
          NeedsYouReviewQuestionsButton(question: question, card: itemsCard, opensDetail: fleet.openItem != .question(question.id))
        }
      } else if let decision = question.decisionPresentation(card: fleet.cardBriefs[question.id]) {
        // A four-part decision card: one button per option, the recommended
        // one prominent, an admin bypass captioned.
        NeedsYouDecisionButtons(buttons: decision.buttons, inFlightOption: fleet.inFlightOption[question.id]) { button in
          if button.needsCustomInput {
            setDraft(NeedsYouInlineAnswerDraft.forButton(button, headline: question.decisionHeadline ?? question.title))
          } else {
            setDraft(nil)
            Task { await fleet.answer(question, option: button.value) }
          }
        }
      } else {
        ViewThatFits(in: .horizontal) {
          HStack(spacing: 6) { buttons }
          VStack(alignment: .leading, spacing: 4) { buttons }
        }
      }

      if inlineAnswerDraft == nil, let draftConfig = localInlineDraft {
        NeedsYouInlineAnswerComposer(
          draftConfig: draftConfig,
          isBusy: fleet.inFlight.contains(question.id) || fleet.stillSending.contains(question.id),
          onSubmit: { answer in
            localInlineDraft = nil
            Task { await fleet.submitCustomAnswer(question, text: answer) }
          },
          onCancel: {
            localInlineDraft = nil
          }
        )
      }
    }
    .onChange(of: question.id) { _, _ in
      localInlineDraft = nil
    }
  }

  @ViewBuilder private var buttons: some View {
    let cardActions = fleet.cardBriefs[question.id]?.allActions ?? []
    ForEach(Array(options.enumerated()), id: \.offset) { index, option in
      let label = question.label(for: option)
      let matchingAction = cardActions.first {
        FleetDecisionPresentation.normalized($0.value ?? "") == FleetDecisionPresentation.normalized(option)
          || FleetDecisionPresentation.normalized($0.label ?? "") == FleetDecisionPresentation.normalized(label)
      }
      let requiresInput = NeedsYouInputDetector.requiresCustomInput(label: label, explicitFlag: matchingAction?.requiresInput)
      WorkspaceActionButton(
        prominent: index == 0 && !question.risky,
        small: true
      ) {
        if requiresInput {
          setDraft(NeedsYouInlineAnswerDraft.forOption(
            label: label,
            action: matchingAction,
            headline: question.decisionHeadline ?? question.title
          ))
        } else {
          setDraft(nil)
          Task { await fleet.answer(question, option: option) }
        }
      } label: {
        if fleet.inFlightOption[question.id] == option {
          HStack(spacing: 4) {
            ProgressView().controlSize(.mini)
            Text("Sending…")
          }
        } else {
          HStack(spacing: 4) {
            Text(label).lineLimit(1)
            if requiresInput {
              Image(systemName: "pencil.line")
                .font(.caption2.weight(.semibold))
                .accessibilityHidden(true)
            }
          }
        }
      }
    }
  }
}

struct FleetRiskyLabel: View {
  var body: some View {
    Label("Read it all before answering", systemImage: "exclamationmark.triangle.fill")
      .font(.system(size: 10, weight: .semibold))
      .foregroundStyle(.orange)
  }
}

/// One action's result, with a control that only hides it.
struct FleetNoteRow: View {
  let note: FleetNote
  let onHide: () -> Void

  var body: some View {
    HStack(alignment: .top, spacing: 6) {
      Text(note.text).font(.system(size: 10))
        .foregroundStyle(note.isError ? Color.red : Color.secondary)
        .lineLimit(3)
      Spacer(minLength: 4)
      Button(action: onHide) {
        Image(systemName: "xmark.circle.fill").foregroundStyle(.tertiary)
      }
      .buttonStyle(.plain)
      .help("Hide")
    }
  }
}

/// A thread's context: the agent's last words, its PR, what it waits on and
/// since when, the supervisor's next step and why.
struct FleetThreadLines: View {
  let summary: FleetThreadSummary
  var showsExcerpt = true

  var body: some View {
    VStack(alignment: .leading, spacing: 3) {
      if showsExcerpt, let excerpt = summary.excerpt {
        Text(summary.excerptAge.map { "Agent, \($0):" } ?? "Agent:")
          .font(.system(size: 10, weight: .semibold)).foregroundStyle(.secondary)
        Text(excerpt)
          .font(.system(size: 11))
          .lineLimit(10)
          .textSelection(.enabled)
          .help(excerpt)
      }
      if let pr = summary.prLine {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
          Text("PR \(pr)").font(.system(size: 10)).foregroundStyle(.secondary).lineLimit(2)
          Spacer(minLength: 4)
          if let link = summary.prLink {
            Button("Open PR") { NSWorkspace.shared.open(link) }
              .buttonStyle(.borderless).font(.system(size: 10)).fixedSize()
          }
        }
      }
      ForEach([summary.waitLine, summary.ownerLine, summary.mutedLine].compactMap { $0 }, id: \.self) { line in
        Text(line).font(.system(size: 10)).foregroundStyle(.secondary).lineLimit(2)
      }
      if let next = summary.nextLine {
        Text(next).font(.system(size: 10)).foregroundStyle(.secondary).lineLimit(4)
      }
    }
  }
}
