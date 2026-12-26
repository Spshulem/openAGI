import Foundation
import Observation
import SupervisorChannelsKit

// One shared conversation ("agent" for Chat, "supervisor" for Ask
// supervisor), owned by AppModel rather than by a view: a reply keeps
// streaming when the person switches tabs, and both the list and the
// in-flight state survive the screen going away and coming back.
//
// The daemon's shared thread is the source of truth -- every paired phone
// and G2 writes into it -- so this loads `GET /conversations/:thread/
// messages` on open, on foreground, after every reply, and whenever
// `/events` says the thread changed, and merges it into the local cache (see
// `ChatHistoryMerge`). The cache (`ChatHistoryStore`) is what shows while
// the daemon is out of reach, and on a main too old to have shared threads.
// What a queued message carries besides its text (SupervisorChannelsKit's
// QueuedTurnQueue holds the order, edit and Send Now state).
struct ChatQueuedPayload: Equatable, Sendable {
    var attachments: [ChatAttachment]
    var focusedCardID: String?
    // A coding thread asked about from its detail view (no decision card).
    var focusedThreadKey: String? = nil
    var replyToMessageId: String? = nil
    var threadRootId: String? = nil
    var inThreadOnly: Bool = false
    var replySpans: [ReplySpan] = []
}

// Target message when replying directly from the main composer.
struct ChatReplyTarget: Equatable, Sendable {
    let messageID: String
    let threadRootId: String
    let preview: String
    var title: String? = nil
}

// What one sent turn was about. A retry resends it about the same item, never
// about whatever is selected by the time Retry is tapped.
struct ChatTurnFocus: Equatable, Sendable {
    var cardID: String? = nil
    var threadKey: String? = nil
    var replyToMessageId: String? = nil
    var threadRootId: String? = nil
    var inThreadOnly: Bool = false
    var replySpans: [ReplySpan] = []
}

typealias QueuedChatSubmission = QueuedTurn<ChatQueuedPayload>

extension QueuedTurn where Payload == ChatQueuedPayload {
    var attachments: [ChatAttachment] { payload.attachments }
}

@Observable
@MainActor
final class ChatConversation {
    enum HistoryStatus: Equatable {
        case unknown
        case synced
        // The main answered 404: it predates shared threads. The phone's own
        // cache still shows; the header says how to get the shared history.
        case needsUpdate
        case offline
        case needsPairing
    }

    let thread: ConversationThread
    let conversationID: String
    let isReadOnly: Bool
    var identity: String { "\(thread.rawValue):\(conversationID)" }
    private(set) var messages: [ChatMessage]
    private(set) var isSending = false
    // Messages sent while a reply was running. Sent one at a time, in order;
    // see QueuedTurnQueue for Edit, Remove and Send Now.
    private(set) var queue = QueuedTurnQueue<ChatQueuedPayload>()
    var queuedSubmissions: [QueuedChatSubmission] { queue.items }
    // What of the queue was last written to disk (messages main has not
    // taken yet; see ChatHistoryStore.saveQueued).
    @ObservationIgnored private var savedQueued: [SavedQueuedMessage] = []
    // Full images of sent turns main has not confirmed yet (see
    // SavedSendingImages), and what of them was last written.
    private var sendingImages: [SavedSendingImages] = []
    @ObservationIgnored private var savedSending: [SavedSendingImages] = []
    var editingQueuedID: UUID? { queue.editingID }
    // The open queued-message editor's text. Saving never sends.
    var queuedEditDraft = ""
    // The hub keeps this conversation's queue (its history answered with
    // one): the tray then mirrors it -- every device's waiting messages, in
    // the hub's order -- and Edit, Remove and Send Now are hub requests. A
    // hub without one leaves the queue on this phone, as before.
    private(set) var hubQueueAvailable = false
    // The message the hub runs now, when it came through the queue.
    private(set) var hubRunning: HubQueueItem?
    private(set) var hubParallelRunning: [HubQueueItem] = []
    private(set) var parallelRequests: Set<String> = []
    private(set) var parallelStopOutcomes: [String: TurnInterruptOutcome] = [:]
    var isBusy: Bool { isSending || !queue.isEmpty || hubRunning != nil || hasDetachedTurn }
    private var uploadTask: Task<Void, Never>?
    private var holdRenewal: Task<Void, Never>?
    // The hub revision the open editor started from. Save sends this, never a
    // newer one a refresh brought meanwhile, so a stale draft is refused
    // (conflict) instead of silently replacing another device's edit.
    private var editBaseRevision: Int?
    // The message whose upload is on the wire now, and messages removed here
    // while that was so: the hub may have taken them, so they are removed on
    // the hub too once the upload settles (and never shown again meanwhile).
    private var uploadingRequestID: String?
    private var removeAfterUpload: Set<String> = []
    // Where the "while a reply is running" preference (Settings) is kept.
    private let preferences: UserDefaults
    var busySendBehavior: BusySendBehavior { BusySendBehavior.stored(in: preferences) }
    // Shared by compact and expanded presentations of this conversation.
    var draft = ""
    var draftAttachments: [ChatAttachment] = []
    // What the next message is about (Supervisor chat). SupervisorView owns
    // the rules (SupervisorComposerFocus); these carry its result to sends
    // and keep it, with the draft, across an app relaunch.
    var focusedCardID: String?
    var focusedThreadKey: String?
    var selectedCardID: String?
    var replyTarget: ChatReplyTarget?
    var draftReplySpans: [ReplySpan] = []

    func addReplySpan(_ span: ReplySpan) {
        if !draftReplySpans.contains(where: { $0.id == span.id }) {
            guard draftReplySpans.count < ReplySpan.maxSpansPerMessage else { return }
            draftReplySpans.append(span)
        }
        composerRevision += 1
    }

    func updateReplySpanAnswer(id: String, answer: String) {
        guard let idx = draftReplySpans.firstIndex(where: { $0.id == id }) else { return }
        draftReplySpans[idx].answer = String(answer.prefix(ReplySpan.maxAnswerLength))
    }

    func removeReplySpan(id: String) {
        draftReplySpans.removeAll { $0.id == id }
        composerRevision += 1
    }

    func clearReplySpans() {
        guard !draftReplySpans.isEmpty else { return }
        draftReplySpans = []
        composerRevision += 1
    }
    private(set) var remoteThreadMessages: [String: [ChatMessage]] = [:]
    private(set) var loadingThreadRoots: Set<String> = []
    // Recent turns' focus, by turn id, for Retry and resends (kept across
    // relaunch with the draft; bounded).
    @ObservationIgnored private var turnFocus: [ChatComposerState.TurnFocus] = []
    private(set) var composerFocusRequest = 0
    private(set) var composerRevision = 0
    private(set) var historyStatus: HistoryStatus = .unknown
    private(set) var isRefreshingHistory = false
    private(set) var isLoadingOlder = false
    private(set) var olderHistoryError: String?
    private(set) var nextBefore: String?

    private let client: DaemonClient
    private let store: ChatHistoryStore
    private let nodeID: String
    private let legacyConversationKey: String?
    // Responses can land out of order; one older than the last applied
    // refresh must not replace it.
    @ObservationIgnored private var refreshIssued = 0
    @ObservationIgnored private var refreshApplied = 0
    @ObservationIgnored private var activeRefreshes = 0
    @ObservationIgnored private var didLoadOlder = false
    @ObservationIgnored private var forgotten = false
    // Finds replies whose stream was lost (see ChatTurnRecovery) while the
    // app is active. Polls history; never holds a stream in the background.
    @ObservationIgnored private var recoveryTask: Task<Void, Never>?
    @ObservationIgnored private var recoveryToken = UUID()
    @ObservationIgnored private var lastPage: ConversationPage?
    /// The last history read main answered, and since when it has not.
    private(set) var lastSyncAt: Date?
    private(set) var offlineSince: Date?
    // The reply whose `/message` stream is open now, and how to close it.
    @ObservationIgnored private var openStream: (replyID: UUID, close: @Sendable () -> Void)?
    // The reply streaming now and its turn id (nil when main can't know it),
    // the one Send Now interrupts.
    @ObservationIgnored private var runningReply: (replyID: UUID, requestID: String?)?
    // Between `enterBackground` and the next `resume`.
    @ObservationIgnored private var isAway = false

    init(thread: ConversationThread, client: DaemonClient, store: ChatHistoryStore, nodeID: String,
         conversationID: String = "main", isReadOnly: Bool = false, preferences: UserDefaults = .standard) {
        self.preferences = preferences
        self.thread = thread
        self.conversationID = conversationID
        self.isReadOnly = isReadOnly
        self.client = client
        self.store = store
        self.nodeID = nodeID
        // See DaemonClient.sendMessageStreaming: keeps an older main from
        // putting the supervisor chat in the same session as Chat.
        self.legacyConversationKey = thread == .supervisor ? "mobile-supervisor" : nil
        // A turn sent but never confirmed gets its full images back, so it
        // can still be resent (the history keeps only previews).
        let sending = isReadOnly ? [] : store.loadSending(nodeID: nodeID)
        self.messages = ChatHistoryCodec.restored(ChatConversation.rehydrated(store.load(nodeID: nodeID), sending: sending))
        self.sendingImages = sending
        self.savedSending = sending
        // Messages queued before a quit that main never took come back with
        // their turn ids. They go once history says whether the hub keeps
        // the queue (uploadPending) or not (drainIfIdle).
        let restored = ChatConversation.restoredQueue(isReadOnly ? [] : store.loadQueued(nodeID: nodeID))
        self.queue = restored
        self.savedQueued = ChatConversation.pendingQueue(restored, hubQueueAvailable: false)
        // The unsent draft and reply target, as the app left them.
        if !isReadOnly, let saved = ChatComposerState.decode(store.loadComposer(nodeID: nodeID)) {
            self.draft = saved.draft
            self.focusedCardID = saved.focusedCardID
            self.focusedThreadKey = saved.focusedCardID == nil ? saved.focusedThreadKey : nil
            self.selectedCardID = saved.selectedCardID
            self.turnFocus = saved.turns ?? []
        }
    }

    private func recordFocus(_ focus: ChatTurnFocus, for requestID: String) {
        turnFocus = ChatComposerState.recording(.init(requestID: requestID, cardID: focus.cardID, threadKey: focus.threadKey),
                                                in: turnFocus, retryable: retryableTurnIDs)
    }

    // Turns that can still be sent again: failed (Try again), never
    // confirmed by main, or queued. Their focus is never aged out.
    private var retryableTurnIDs: Set<String> {
        var ids = Set(messages.compactMap { message -> String? in
            guard message.role == .assistant,
                  message.isFailed || message.autoRetry || message.deliveryUnknown || (message.isStreaming && !message.accepted)
            else { return nil }
            return message.requestID
        })
        ids.formUnion(queue.items.map(\.requestID))
        return ids
    }

    private func focus(of requestID: String?) -> ChatTurnFocus? {
        guard let requestID, let turn = turnFocus.last(where: { $0.requestID == requestID }) else { return nil }
        return ChatTurnFocus(cardID: turn.cardID, threadKey: turn.threadKey)
    }

    // Writes the unsent draft and the reply target (text only: images stay
    // in memory, as before). Called on every persist and when backgrounded.
    func saveComposerState() {
        guard !isReadOnly, !forgotten else { return }
        store.saveComposer(nodeID: nodeID, state: ChatComposerState(
            draft: draft, focusedCardID: focusedCardID, focusedThreadKey: focusedThreadKey, selectedCardID: selectedCardID,
            turns: turnFocus.isEmpty ? nil : turnFocus).encoded())
    }

    // The queue's messages only this phone has. Without a hub queue that is
    // every item (an edit may have given a local item an origin); with one,
    // the items the hub has not accepted yet, never mirrored hub items.
    nonisolated static func pendingQueue(_ queue: QueuedTurnQueue<ChatQueuedPayload>, hubQueueAvailable: Bool) -> [SavedQueuedMessage] {
        queue.items.compactMap { item in
            guard !hubQueueAvailable || item.origin?.pendingUpload == true else { return nil }
            return SavedQueuedMessage(requestID: item.requestID, text: item.text, attachments: item.payload.attachments,
                                      focusedCardID: item.payload.focusedCardID, pendingUpload: item.origin?.pendingUpload == true,
                                      uploadAttempted: item.origin?.uploadAttempted == true, error: item.origin?.error,
                                      sendNext: item.origin?.sendNext == true ? true : nil,
                                      focusedThreadKey: item.payload.focusedThreadKey,
                                      replyToMessageId: item.payload.replyToMessageId,
                                      threadRootId: item.payload.threadRootId,
                                      inThreadOnly: item.payload.inThreadOnly ? true : nil)
        }
    }

    nonisolated static func restoredQueue(_ saved: [SavedQueuedMessage]) -> QueuedTurnQueue<ChatQueuedPayload> {
        var queue = QueuedTurnQueue<ChatQueuedPayload>()
        for message in saved where queue.item(requestID: message.requestID) == nil {
            queue.enqueue(text: message.text, payload: ChatQueuedPayload(attachments: message.attachments, focusedCardID: message.focusedCardID,
                                                                         focusedThreadKey: message.focusedThreadKey,
                                                                         replyToMessageId: message.replyToMessageId,
                                                                         threadRootId: message.threadRootId,
                                                                         inThreadOnly: message.inThreadOnly == true),
                          requestID: message.requestID,
                          origin: message.pendingUpload
                            ? QueuedOrigin(mine: true, pendingUpload: true, error: message.error, sendNext: message.sendNext == true,
                                           uploadAttempted: message.uploadAttempted)
                            : nil)
        }
        return queue
    }

    nonisolated static func rehydrated(_ entries: [SavedChatEntry], sending: [SavedSendingImages]) -> [SavedChatEntry] {
        guard !sending.isEmpty else { return entries }
        let images = Dictionary(sending.map { ($0.userID, $0.attachments) }, uniquingKeysWith: { first, _ in first })
        return entries.map { entry in
            guard entry.role == "user", let full = images[entry.id] else { return entry }
            var restored = entry
            restored.attachments = full
            return restored
        }
    }

    // The reply to this user line is still unconfirmed: on the wire and not
    // accepted, or "not sent" and waiting for its one resend.
    private func awaitsConfirmation(userID: UUID) -> Bool {
        guard let user = messages.firstIndex(where: { $0.id == userID }),
              let reply = messages[(user + 1)...].first(where: { $0.role == .assistant }) else { return false }
        // Kept while it can still be sent again: on the wire, delivery unknown,
        // or failed with Retry offered (whether or not its automatic resend
        // was used), until main accepts it or the owner discards it.
        return !reply.accepted && (reply.isStreaming || reply.deliveryUnknown || (reply.isFailed && reply.retrySafe))
    }

    // Writes the messages main has not taken yet whenever they change, so a
    // force-quit never loses one, with the full images of sent turns it has
    // not confirmed yet.
    private func persistQueue() {
        guard !forgotten, !isReadOnly else { return }
        sendingImages.removeAll { !awaitsConfirmation(userID: $0.userID) }
        let pending = Self.pendingQueue(queue, hubQueueAvailable: hubQueueAvailable)
        guard pending != savedQueued || sendingImages != savedSending else { return }
        savedQueued = pending
        savedSending = sendingImages
        store.saveQueued(nodeID: nodeID, items: pending, sending: sendingImages)
    }

    // MARK: - Sending

    var canSubmitDraft: Bool {
        let hasSpansWithAnswers = draftReplySpans.contains {
            !($0.answer?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        }
        return !isReadOnly
            && (!draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !draftAttachments.isEmpty || hasSpansWithAnswers)
            && draftAttachments.allSatisfy { $0.data != nil }
    }

    // MARK: - Queued messages

    private func isOnHub(_ item: QueuedChatSubmission?) -> Bool {
        hubQueueAvailable && item != nil && item?.origin?.pendingUpload != true
    }

    func removeQueuedSubmission(id: UUID) {
        guard let item = queue.item(id), !parallelRequests.contains(item.requestID) else { return }
        defer { persistQueue() }
        // On the wire now, or sent before without an answer: the hub may
        // have it, so it is removed there too (removeAfterUploads), never
        // only here where the hub would still run it.
        if hubQueueAvailable, item.requestID == uploadingRequestID || item.origin?.uploadAttempted == true {
            removeAfterUpload.insert(item.requestID)
            queue.remove(id)
            if queue.editingID == nil { queuedEditDraft = "" }
            uploadPending()
            return
        }
        if isOnHub(item) {
            // Removed here at once; the hub's answer (or a refresh) is final.
            let revision = item.origin?.revision
            queue.remove(id)
            if queue.editingID == nil { queuedEditDraft = "" }
            Task {
                do {
                    applyHubQueue(try await client.removeQueued(thread: thread, requestId: item.requestID, baseRevision: revision, conversationId: conversationID))
                } catch {
                    await refresh()
                    noteQueueError(item.requestID, error, fallback: "Couldn't reach main, so it is still queued.")
                }
            }
            return
        }
        guard queue.remove(id) != nil else { return }
        if queue.editingID == nil { queuedEditDraft = "" }
        drainIfIdle()
    }

    // Opens the inline editor. The queue waits at this message (it never
    // sends the old text, and nothing after it jumps ahead) until Save or
    // Cancel. On a hub queue the message is held there for this phone, so
    // no device runs or changes it meanwhile.
    @discardableResult
    func beginEditingQueued(id: UUID) -> Bool {
        // Not while its upload is on the wire, nor after one that got no
        // answer: the hub may already have it (and run it) without a hold.
        // Asking again settles that; once the hub confirms it, Edit holds it
        // there like any other waiting message.
        if hubQueueAvailable, let item = queue.item(id), item.origin?.pendingUpload == true, item.origin?.uploadAttempted == true {
            uploadPending()
            return false
        }
        guard !isReadOnly, let item = queue.item(id), item.origin?.heldBy == nil, item.requestID != uploadingRequestID,
              !parallelRequests.contains(item.requestID), let text = queue.beginEditing(id) else { return false }
        queue.setOrigin(id) { $0.error = nil }
        queuedEditDraft = text
        editBaseRevision = item.origin?.revision
        if isOnHub(item) { holdWhileEditing(item) }
        return true
    }

    // Holds the item on the hub and renews the hold while the editor is
    // open. Refused (another device is editing it, or it already ran): the
    // editor closes and the row says why.
    private func holdWhileEditing(_ item: QueuedChatSubmission) {
        holdRenewal?.cancel()
        holdRenewal = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, self.queue.editingID == item.id else { return }
                do {
                    self.applyHubQueue(try await self.client.updateQueued(thread: self.thread, requestId: item.requestID, hold: true, conversationId: self.conversationID))
                } catch let refused as HubQueueRefused {
                    if self.queue.editingID == item.id {
                        self.queue.cancelEdit()
                        self.queuedEditDraft = ""
                    }
                    self.queue.setOrigin(item.id) { $0.error = refused.displayMessage }
                    return
                } catch {
                    // Offline: keep editing here; Save says if it can't reach main.
                }
                try? await Task.sleep(for: .seconds(45))
            }
        }
    }

    // Saves in place: same position, same turn id. Never sends by itself;
    // the queue continues only if nothing is running.
    @discardableResult
    func saveQueuedEdit() -> Bool {
        guard let id = queue.editingID, let item = queue.item(id) else { return false }
        defer { persistQueue() }
        var text = queuedEditDraft
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, !item.attachments.isEmpty {
            text = "Please describe the attached images."
        }
        let onHub = isOnHub(item)
        let revision = editBaseRevision ?? item.origin?.revision
        guard queue.saveEdit(id, text: text) else { return false }
        queuedEditDraft = ""
        editBaseRevision = nil
        holdRenewal?.cancel()
        if onHub {
            let saved = queue.item(id)?.text ?? text
            Task {
                do {
                    applyHubQueue(try await client.updateQueued(thread: thread, requestId: item.requestID, text: saved, hold: false,
                                                                baseRevision: revision, conversationId: conversationID))
                } catch {
                    // Not saved: show what main has, and why.
                    await refresh()
                    noteQueueError(item.requestID, error, fallback: "Couldn't reach main, so your edit wasn't saved.")
                }
            }
        } else if item.origin?.pendingUpload == true {
            queue.setOrigin(id) { $0.error = nil }
            uploadPending()
        } else {
            drainIfIdle()
        }
        return true
    }

    func cancelQueuedEdit() {
        let item = queue.editingID.flatMap { queue.item($0) }
        queue.cancelEdit()
        queuedEditDraft = ""
        editBaseRevision = nil
        holdRenewal?.cancel()
        if isOnHub(item), let item {
            Task { applyHubQueue(try? await client.updateQueued(thread: thread, requestId: item.requestID, hold: false, conversationId: conversationID)) }
        }
        // A message not yet on the hub waited for its editor; deliver it now.
        if hubQueueAvailable { uploadPending() }
        drainIfIdle()
    }

    func canRunQueuedInParallel(id: UUID) -> Bool {
        guard thread == .supervisor, !isReadOnly, !forgotten, let item = queue.item(id),
              isOnHub(item), queue.editingID != id, item.origin?.heldBy == nil, item.sendNow == nil else { return false }
        return !parallelRequests.contains(item.requestID)
    }

    func runQueuedInParallel(id: UUID) async {
        guard canRunQueuedInParallel(id: id), let item = queue.item(id) else { return }
        parallelRequests.insert(item.requestID)
        defer { parallelRequests.remove(item.requestID) }
        do {
            applyHubQueue(try await client.runQueuedInParallel(thread: thread, requestId: item.requestID, conversationId: conversationID))
        } catch let refusal as HubQueueRefused {
            queue.setOrigin(id) { $0.error = refusal.displayMessage }
        } catch {
            queue.setOrigin(id) { $0.error = "Couldn't confirm that this message started in parallel. Refresh and try again." }
        }
        await refresh()
    }

    func runAllQueuedInParallel() async {
        let eligible = queue.items.filter { canRunQueuedInParallel(id: $0.id) }.map(\.id)
        for id in eligible {
            await runQueuedInParallel(id: id)
        }
    }

    func stopParallelTurn(requestID: String) async {
        guard !isReadOnly, !forgotten, hubParallelRunning.contains(where: { $0.requestId == requestID }),
              parallelStopOutcomes[requestID]?.settlesNext != true, parallelRequests.insert(requestID).inserted else { return }
        defer { parallelRequests.remove(requestID) }
        let outcome = await client.interruptTurn(thread: thread, requestId: requestID, conversationId: conversationID)
        guard !forgotten, hubParallelRunning.contains(where: { $0.requestId == requestID }) else { return }
        parallelStopOutcomes[requestID] = outcome
        await refresh()
    }

    func canSendQueuedNow(id: UUID) -> Bool {
        guard !isReadOnly, !forgotten, let item = queue.item(id),
              !parallelRequests.contains(item.requestID) else { return false }
        if hubQueueAvailable && (item.origin?.pendingUpload == true || item.origin?.heldBy != nil) { return false }
        return queue.canSendNow(id)
    }

    // "Send now": the message moves to the front and main is asked to stop
    // the running reply. It goes next whatever main answers; its row says
    // what main confirmed. Repeated taps while that is settling do nothing.
    // On a hub queue the hub moves it and stops whatever runs now, whichever
    // device sent that.
    func sendQueuedNow(id: UUID) async {
        guard !isReadOnly, !forgotten else { return }
        if let item = queue.item(id), isOnHub(item) {
            guard canSendQueuedNow(id: id), queue.beginHubSendNow(id) else { return }
            do {
                let (outcome, snapshot) = try await client.sendQueuedNow(thread: thread, requestId: item.requestID, conversationId: conversationID)
                queue.applyInterrupt(id, outcome: outcome)
                applyHubQueue(snapshot)
            } catch let refused as HubQueueRefused {
                queue.clearSendNow(id)
                queue.setOrigin(id) { $0.error = refused.displayMessage }
                await refresh()
            } catch {
                queue.applyInterrupt(id, outcome: .unreachable)
            }
            return
        }
        let target = interruptTarget
        switch queue.beginSendNow(id, replyRunning: target.running, runningRequestID: target.requestID) {
        case .ignored, .cannotInterrupt:
            return
        case .sendNext:
            drainIfIdle()
        case .interrupt(let requestID):
            let outcome = await client.interruptTurn(thread: thread, requestId: requestID, conversationId: conversationID)
            queue.applyInterrupt(id, outcome: outcome)
            // A detached turn that just stopped: learn it now, so the
            // correction goes at once instead of at the next poll.
            if hasDetachedTurn { await refresh() }
            drainIfIdle()
        }
    }

    // The reply main is actually running. A reply whose stream was lost while
    // main kept working (detached) runs ahead of anything sent after it, so
    // it is the one to stop -- not a later message waiting behind it on main.
    // Otherwise, the reply streaming now.
    var interruptTarget: (running: Bool, requestID: String?) {
        if let detached = messages.first(where: { $0.role == .assistant && $0.isDetached && $0.requestID != nil }) {
            return (true, detached.requestID)
        }
        if let running = runningReply { return (true, running.requestID) }
        return (false, nil)
    }

    // The hub's queue, as the newest history page or a queue request
    // returned it. nil (an older hub) leaves the phone's own queue alone.
    private func applyHubQueue(_ snapshot: HubQueueSnapshot?) {
        mirrorHub(snapshot)
        uploadPending()
        startRecoveryIfNeeded()
    }

    private func mirrorHub(_ snapshot: HubQueueSnapshot?) {
        guard let snapshot, !forgotten else { return }
        // Older than what is shown (a slow refresh crossed a newer change).
        if let shown = queue.hubRevision, snapshot.revision < shown { return }
        if !hubQueueAvailable {
            // Anything queued here before the hub was known goes to the hub.
            for item in queue.items where item.origin == nil {
                queue.setOrigin(item.id) { $0.pendingUpload = true; $0.mine = true }
            }
            hubQueueAvailable = true
        }
        hubRunning = snapshot.primaryRunning
        hubParallelRunning = snapshot.parallelRunning
        let currentParallelIDs = Set(hubParallelRunning.map(\.requestId))
        parallelStopOutcomes = parallelStopOutcomes.filter { currentParallelIDs.contains($0.key) }
        // Every waiting message keeps its controls here, including one this
        // phone sent on a stream that the hub queued behind another turn.
        queue.mirror(snapshot, payload: { _ in ChatQueuedPayload(attachments: [], focusedCardID: nil) }, skip: removeAfterUpload)
        persistQueue()
        settleEnded(snapshot.ended ?? [])
    }

    // A reply whose stream was lost while its message waited on the hub, and
    // the message then left the queue without running (removed on another
    // device, stopped first): say so instead of "still working".
    private func settleEnded(_ ended: [HubQueueEnded]) {
        var changed = false
        for entry in ended {
            guard let index = messages.firstIndex(where: { $0.role == .assistant && $0.isDetached && $0.requestID == entry.requestId }) else { continue }
            messages[index].isDetached = false
            messages[index].isStreaming = false
            messages[index].activity = nil
            messages[index].text = entry.outcome == "stopped" ? Self.stoppedText
                : entry.outcome == "removed" ? Self.removedText
                : (entry.message ?? "This message was not run.")
            changed = true
        }
        if changed { persist() }
    }

    private static func neverReachedHub(_ error: Error) -> Bool {
        if case DaemonError.transport(let inner) = error { return HubUpload.neverSent(inner) }
        if case DaemonError.unreachableHost = error { return true }
        return HubUpload.neverSent(error)
    }

    static let removedText = "Removed from the queue before it ran. Nothing was sent to the agent."

    #if DEBUG
    // Tests: a reply whose stream was lost after main accepted it.
    func markDetachedForTesting(requestID: String) {
        guard let index = messages.firstIndex(where: { $0.role == .assistant && $0.requestID == requestID }) else { return }
        messages[index].isDetached = true
        messages[index].isStreaming = true
        messages[index].activity = ChatHistoryCodec.stillWorking
    }
    #endif

    private func noteQueueError(_ requestID: String, _ error: Error, fallback: String) {
        guard let item = queue.item(requestID: requestID) else { return }
        let text = (error as? HubQueueRefused)?.displayMessage ?? fallback
        queue.setOrigin(item.id) { $0.error = text }
        persistQueue()
    }

    // Sends messages the hub has not accepted yet, oldest first, each with
    // its own turn id: a resend after a lost answer is the same message, so
    // the hub keeps one. Offline, they wait here for the next refresh.
    private func uploadPending() {
        guard hubQueueAvailable, uploadTask == nil, !forgotten else { return }
        uploadTask = Task { [weak self] in
            await self?.removeAfterUploads()
            while let self, !self.forgotten,
                  let next = self.queue.nextUpload {
                self.uploadingRequestID = next.requestID
                // An earlier try that got no answer stays uncertain until the
                // hub itself answers, whatever this try's failure.
                let earlierUncertain = next.origin?.uploadAttempted == true
                self.queue.setOrigin(next.id) { $0.uploadAttempted = true }
                // On disk before the request goes: after a quit mid-upload,
                // removing it must still ask the hub.
                self.persistQueue()
                var offline = false
                do {
                    let (snapshot, interrupt) = try await self.client.enqueueMessage(
                        thread: self.thread, text: next.text, attachments: next.attachments,
                        focusedCardId: next.payload.focusedCardID, focusedThreadKey: next.payload.focusedThreadKey,
                        replyToMessageId: next.payload.replyToMessageId, threadRootId: next.payload.threadRootId,
                        inThreadOnly: next.payload.inThreadOnly,
                        replySpans: next.payload.replySpans,
                        requestId: next.requestID,
                        conversationId: self.conversationID, next: next.origin?.sendNext == true)
                    if next.origin?.sendNext == true {
                        // What the hub confirmed; it ran at once when nothing was running.
                        self.queue.setSendNowOutcome(next.id, interrupt ?? .nothingRunning)
                    }
                    // Checked against the newest snapshot shown, which may
                    // have arrived (without it) while this answer was late.
                    self.queue.acknowledgeUpload(next.id, revision: snapshot?.revision)
                    self.uploadingRequestID = nil
                    self.mirrorHub(snapshot)
                } catch let refused as HubQueueRefused where refused.code == "queue_full" {
                    // Full for now, not refused: it stays next to deliver and
                    // is tried again on the next refresh (nothing passes it).
                    offline = true
                    self.queue.setOrigin(next.id) { $0.uploadAttempted = false }
                } catch let refused as HubQueueRefused {
                    self.queue.setOrigin(next.id) { $0.error = refused.displayMessage; $0.uploadAttempted = false }
                } catch {
                    offline = true
                    if Self.neverReachedHub(error), !earlierUncertain { self.queue.setOrigin(next.id) { $0.uploadAttempted = false } }
                    // Not stopped: main was not reached. It is tried again.
                    if next.origin?.sendNext == true { self.queue.setSendNowOutcome(next.id, .unreachable) }
                }
                self.uploadingRequestID = nil
                await self.removeAfterUploads()
                self.persistQueue()
                if offline { break }
            }
            self?.uploadTask = nil
        }
    }

    // Removals made while their upload was on the wire: the hub may have the
    // message, so remove it there too. Offline, they wait for the next try.
    private func removeAfterUploads() async {
        for requestID in removeAfterUpload {
            do {
                mirrorHub(try await client.removeQueued(thread: thread, requestId: requestID, baseRevision: nil, conversationId: conversationID))
                removeAfterUpload.remove(requestID)
            } catch is HubQueueRefused {
                // Never reached the hub, or already ran: nothing left to remove.
                removeAfterUpload.remove(requestID)
            } catch {
                return
            }
        }
    }

    // Starts sending the queue when nothing is running: after an edit
    // closes, a removal, or a retry ends. A hub queue runs on the hub.
    // A reply whose stream was lost while main kept working (detached): main
    // still runs it. Messages wait here, not behind it on main, so Send Now
    // can still put a correction ahead of them; they go when it has ended.
    var hasDetachedTurn: Bool { messages.contains { $0.role == .assistant && $0.isDetached } }

    private func drainIfIdle() {
        guard !hubQueueAvailable, !isSending, !forgotten, !isReadOnly, !queue.isEmpty, !queue.isWaitingOnEdit, !hasDetachedTurn else { return }
        isSending = true
        Task {
            defer { isSending = false }
            await drainQueue()
        }
    }

    private func drainQueue() async {
        while !hubQueueAvailable, !forgotten, !hasDetachedTurn, let next = queue.takeNext() {
            appendTurn(text: next.text, attachments: next.attachments, requestID: next.requestID,
                       focus: ChatTurnFocus(cardID: next.payload.focusedCardID, threadKey: next.payload.focusedThreadKey,
                                            replyToMessageId: next.payload.replyToMessageId, threadRootId: next.payload.threadRootId,
                                            inThreadOnly: next.payload.inThreadOnly, replySpans: next.payload.replySpans))
            await streamReply(text: next.text, attachments: next.attachments, replyID: messages[messages.count - 1].id,
                              focus: ChatTurnFocus(cardID: next.payload.focusedCardID, threadKey: next.payload.focusedThreadKey,
                                                   replyToMessageId: next.payload.replyToMessageId, threadRootId: next.payload.threadRootId,
                                                   inThreadOnly: next.payload.inThreadOnly, replySpans: next.payload.replySpans))
        }
    }

    // Reserve the turn and reset the native editor in the same main-actor
    // transaction. Return-key and Send cannot race two unstructured tasks.
    //
    // Idle, it sends. While a reply runs (here or on the hub, or messages
    // still wait), the Settings preference decides -- Queue message (default)
    // or Send immediately -- and `override` is the composer's one-message
    // choice the other way ("Send anyway" / "Queue instead").
    @discardableResult
    func submitDraft(override: BusySendBehavior? = nil) -> Bool {
        guard canSubmitDraft else { return false }
        let rawText = draft
        let attachments = draftAttachments
        let spans = draftReplySpans
        let text: String = {
            let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return rawText }
            if !spans.isEmpty {
                return spans.compactMap { s -> String? in
                    let ans = s.answer?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                    guard !ans.isEmpty else { return nil }
                    if let n = s.itemNumber { return "\(n): \(ans)" }
                    return ans
                }.joined(separator: "; ")
            }
            return rawText
        }()
        let decision = SendDecision.resolve(busy: isBusy, preference: busySendBehavior, override: override)
        let activeReply = replyTarget
        if decision == .sendNext {
            guard !forgotten else { return false }
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            let effective = trimmed.isEmpty ? "Please describe the attached images." : trimmed
            draft = ""
            draftAttachments = []
            replyTarget = nil
            draftReplySpans = []
            composerRevision += 1
            saveComposerState()
            let id = queue.enqueue(text: effective, payload: ChatQueuedPayload(attachments: attachments, focusedCardID: focusedCardID, focusedThreadKey: focusedThreadKey,
                                                                               replyToMessageId: activeReply?.messageID, threadRootId: activeReply?.threadRootId, inThreadOnly: false, replySpans: spans),
                                   requestID: Self.newRequestID(),
                                   origin: hubQueueAvailable ? QueuedOrigin(mine: true, pendingUpload: true, sendNext: true) : nil)
            persistQueue()
            if hubQueueAvailable {
                // Shown first at once, asking; the hub's answer says what happened.
                queue.beginHubSendNow(id)
                uploadPending()
            } else {
                // Main keeps no queue: this phone's queue, front, then stop
                // the running reply (or say plainly that it can't be).
                Task { await sendQueuedNow(id: id) }
            }
            return true
        }
        // Busy, or messages are still waiting (one is being edited), here or
        // on the hub: this one goes after them, never ahead.
        if decision == .queue {
            let spans = draftReplySpans
            guard enqueueBehindWaiting(text, attachments: attachments, replyToMessageId: activeReply?.messageID, threadRootId: activeReply?.threadRootId, inThreadOnly: false, replySpans: spans) else { return false }
            draft = ""
            draftAttachments = []
            replyTarget = nil
            draftReplySpans = []
            composerRevision += 1
            saveComposerState()
            return true
        }
        let capturedFocus = ChatTurnFocus(cardID: focusedCardID, threadKey: focusedThreadKey,
                                          replyToMessageId: activeReply?.messageID, threadRootId: activeReply?.threadRootId, inThreadOnly: false, replySpans: spans)
        guard let turn = beginSend(text, attachments: attachments, focus: capturedFocus) else { return false }
        draft = ""
        draftAttachments = []
        replyTarget = nil
        draftReplySpans = []
        composerRevision += 1
        saveComposerState()
        Task { await finishSend(text: turn.text, attachments: attachments, replyID: turn.replyID, focus: capturedFocus) }
        return true
    }

    // Busy, or messages are still waiting (one may be open in its editor,
    // or main still runs a reply whose stream was lost): a new message goes
    // after them, never ahead. Every way of sending checks this, including
    // the approval bar's "yes NN" and a budget resend.
    private var mustQueue: Bool { isBusy }

    @discardableResult
    private func enqueueBehindWaiting(_ rawText: String, attachments: [ChatAttachment],
                                      replyToMessageId: String? = nil, threadRootId: String? = nil,
                                      inThreadOnly: Bool = false, replySpans: [ReplySpan] = []) -> Bool {
        let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !isReadOnly, !forgotten, !trimmed.isEmpty || !attachments.isEmpty else { return false }
        let effective = trimmed.isEmpty ? "Please describe the attached images." : trimmed
        queue.enqueue(text: effective, payload: ChatQueuedPayload(attachments: attachments, focusedCardID: focusedCardID, focusedThreadKey: focusedThreadKey,
                                                                  replyToMessageId: replyToMessageId, threadRootId: threadRootId, inThreadOnly: inThreadOnly, replySpans: replySpans),
                      requestID: Self.newRequestID(),
                      origin: hubQueueAvailable ? QueuedOrigin(mine: true, pendingUpload: true) : nil)
        persistQueue()
        if hubQueueAvailable { uploadPending() } else { drainIfIdle() }
        return true
    }

    func send(_ rawText: String, attachments: [ChatAttachment] = [],
              replyToMessageId: String? = nil, threadRootId: String? = nil,
              inThreadOnly: Bool = false) async {
        let resolvedRoot = threadRootId ?? replyToMessageId
        if mustQueue {
            enqueueBehindWaiting(rawText, attachments: attachments, replyToMessageId: replyToMessageId, threadRootId: resolvedRoot, inThreadOnly: inThreadOnly)
            return
        }
        let sendFocus = ChatTurnFocus(cardID: focusedCardID, threadKey: focusedThreadKey,
                                      replyToMessageId: replyToMessageId, threadRootId: resolvedRoot, inThreadOnly: inThreadOnly)
        guard let turn = beginSend(rawText, attachments: attachments, focus: sendFocus) else { return }
        await finishSend(text: turn.text, attachments: attachments, replyID: turn.replyID, focus: sendFocus)
    }

    private var currentFocus: ChatTurnFocus {
        ChatTurnFocus(cardID: focusedCardID, threadKey: focusedThreadKey,
                      replyToMessageId: replyTarget?.messageID, threadRootId: replyTarget?.threadRootId, inThreadOnly: false)
    }

    private func beginSend(_ rawText: String, attachments: [ChatAttachment], focus: ChatTurnFocus? = nil) -> (text: String, replyID: UUID)? {
        let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !isReadOnly, !isSending, !forgotten, !trimmed.isEmpty || !attachments.isEmpty,
              attachments.allSatisfy({ $0.data != nil }) else { return nil }
        let text = trimmed.isEmpty ? "Please describe the attached images." : trimmed
        isSending = true
        appendTurn(text: text, attachments: attachments, focus: focus ?? currentFocus)
        return (text, messages[messages.count - 1].id)
    }

    // The user line and its reply placeholder, both named with the turn id
    // (a queued message keeps the one it was given when queued).
    private func appendTurn(text: String, attachments: [ChatAttachment], requestID: String = ChatConversation.newRequestID(),
                            focus: ChatTurnFocus = ChatTurnFocus()) {
        recordFocus(focus, for: requestID)
        var user = ChatMessage(role: .user, text: text, attachments: attachments)
        user.requestID = requestID
        user.replyToMessageId = focus.replyToMessageId
        user.replySpans = focus.replySpans.isEmpty ? nil : focus.replySpans
        user.threadRootId = focus.threadRootId
        user.inThreadOnly = focus.inThreadOnly ? true : nil
        var reply = ChatMessage(role: .assistant, text: "", isStreaming: true)
        reply.requestID = requestID
        reply.threadRootId = focus.threadRootId
        reply.inThreadOnly = focus.inThreadOnly ? true : nil
        messages.append(user)
        messages.append(reply)
        // Its images stay on disk in full until main confirms the turn.
        if !attachments.isEmpty, attachments.allSatisfy({ $0.data != nil }) {
            sendingImages.append(SavedSendingImages(userID: user.id, attachments: attachments))
        }
        persist()
    }

    static func newRequestID() -> String { "ios-" + UUID().uuidString.lowercased() }

    private func finishSend(text: String, attachments: [ChatAttachment], replyID: UUID, focus: ChatTurnFocus) async {
        defer { isSending = false }
        await streamReply(text: text, attachments: attachments, replyID: replyID, focus: focus)
        await drainQueue()
    }

    // Re-sends the user message that preceded a failed reply, replacing just
    // that failed bubble in place rather than appending a new one --
    // "stays in place", per DESIGN.md, not a fresh row at the bottom.
    func retry(_ failedMessage: ChatMessage) async {
        guard !isReadOnly else { return }
        guard let target = ChatRetry.target(failedID: failedMessage.id, in: messages, isSending: isSending) else { return }
        isSending = true
        defer { isSending = false }
        // The same id: if main did get the first try, it replays or follows
        // that turn instead of running it again. A turn main lost is new.
        let failed = messages[target.index]
        // About what it was about when first sent (kept across relaunch).
        // Unknown: about nothing in particular, never the item selected now.
        let turnTarget = focus(of: failed.requestID) ?? ChatTurnFocus()
        // Retrying a send whose delivery is unknown keeps its turn id: if main
        // did get it, it replays or follows that turn instead of running it again.
        var fresh = ChatMessage(role: .assistant, text: "", isStreaming: true)
        fresh.requestID = failed.newRequestOnRetry || failed.requestID == nil ? Self.newRequestID() : failed.requestID
        // The same turn main once said it never got: its automatic resend is
        // spent (this is it, or the owner's), and it is still checked on.
        fresh.receiptCheck = failed.receiptCheck && fresh.requestID == failed.requestID
        if fresh.requestID != failed.requestID,
           let userIndex = messages[..<target.index].lastIndex(where: { $0.role == .user }) {
            messages[userIndex].requestID = fresh.requestID
        }
        messages[target.index] = fresh
        if let id = fresh.requestID { recordFocus(turnTarget, for: id) }
        persist()
        await streamReply(text: target.userText, attachments: target.attachments, replyID: fresh.id, focus: turnTarget)
        await drainQueue()
    }

    // Turn ids already resent automatically once (this launch).
    @ObservationIgnored private var autoResent: Set<String> = []
    // Whether main answers GET …/turns (nil: not asked yet).
    @ObservationIgnored private var turnsRouteAvailable: Bool?

    // Asks main how each send it never confirmed stands and settles it on
    // screen. Nothing is resent here.
    private func reconcileUnknownTurns() async {
        guard turnsRouteAvailable != false else { return }
        let ids = messages.filter { ChatTurnRecovery.checksReceipt($0) }.compactMap(\.requestID)
        guard !ids.isEmpty else { return }
        let states: TurnStates?
        do { states = try await client.turnStates(thread: thread, conversationId: conversationID, ids: ids) }
        catch { return }   // unreachable: still unknown, asked again on the next check
        guard let states else { turnsRouteAvailable = false; return }
        turnsRouteAvailable = true
        let settled = ChatTurnRecovery.apply(states, to: messages)
        if settled != messages {
            messages = settled
            persist()
        }
        // Finished on main (a reply, or a stored failure): bring that record
        // here before the line goes.
        let finished = ids.filter { id in
            let state = states.state(of: id)
            let code = states.turns.first { $0.requestId == id }?.code
            return state == "done" || (state == "failed" && ChatTurnRecovery.queueEndText(code) == nil)
        }
        if !finished.isEmpty { await fetchFinishedRecords(Set(finished)) }
    }

    // Main says these turns finished. Their record (reply or failure) may be
    // past the newest page: refresh, then page back (at most 10 pages) until
    // it is here. Only then does the unknown-delivery line go; until then it
    // stays, and recovery keeps checking.
    private func fetchFinishedRecords(_ ids: Set<String>) async {
        func stored(_ id: String) -> Bool {
            messages.contains { $0.role == .assistant && $0.serverID != nil && $0.requestID == id }
        }
        // The local line main's record replaces: still unknown, or settled
        // here with wording that holds until the record says more.
        func placeholder(_ message: ChatMessage) -> Bool {
            message.role == .assistant && message.serverID == nil && (message.deliveryUnknown || message.isFailed)
        }
        await refresh()
        var pages = 0
        while pages < 10, nextBefore != nil, ids.contains(where: { id in !stored(id) && messages.contains { placeholder($0) && $0.requestID == id } }) {
            let hadError = olderHistoryError != nil
            await loadOlder()
            pages += 1
            if olderHistoryError != nil {
                // A background look, not one the owner asked for.
                if !hadError { olderHistoryError = nil }
                break
            }
        }
        let found = ids.filter(stored)
        guard !found.isEmpty else { return }
        messages.removeAll { placeholder($0) && ($0.requestID.map(found.contains) ?? false) }
        persist()
    }

    func requestComposerFocus() {
        composerFocusRequest += 1
    }

    private func streamReply(text: String, attachments: [ChatAttachment], replyID: UUID, focus: ChatTurnFocus = ChatTurnFocus()) async {
        var sawTerminalFrame = false
        var openedStream = false
        let requestID = messages.first(where: { $0.id == replyID })?.requestID
        // Set before any await, so a Send Now tap always sees this reply.
        // (A main that rejected turn ids answers an interrupt `.unsupported`.)
        runningReply = (replyID, requestID)
        defer { if runningReply?.replyID == replyID { runningReply = nil } }
        // Room to finish handing the turn to main if the app is backgrounded
        // right after Send. Ends at main's acknowledgement: the reply itself
        // never depends on staying awake.
        let grace = BackgroundTaskGuard(name: "chat-send")
        grace.begin(onExpire: {})
        defer { grace.end() }
        do {
            let stream = try await client.sendMessageStreaming(
                text: text, thread: thread, from: legacyConversationKey, sessionId: legacyConversationKey,
                attachments: attachments, conversationId: conversationID, focusedCardId: focus.cardID,
                focusedThreadKey: focus.threadKey,
                replyToMessageId: focus.replyToMessageId,
                threadRootId: focus.threadRootId,
                inThreadOnly: focus.inThreadOnly,
                replySpans: focus.replySpans,
                requestId: requestID
            )
            openedStream = true
            // Relayed so `enterBackground` can end this loop: a socket iOS
            // cut while the phone was locked may never report an error.
            let (events, relay) = AsyncThrowingStream<ChatEvent, Error>.makeStream()
            let pump = Task {
                do {
                    for try await event in stream { relay.yield(event) }
                    relay.finish()
                } catch {
                    relay.finish(throwing: error)
                }
            }
            relay.onTermination = { _ in pump.cancel() }
            openStream = (replyID, { relay.finish() })
            defer { if openStream?.replyID == replyID { openStream = nil } }
            // Coalesce high-frequency streaming deltas (~50ms cadence) so SwiftUI
            // re-layouts and Markdown re-parses stay bounded while keeping first
            // token instantaneous.
            var pendingDelta = ""
            var pendingDeltaReset = false
            var lastDeltaFlush = ContinuousClock.now - .milliseconds(100)
            func flushPendingDelta(into idx: Int) {
                guard !pendingDelta.isEmpty || pendingDeltaReset else { return }
                if pendingDeltaReset {
                    messages[idx].text = pendingDelta
                    pendingDeltaReset = false
                } else {
                    messages[idx].text += pendingDelta
                }
                pendingDelta = ""
                lastDeltaFlush = ContinuousClock.now
            }
            defer {
                if (!pendingDelta.isEmpty || pendingDeltaReset),
                   let idx = messages.firstIndex(where: { $0.id == replyID }) {
                    flushPendingDelta(into: idx)
                }
            }
            for try await event in events {
                guard let index = messages.firstIndex(where: { $0.id == replyID }) else { continue }
                switch event {
                case .delta(let frame):
                    // Text means main is running the turn, whatever frames
                    // came before it.
                    if !messages[index].accepted { messages[index].accepted = true }
                    // Accepted after the app left: let go now, as
                    // enterBackground does, rather than suspend on it.
                    if isAway {
                        flushPendingDelta(into: index)
                        relay.finish()
                    }
                    // The working line stays under the text received so far
                    // until `final` (DESIGN.md); tokens don't clear it.
                    if frame.reset {
                        pendingDelta = frame.text
                        pendingDeltaReset = true
                    } else {
                        pendingDelta += frame.text
                    }
                    if ContinuousClock.now - lastDeltaFlush >= .milliseconds(50) {
                        flushPendingDelta(into: index)
                    }
                case .final(let frame):
                    flushPendingDelta(into: index)
                    sawTerminalFrame = true
                    if let reply = frame.reply, !reply.isEmpty {
                        messages[index].text = reply
                    } else if messages[index].text.isEmpty {
                        messages[index].text = "(no reply)"
                    }
                    if let agents = frame.dispatchedAgents, !agents.isEmpty {
                        messages[index].dispatchedAgents = agents
                    }
                    if let media = frame.media, !media.isEmpty {
                        messages[index].media = media
                    }
                    if let cards = frame.decisionCards, !cards.isEmpty {
                        messages[index].decisionCards = cards
                    }
                    messages[index].isStreaming = false
                    messages[index].activity = nil
                case .failure(let frame):
                    flushPendingDelta(into: index)
                    sawTerminalFrame = true
                    if frame.code == "stopped" {
                        // Send Now stopped it: not a fault, nothing to retry.
                        stopped(replyID)
                    } else if frame.code == "removed" {
                        // Taken out of the hub's queue (here or on another device).
                        messages[index].text = Self.removedText
                        messages[index].isStreaming = false
                        messages[index].activity = nil
                    } else {
                        fail(
                            replyID,
                            text: (frame.error ?? "OpenAGI couldn't finish.") + " Check the conversation before sending again.",
                            errorCode: frame.code
                        )
                    }
                case .status(let frame):
                    flushPendingDelta(into: index)
                    if messages[index].isStreaming, let label = frame.activityLabel {
                        messages[index].activity = label
                    }
                    // Each tool call the turn makes, in order: main sends one
                    // `tool` frame per call, so a repeat is another call.
                    if messages[index].isStreaming, let tool = frame.tool?.trimmingCharacters(in: .whitespacesAndNewlines),
                       !tool.isEmpty {
                        messages[index].tools.append(ChatToolStep(name: tool, ok: nil))
                    }
                case .session:
                    // Main has the turn: from here on it is never lost.
                    messages[index].accepted = true
                    grace.end()
                    persist()
                    if isAway { relay.finish() }
                }
            }
            // The daemon closes the stream only after `final` or `failure`;
            // anything else is a dropped connection mid-reply.
            if !sawTerminalFrame { await connectionLost(replyID) }
        } catch let error as DaemonError {
            if !sawTerminalFrame {
                if !openedStream, error.isRejection {
                    fail(replyID, text: ChatErrorCopy.message(for: error),
                         retrySafe: error == .agentHostDisabled || error == .imagesUnsupported)
                } else {
                    await connectionLost(replyID)
                }
            }
        } catch {
            if !sawTerminalFrame { await connectionLost(replyID) }
        }
        persist()
        // Away, nothing polls: `resume` catches up on return.
        guard !isAway else { return }
        await reconcileUnknownTurns()
        await refresh()
        startRecoveryIfNeeded()
    }

    // The stream went before `final`/`failure`. With turn ids main can say
    // what happened, so never ask the person to guess:
    // - accepted: main keeps working; find the reply in history.
    // - not confirmed: resending the same id is safe; do it once, offer Retry.
    // A main without turn ids keeps the old "check before resending".
    private func connectionLost(_ replyID: UUID) async {
        guard let before = messages.firstIndex(where: { $0.id == replyID }) else { return }
        let hasTurnID = messages[before].requestID != nil
        let mainSupportsTurnIDs = !(await client.turnIdsUnsupported)
        // Re-read: the list can change while this awaited.
        guard let index = messages.firstIndex(where: { $0.id == replyID }) else { return }
        if hasTurnID && mainSupportsTurnIDs {
            if messages[index].accepted {
                messages[index].isDetached = true
                messages[index].activity = ChatHistoryCodec.stillWorking
            } else {
                // Not "not sent": main may have it and only the answer was
                // lost. Delivery is unknown until main's history (by this
                // turn id) says; nothing is resent before that check.
                let images = messages[..<index].last(where: { $0.role == .user })?.attachments ?? []
                messages[index].text = ChatHistoryCodec.unknownDeliveryText
                messages[index].isStreaming = false
                messages[index].activity = nil
                messages[index].isFailed = false
                messages[index].deliveryUnknown = true
                messages[index].retrySafe = images.allSatisfy { $0.data != nil }
            }
        } else {
            fail(replyID, text: Self.connectionLostText)
        }
    }

    static let connectionLostText = "Connection lost. This turn may still be running or may have finished. Check the conversation before sending again."

    // Opening the chat, or the app becoming active: catch up with main,
    // keep finding replies whose stream was lost, and resend (once, same id)
    // a send main never confirmed.
    func resume() async {
        isAway = false
        await refresh()
        await reconcileUnknownTurns()
        startRecoveryIfNeeded()
        await resendNeverReceivedOnce()
        drainIfIdle()
    }

    // A send main's history shows it never got: resend it once, under the
    // same turn id (main runs a turn id at most once), as soon as main is
    // reachable. A second failure stays on screen with Retry.
    private func resendNeverReceivedOnce() async {
        guard historyStatus == .synced, !isSending,
              let pending = messages.first(where: { $0.isFailed && $0.autoRetry && $0.retrySafe }) else { return }
        if let index = messages.firstIndex(where: { $0.id == pending.id }) {
            messages[index].autoRetry = false
        }
        // Once per turn id: a flaky connection must not resend in a loop.
        if let id = pending.requestID, !autoResent.insert(id).inserted { persist(); return }
        await retry(pending)
    }

    // Stops polling when the app leaves the foreground; `resume` restarts it.
    func pauseRecovery() {
        recoveryTask?.cancel()
        recoveryTask = nil
    }

    // The app went to the background (locked, or another app). iOS suspends
    // it within seconds, and a stream it cut can look open on return, so
    // a reply main has accepted leaves the stream now and is found again in
    // history on `resume`. A send main has not confirmed keeps its stream:
    // the background grace period exists to finish handing it over.
    func enterBackground() {
        isAway = true
        saveComposerState()
        pauseRecovery()
        guard let open = openStream,
              messages.first(where: { $0.id == open.replyID })?.accepted == true else { return }
        open.close()
    }

    // Detached replies to find again, or hub-queued work still waiting or
    // running (in case /events is down): keep checking while active.
    // Also while history can't be read (so "retrying" is true) and while
    // main runs a turn here (so the status line follows it if /events drops).
    var needsPolling: Bool {
        messages.contains(where: { $0.isDetached || ChatTurnRecovery.checksReceipt($0) }) || (hubQueueAvailable && (!queue.isEmpty || hubRunning != nil || !hubParallelRunning.isEmpty || !removeAfterUpload.isEmpty))
            || offlineSince != nil || !(lastPage?.inFlight ?? []).isEmpty
    }

    private func startRecoveryIfNeeded() {
        guard recoveryTask == nil, !forgotten, !isAway, needsPolling else { return }
        let token = UUID()
        recoveryToken = token
        recoveryTask = Task { [weak self] in
            var delay: UInt64 = 2
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: delay * 1_000_000_000)
                // Re-check after waking: the reply may have arrived meanwhile
                // (another refresh, an /events update), or the chat was closed.
                guard let self, !Task.isCancelled, !self.forgotten, self.needsPolling else { break }
                await self.refresh()
                // Reconnected: ask main about unconfirmed sends; one it never
                // got goes again (same id).
                await self.reconcileUnknownTurns()
                await self.resendNeverReceivedOnce()
                delay = min(delay * 2, 15)
            }
            if self?.recoveryToken == token { self?.recoveryTask = nil }
        }
    }

    static let stoppedText = "Stopped so your next message could go first. Anything already under way may have finished; nothing was undone."

    // A reply stopped by Send Now keeps what had streamed so far.
    private func stopped(_ replyID: UUID) {
        guard let index = messages.firstIndex(where: { $0.id == replyID }) else { return }
        let partial = messages[index].text.trimmingCharacters(in: .whitespacesAndNewlines)
        messages[index].text = partial.isEmpty ? Self.stoppedText : partial + "\n\n" + Self.stoppedText
        messages[index].isStreaming = false
        messages[index].activity = nil
        messages[index].isFailed = false
    }

    private func fail(_ replyID: UUID, text: String, retrySafe: Bool = false, errorCode: String? = nil) {
        guard let index = messages.firstIndex(where: { $0.id == replyID }) else { return }
        messages[index].text = text
        messages[index].isStreaming = false
        messages[index].activity = nil
        messages[index].isFailed = true
        messages[index].errorCode = errorCode
        messages[index].retrySafe = retrySafe
        // Main's own answer (or no turn ids at all): nothing left to ask.
        messages[index].receiptCheck = false
    }

    // MARK: - Shared history

    func refresh() async {
        guard !forgotten else { return }
        activeRefreshes += 1
        isRefreshingHistory = true
        defer {
            activeRefreshes -= 1
            isRefreshingHistory = activeRefreshes > 0
        }
        refreshIssued += 1
        let sequence = refreshIssued
        do {
            let (page, hubQueue) = try await client.conversationPageWithQueue(thread: thread, conversationId: conversationID)
            guard sequence > refreshApplied, !forgotten else { return }
            refreshApplied = sequence
            historyStatus = .synced
            lastSyncAt = Date()
            offlineSince = nil
            let pageIDs = Set(page.messages.map(\.id))
            let overlaps = messages.contains { message in
                message.serverID.map(pageIDs.contains) ?? false
            }
            lastPage = page
            let merged = ChatTurnRecovery.resolve(ChatHistoryMerge.merge(local: messages, server: page.messages), page: page,
                                                  concludeNeverReceived: turnsRouteAvailable == false)
            if merged != messages {
                messages = merged
                persist()
            }
            applyHubQueue(hubQueue)
            // A detached turn main has now finished (or stopped): what waited
            // here for it goes now.
            drainIfIdle()
            if !didLoadOlder || !overlaps {
                // Start at the returned page, not the oldest cached line:
                // time spent offline can leave an unloaded gap in between.
                nextBefore = page.nextBefore
                didLoadOlder = false
            }
        } catch DaemonError.notFound {
            guard sequence > refreshApplied, !forgotten else { return }
            refreshApplied = sequence
            historyStatus = .needsUpdate
            // No shared history on this main, so a lost reply can't be found
            // again: say so plainly, and don't offer a blind resend.
            for index in messages.indices where messages[index].isDetached || messages[index].deliveryUnknown {
                fail(messages[index].id, text: Self.connectionLostText)
                messages[index].isDetached = false
                messages[index].deliveryUnknown = false
            }
            for index in messages.indices where messages[index].receiptCheck {
                messages[index].receiptCheck = false
            }
            persist()
        } catch DaemonError.unauthorized {
            guard sequence > refreshApplied, !forgotten else { return }
            refreshApplied = sequence
            historyStatus = .needsPairing
        } catch {
            guard sequence > refreshApplied, !forgotten else { return }
            refreshApplied = sequence
            historyStatus = .offline
            offlineSince = offlineSince ?? Date()
            // Keep trying (with backoff) until main answers again.
            startRecoveryIfNeeded()
        }
    }

    // MARK: - Per-turn status (shared with the Mac: SupervisorTurnStatus)

    /// The turns main is running or holding here, from the newest page.
    var hubTurns: [HubTurnProgress] {
        (lastPage?.inFlight ?? []).map {
            HubTurnProgress(requestId: $0.requestId, stage: $0.stage ?? "model", queuedAt: $0.startedAt,
                            runningSince: $0.runningSince, updatedAt: $0.updatedAt, tool: $0.tool)
        }
    }

    /// Where the current turn stands, for the line above the composer. A
    /// reply streaming here has its own working line under it, so this is
    /// for everything else: a queued follow-up running on main, a turn from
    /// another device, a reply whose stream dropped, main out of reach.
    func turnStatus(now: Date = Date()) -> SupervisorTurnStatus {
        let local: LocalTurnPhase
        if let detached = messages.last(where: { $0.isDetached && $0.requestID != nil }) {
            local = .streamLost(requestId: detached.requestID, at: lastSyncAt ?? now)
        } else if isSending {
            local = .submitting
        } else {
            local = .idle
        }
        let link: HubLink = offlineSince.map { .unreachable(since: $0, lastSync: lastSyncAt) } ?? .reachable(lastSync: lastSyncAt)
        return SupervisorTurnStatus.make(local: local, hubTurns: hubTurns, link: link, now: now)
    }

    /// True while a reply streams into a bubble here (its own working line shows).
    var isStreamingHere: Bool { messages.contains(where: \.isStreaming) && !messages.contains(where: \.isDetached) }

    func loadOlder() async {
        guard !forgotten, !isLoadingOlder, let cursor = nextBefore else { return }
        isLoadingOlder = true
        olderHistoryError = nil
        defer { isLoadingOlder = false }
        do {
            let page = try await client.conversationMessages(thread: thread, before: cursor, conversationId: conversationID)
            guard !forgotten, nextBefore == cursor else { return }
            messages = ChatHistoryMerge.prependOlder(local: messages, server: page.messages, before: cursor)
            nextBefore = page.nextBefore
            didLoadOlder = true
            persist()
        } catch {
            guard !forgotten else { return }
            olderHistoryError = "Couldn't load earlier messages. Try again."
        }
    }

    /// Loads the full history (including archived messages) for a focused thread root.
    func loadThread(rootId: String) async {
        let cleanRoot = rootId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !forgotten, !cleanRoot.isEmpty, !loadingThreadRoots.contains(cleanRoot) else { return }
        loadingThreadRoots.insert(cleanRoot)
        defer { loadingThreadRoots.remove(cleanRoot) }
        do {
            let page = try await client.conversationThreadMessages(thread: thread, threadRootId: cleanRoot, limit: 100, conversationId: conversationID)
            guard !forgotten else { return }
            let converted = page.messages.map { item -> ChatMessage in
                var msg = ChatMessage(
                    role: item.role == .user ? .user : .assistant,
                    text: item.text,
                    isFailed: item.status == "failed",
                    errorCode: item.errorCode,
                    timestamp: item.at,
                    serverID: item.id,
                    sourceNodeId: item.sourceNodeId,
                    sourceName: item.sourceName,
                    attachments: item.attachments ?? [],
                    dispatchedAgents: item.dispatchedAgents,
                    media: item.media,
                    decisionCards: item.decisionCards
                )
                msg.threadRootId = item.threadRootId
                msg.replyToMessageId = item.replyToMessageId
                msg.replyToText = item.replyToText
                msg.replySpans = item.replySpans
                msg.inThreadOnly = item.inThreadOnly
                msg.threadDetail = item.threadDetail
                msg.autoLinkedThread = item.autoLinkedThread
                msg.threadTitle = item.threadTitle
                msg.threadRequestId = item.threadRequestId
                msg.threadReplyCount = item.threadReplyCount
                msg.threadLastReplyAt = item.threadLastReplyAt
                msg.threadLastReplyPreview = item.threadLastReplyPreview
                msg.threadHasDetail = item.threadHasDetail
                msg.requestID = item.requestId
                msg.tools = ChatToolStep.from(item.tools)
                return msg
            }
            remoteThreadMessages[cleanRoot] = converted
        } catch {
            // Keep any locally cached/live messages for this thread.
        }
    }

    // Called after every change that should outlive the app: a send, a
    // finished or failed reply, a retry, a merge. A reply still streaming is
    // written as stopped (see ChatHistoryCodec), so a process kill mid-reply
    // comes back as "Reply stopped when the app closed." with "Try again".
    func persist() {
        guard !forgotten else { return }
        store.save(nodeID: nodeID, entries: messages.map(ChatHistoryCodec.saved))
        persistQueue()
        saveComposerState()
    }

    // Stop late replies/history refreshes from writing while setup is open,
    // keeping the last saved conversation available if setup is cancelled.
    func suspend() {
        persist()
        pauseRecovery()
        uploadTask?.cancel()
        holdRenewal?.cancel()
        forgotten = true
    }

    // On revoke: the cache belongs to the pairing being forgotten, and a
    // reply still streaming must not write it back afterwards.
    func forget() {
        uploadTask?.cancel()
        holdRenewal?.cancel()
        hubRunning = nil
        hubParallelRunning = []
        parallelStopOutcomes = [:]
        parallelRequests = []
        draft = ""
        draftAttachments = []
        queue.removeAll()
        savedQueued = []
        sendingImages = []
        savedSending = []
        queuedEditDraft = ""
        focusedCardID = nil
        focusedThreadKey = nil
        selectedCardID = nil
        turnFocus = []
        composerRevision += 1
        pauseRecovery()
        forgotten = true
        messages = []
        nextBefore = nil
        olderHistoryError = nil
        store.delete()
    }
}
