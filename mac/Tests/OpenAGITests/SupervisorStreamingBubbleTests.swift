import XCTest
@testable import OpenAGI

/// One reply is one bubble: while it streams, through a transcript sync that
/// brings the server's saved copy, and with a follow-up queued behind it.
final class SupervisorStreamingBubbleTests: XCTestCase {
  private func message(_ id: String, _ role: String, _ text: String) -> SyncedSupervisorMessage {
    SyncedSupervisorMessage(id: id, role: role, text: text, at: nil, sourceName: nil, sourceNodeId: nil, attachments: nil)
  }

  private func live(_ streaming: String?, _ messages: [SyncedSupervisorMessage], _ baseline: Set<String>, _ prompt: String?) -> String? {
    SharedSupervisorClient.liveReplyText(streaming: streaming, messages: messages, baseline: baseline, prompt: prompt)
  }

  func testStreamedTextShowsUntilTheTranscriptHoldsThisReply() {
    let earlier = message("a1", "assistant", "Earlier answer.")
    let question = message("u1", "user", "What needs me?")
    // Streaming, nothing saved yet: the live text is the reply.
    XCTAssertEqual(live("Two threads", [earlier, question], ["a1"], "What needs me?"), "Two threads")
    // A sync mid-stream brought the saved, complete reply: draw it once.
    let saved = message("a2", "assistant", "Two threads need you: amman and cairo.")
    XCTAssertNil(live("Two threads", [earlier, question, saved], ["a1"], "What needs me?"))
    // Nothing streamed yet shows no live bubble.
    XCTAssertNil(live("   ", [earlier, question], ["a1"], "What needs me?"))
  }

  func testAQueuedFollowUpStartsFromTheFinishedReply() {
    let first = message("a2", "assistant", "Two threads need you.")
    let followUp = message("u2", "user", "Which first?")
    XCTAssertEqual(live("Amman", [first, followUp], ["a1", "a2"], "Which first?"), "Amman")
    XCTAssertNil(live("Amman", [first, followUp, message("a3", "assistant", "Amman first.")], ["a1", "a2"], "Which first?"))
  }

  func testAnswersToOtherQuestionsNeverHideTheStream() {
    let question = message("u1", "user", "What needs me?")
    // A Quick Ask mirrored in mid-stream: its own question and answer.
    let quickAsk = [message("u9", "user", "What time is it in Tokyo?"), message("a9", "assistant", "9 pm.")]
    XCTAssertEqual(live("Two threads", [question] + quickAsk, [], "What needs me?"), "Two threads")
    // Older history a sync brings back sits before this turn's question.
    XCTAssertEqual(live("Two threads", [message("a0", "assistant", "Older answer."), question], [], "What needs me?"), "Two threads")
    // This turn's question not in the transcript yet: keep streaming.
    XCTAssertEqual(live("Two threads", [message("a5", "assistant", "Other.")], [], "What needs me?"), "Two threads")
  }

  /// The owner's screenshot: the saved reply and the still-streaming copy of
  /// it both on screen. Main stamps the turn id on the reply it saves, so
  /// that id finds it even when a parallel send sits between the question
  /// and its answer, or the stored question does not read as typed.
  func testTheSavedReplyWithThisTurnsIdEndsTheStreamedCopy() {
    func stamped(_ id: String, _ role: String, _ text: String, _ requestId: String?, parallel: Bool = false) -> SyncedSupervisorMessage {
      SyncedSupervisorMessage(id: id, role: role, text: text, at: nil, sourceName: nil, sourceNodeId: nil, attachments: nil,
                              requestId: requestId, parallelLane: parallel ? true : nil)
    }
    let question = stamped("u1", "user", "Should I sell a hosted Supervisor?", "mac-turn-1")
    let parallel = stamped("u2", "user", "Also check the Distiller", "mac-turn-2", parallel: true)
    let saved = stamped("a1", "assistant", "Yes. I'd start by selling the Supervisor that stays on.", "mac-turn-1")
    let transcript = [question, parallel, saved]
    let streaming = "Yes. I'd start by selling"
    // The old text-and-order rule alone misses it: a user message comes
    // between the question and the reply.
    XCTAssertEqual(SharedSupervisorClient.liveReplyText(streaming: streaming, messages: transcript, baseline: [],
                                                        prompt: "Should I sell a hosted Supervisor?"), streaming)
    // With this turn's id, the saved reply ends the streamed copy.
    XCTAssertNil(SharedSupervisorClient.liveReplyText(streaming: streaming, messages: transcript, baseline: [],
                                                      prompt: "Should I sell a hosted Supervisor?", requestId: "mac-turn-1"))
    // The stored question reads differently (trimmed, an attachment note):
    // the id still finds the reply.
    let reworded = [stamped("u1", "user", "Should I sell a hosted Supervisor? [2 images]", "mac-turn-1"), saved]
    XCTAssertNil(SharedSupervisorClient.liveReplyText(streaming: streaming, messages: reworded, baseline: [],
                                                      prompt: "Should I sell a hosted Supervisor?", requestId: "mac-turn-1"))
    // Another turn's reply never hides this stream.
    let otherReply = stamped("a2", "assistant", "The Distiller is healthy.", "mac-turn-2")
    XCTAssertEqual(SharedSupervisorClient.liveReplyText(streaming: streaming, messages: [question, parallel, otherReply], baseline: [],
                                                        prompt: "Should I sell a hosted Supervisor?", requestId: "mac-turn-1"), streaming)
  }
}
