import Foundation
import SupervisorChannelsKit

struct ChatToolStep: Equatable, Sendable {
    var name: String
    // nil: seen while the reply streamed; main has not said how it went.
    var ok: Bool?
    // It asked the owner for approval instead of running: never "done".
    var approval = false
}

extension ChatToolStep {
    static func from(_ tools: [ConversationTool]?) -> [ChatToolStep] {
        (tools ?? []).map { ChatToolStep(name: $0.name, ok: $0.approval == true ? nil : $0.ok, approval: $0.approval == true) }
    }
}

struct ChatMessage: Identifiable, Equatable, Sendable {
    enum Role: Equatable, Sendable { case user, assistant }
    let id: UUID
    var role: Role
    var text: String
    var isStreaming: Bool
    var isFailed: Bool
    var errorCode: String? = nil
    var retrySafe: Bool = true
    var timestamp: Date
    // The daemon's id once this line is known to be stored in the shared
    // thread; nil while it exists only on this phone.
    var threadRootId: String?
    var replyToMessageId: String?
    var replyToText: String?
    var replySpans: [ReplySpan]? = nil
    var inThreadOnly: Bool?
    var threadDetail: Bool?
    var autoLinkedThread: Bool?
    var threadTitle: String?
    var threadRequestId: String?
    var threadReplyCount: Int?
    var threadLastReplyAt: String?
    var threadLastReplyPreview: String?
    var threadHasDetail: Bool?
    var serverID: String?
    // Who sent a user line. Set only for lines read back from the daemon,
    // so the phone can say when a message came from another device.
    var sourceNodeId: String?
    var sourceName: String?
    var attachments: [ChatAttachment]
    // What the agent is doing while this reply streams ("Using fleet
    // status"). Never saved: it means nothing once the reply is done.
    var activity: String?
    // The tools this reply used, in order: added live from the stream's
    // status frames, then replaced by main's stored record (which says
    // whether each worked).
    var tools: [ChatToolStep] = []
    // Agents dispatched or nudged during this Supervisor reply.
    var dispatchedAgents: [DispatchedAgentRef]? = nil
    // Inline visual media attached to this assistant reply.
    var media: [InlineVisualItem]? = nil
    // Structured inline decision cards attached to this assistant reply.
    var decisionCards: [DecisionCardItem]? = nil
    // Turn recovery (mobile/PROTOCOL.md §3.1). The client's id for the turn,
    // on the user line and on the reply placeholder.
    var requestID: String?
    // Main accepted this turn (its `session` frame arrived).
    var accepted = false
    // Accepted, then the stream was lost: main is still working. The reply
    // keeps streaming state and is found again in history, never resent.
    var isDetached = false
    // Not confirmed by main before the connection went: resend once (same
    // id, so main never runs it twice) when the app is next active.
    var autoRetry = false
    // Main lost this turn before it finished (restart): a retry is a new turn.
    var newRequestOnRetry = false
    // Sent, but the connection went before OpenAGI confirmed it: delivery is
    // unknown until its history (by turn id) says whether it arrived. Not a
    // failure, and never resent before that check.
    var deliveryUnknown = false
    // OpenAGI once answered that it never got this turn (its id): the one
    // automatic resend is then used or due. Stays set across that resend and
    // a relaunch, so the resend never repeats, and OpenAGI is still asked
    // about the turn: a send that arrives late is shown as working, not as
    // "Not sent".
    var receiptCheck = false

    // Still waiting on OpenAGI's word about whether it got this turn.
    var awaitsReceipt: Bool { deliveryUnknown || (isFailed && (autoRetry || receiptCheck)) }

    init(id: UUID = UUID(), role: Role, text: String, isStreaming: Bool = false, isFailed: Bool = false,
         errorCode: String? = nil, timestamp: Date = Date(), serverID: String? = nil, sourceNodeId: String? = nil,
         sourceName: String? = nil, attachments: [ChatAttachment] = [], dispatchedAgents: [DispatchedAgentRef]? = nil,
         media: [InlineVisualItem]? = nil, decisionCards: [DecisionCardItem]? = nil) {
        self.id = id
        self.role = role
        self.text = text
        self.isStreaming = isStreaming
        self.isFailed = isFailed
        self.errorCode = errorCode
        self.timestamp = timestamp
        self.serverID = serverID
        self.sourceNodeId = sourceNodeId
        self.sourceName = sourceName
        self.attachments = attachments
        self.dispatchedAgents = dispatchedAgents
        self.media = media
        self.decisionCards = decisionCards
    }
}

// Converting between the bubble model and the saved file format.
enum ChatHistoryCodec {
    // What a reply that was still streaming becomes when it is saved: if the
    // app dies now, the next launch must not show a reply that will never
    // finish. Android says the same thing.
    static let stoppedText = "Reply stopped when the app closed."
    static let stillWorking = "Still working…"
    // Delivery unknown: the connection went before OpenAGI confirmed the send.
    static let unknownDeliveryText = "Not confirmed yet. Checking whether OpenAGI got it…"
    // Confirmed failure: OpenAGI's history shows it never arrived.
    static let unconfirmedText = "Not sent: OpenAGI didn't get it."

    static func saved(_ message: ChatMessage) -> SavedChatEntry {
        // A reply main has accepted is still coming: keep recovering it after
        // a relaunch instead of calling it stopped.
        if message.isStreaming, message.requestID != nil, message.accepted || message.isDetached {
            return SavedChatEntry(id: message.id, threadRootId: message.threadRootId, replyToMessageId: message.replyToMessageId, inThreadOnly: message.inThreadOnly, serverID: message.serverID, role: "assistant", at: message.timestamp,
                                  text: "", failed: false, retrySafe: false, requestID: message.requestID, detached: true,
                                  tools: savedTools(message))
        }
        // A send main never confirmed (cut off, or the app died mid-send):
        // delivery unknown, checked against main's history before any resend.
        if (message.isStreaming || message.deliveryUnknown), message.requestID != nil, !message.accepted {
            return SavedChatEntry(id: message.id, threadRootId: message.threadRootId, replyToMessageId: message.replyToMessageId, inThreadOnly: message.inThreadOnly, serverID: message.serverID, role: "assistant", at: message.timestamp,
                                  text: unknownDeliveryText, failed: false, retrySafe: true, requestID: message.requestID,
                                  deliveryUnknown: true, receiptCheck: message.receiptCheck ? true : nil)
        }
        let stopped = message.isStreaming && !message.isFailed
        return SavedChatEntry(
            id: message.id,
            threadRootId: message.threadRootId,
            replyToMessageId: message.replyToMessageId,
            replyToText: message.replyToText,
            inThreadOnly: message.inThreadOnly,
            threadDetail: message.threadDetail,
            autoLinkedThread: message.autoLinkedThread,
            threadTitle: message.threadTitle,
            threadRequestId: message.threadRequestId,
            threadReplyCount: message.threadReplyCount,
            threadLastReplyAt: message.threadLastReplyAt,
            threadLastReplyPreview: message.threadLastReplyPreview,
            threadHasDetail: message.threadHasDetail,
            serverID: message.serverID,
            role: message.role == .user ? "user" : "assistant",
            at: message.timestamp,
            text: stopped ? stoppedText : message.text,
            failed: message.isFailed || message.isStreaming,
            retrySafe: !message.isStreaming && message.retrySafe && message.attachments.isEmpty,
            errorCode: message.errorCode,
            sourceNodeId: message.sourceNodeId,
            sourceName: message.sourceName,
            attachments: message.attachments.isEmpty ? nil : message.attachments.map(\.previewOnly),
            requestID: message.requestID,
            autoRetry: message.autoRetry ? true : nil,
            newRequestOnRetry: message.newRequestOnRetry ? true : nil,
            receiptCheck: message.receiptCheck ? true : nil,
            tools: savedTools(message),
            dispatchedAgents: (message.dispatchedAgents?.isEmpty == false) ? message.dispatchedAgents : nil,
            media: (message.media?.isEmpty == false) ? message.media : nil,
            decisionCards: (message.decisionCards?.isEmpty == false) ? message.decisionCards : nil
        )
    }

    private static func savedTools(_ message: ChatMessage) -> [SavedChatTool]? {
        message.tools.isEmpty ? nil : message.tools.map { SavedChatTool(name: $0.name, ok: $0.ok, approval: $0.approval ? true : nil) }
    }

    static func message(_ entry: SavedChatEntry) -> ChatMessage {
        var message = ChatMessage(
            id: entry.id,
            role: entry.role == "user" ? .user : .assistant,
            text: entry.text,
            isFailed: entry.failed,
            errorCode: entry.errorCode,
            timestamp: entry.at,
            serverID: entry.serverID,
            sourceNodeId: entry.sourceNodeId,
            sourceName: entry.sourceName,
            attachments: entry.attachments ?? []
        )
        message.retrySafe = entry.retrySafe ?? !entry.failed
        message.threadRootId = entry.threadRootId
        message.replyToMessageId = entry.replyToMessageId
        message.replyToText = entry.replyToText
        message.inThreadOnly = entry.inThreadOnly
        message.threadDetail = entry.threadDetail
        message.autoLinkedThread = entry.autoLinkedThread
        message.threadTitle = entry.threadTitle
        message.threadRequestId = entry.threadRequestId
        message.threadReplyCount = entry.threadReplyCount
        message.threadLastReplyAt = entry.threadLastReplyAt
        message.threadLastReplyPreview = entry.threadLastReplyPreview
        message.threadHasDetail = entry.threadHasDetail
        message.requestID = entry.requestID
        message.autoRetry = entry.autoRetry ?? false
        message.newRequestOnRetry = entry.newRequestOnRetry ?? false
        message.receiptCheck = entry.receiptCheck ?? false
        message.tools = (entry.tools ?? []).map { ChatToolStep(name: $0.name, ok: $0.ok, approval: $0.approval == true) }
        message.dispatchedAgents = (entry.dispatchedAgents?.isEmpty == false) ? entry.dispatchedAgents : nil
        message.media = (entry.media?.isEmpty == false) ? entry.media : nil
        message.decisionCards = (entry.decisionCards?.isEmpty == false) ? entry.decisionCards : nil
        if entry.deliveryUnknown == true, entry.requestID != nil {
            message.deliveryUnknown = true
            message.isFailed = false
            message.retrySafe = entry.retrySafe ?? true
        }
        if entry.detached == true, entry.requestID != nil {
            message.isStreaming = true
            message.isDetached = true
            message.accepted = true
            message.activity = stillWorking
        }
        return message
    }

    static func restored(_ entries: [SavedChatEntry]) -> [ChatMessage] {
        var messages = entries.map(message)
        for index in messages.indices where messages[index].role == .assistant && messages[index].isFailed && messages[index].retrySafe {
            guard let user = messages[..<index].last(where: { $0.role == .user }),
                  user.attachments.contains(where: { $0.data == nil }) else { continue }
            messages[index].retrySafe = false
            messages[index].text += "\n\nReattach the images to try again; saved previews can't be sent to the model."
        }
        return messages
    }
}

// Folds one page of the daemon's shared thread (`GET /conversations/:thread/
// messages`, oldest first) into what the phone already shows. The daemon is
// the source of truth for everything inside the page's time window; the
// phone keeps only what the daemon cannot know about:
//
// - lines older than the page (the cache holds more history than one page),
// - a reply still streaming, and the user line that asked for it,
// - a failed send with its "Try again", unless the daemon has since stored
//   a reply to that same question (a reply that stopped when the app closed
//   but finished on main),
// - lines newer than anything on the page (sent here; not stored there yet).
//
// Identity is kept stable across merges -- a line already tied to a server
// id, or a local line matched to one by role and text, keeps its UUID -- so
// refreshing never rebuilds the list under the reader's thumb.
enum ChatHistoryMerge {
    // How far a phone's clock may run ahead of main's and still let a local
    // line match the daemon's copy of it.
    static let clockSlack: TimeInterval = 5 * 60

    // An earlier page must not run through the latest-page reconciliation:
    // that would discard the newer server-backed messages already on screen.
    static func prependOlder(local: [ChatMessage], server: [ConversationMessage], before cursor: String) -> [ChatMessage] {
        var seen = Set(local.compactMap(\.serverID))
        var result = local
        for item in server {
            guard seen.insert(item.id).inserted else { continue }
            // The same turn's line by its id first (clocks may differ), then
            // by role, text and time.
            let byID = item.requestId.flatMap { id in
                result.firstIndex { $0.serverID == nil && !$0.isStreaming && !$0.isFailed && !$0.deliveryUnknown
                    && $0.role == role(item.role) && $0.requestID == id }
            }
            if let index = byID ?? result.firstIndex(where: {
                $0.serverID == nil && !$0.isStreaming && !$0.isFailed && !$0.deliveryUnknown
                    && $0.role == role(item.role) && normalized($0.text) == normalized(item.text)
                    && $0.attachments.map(\.id) == (item.attachments ?? []).map(\.id)
                    && abs(item.at.timeIntervalSince($0.timestamp)) <= clockSlack
            }) {
                result[index] = ChatMessage(id: result[index].id, role: role(item.role), text: item.text,
                                            errorCode: item.errorCode,
                                            timestamp: item.at, serverID: item.id,
                                            sourceNodeId: item.sourceNodeId, sourceName: item.sourceName,
                                            attachments: item.attachments ?? [],
                                            dispatchedAgents: item.dispatchedAgents,
                                            media: item.media,
                                            decisionCards: item.decisionCards)
                result[index].threadRootId = item.threadRootId
                result[index].replyToMessageId = item.replyToMessageId
                result[index].replyToText = item.replyToText
                result[index].inThreadOnly = item.inThreadOnly
                result[index].threadDetail = item.threadDetail
                result[index].autoLinkedThread = item.autoLinkedThread
                result[index].threadTitle = item.threadTitle
                result[index].threadRequestId = item.threadRequestId
                result[index].threadReplyCount = item.threadReplyCount
                result[index].threadLastReplyAt = item.threadLastReplyAt
                result[index].threadLastReplyPreview = item.threadLastReplyPreview
                result[index].threadHasDetail = item.threadHasDetail
                result[index].requestID = item.requestId
                result[index].tools = ChatToolStep.from(item.tools)
                continue
            }
            // A saved cache can include messages older than this page, with
            // a gap between it and the latest page. Insert into that gap,
            // keeping every existing message (including pending replies).
            let boundary = result.firstIndex(where: { $0.serverID == cursor }) ?? result.endIndex
            let index = result[..<boundary].firstIndex(where: { $0.timestamp > item.at }) ?? boundary
            var older = ChatMessage(role: role(item.role), text: item.text,
                                    errorCode: item.errorCode,
                                    timestamp: item.at,
                                    serverID: item.id, sourceNodeId: item.sourceNodeId, sourceName: item.sourceName,
                                    attachments: item.attachments ?? [],
                                    dispatchedAgents: item.dispatchedAgents,
                                    media: item.media,
                                    decisionCards: item.decisionCards)
            older.threadRootId = item.threadRootId
            older.replyToMessageId = item.replyToMessageId
            older.replyToText = item.replyToText
            older.inThreadOnly = item.inThreadOnly
            older.threadDetail = item.threadDetail
            older.autoLinkedThread = item.autoLinkedThread
            older.threadTitle = item.threadTitle
            older.threadRequestId = item.threadRequestId
            older.threadReplyCount = item.threadReplyCount
            older.threadLastReplyAt = item.threadLastReplyAt
            older.threadLastReplyPreview = item.threadLastReplyPreview
            older.threadHasDetail = item.threadHasDetail
            older.requestID = item.requestId
            older.tools = ChatToolStep.from(item.tools)
            result.insert(older, at: index)
        }
        return result
    }

    static func merge(local: [ChatMessage], server: [ConversationMessage]) -> [ChatMessage] {
        guard let oldest = server.first?.at, let newest = server.last?.at else { return local }
        let serverIDs = Set(server.map(\.id))
        var serverIndexForID: [String: Int] = [:]
        for index in server.indices where serverIndexForID[server[index].id] == nil {
            serverIndexForID[server[index].id] = index
        }

        // Local lines already tied to a server id.
        var uuidForServerID: [String: UUID] = [:]
        for message in local {
            if let serverID = message.serverID, serverIDs.contains(serverID) {
                uuidForServerID[serverID] = message.id
            }
        }

        // Match local-only lines to unclaimed server lines by role and text.
        var claimed = Set(uuidForServerID.keys)
        var matchedServerIndex: [UUID: Int] = [:]
        for message in local where message.serverID == nil && !message.isStreaming && !message.isFailed && !message.deliveryUnknown {
            let text = normalized(message.text)
            // The turn's own id when both sides have it; otherwise role and text.
            let byID = message.requestID.flatMap { id in
                server.indices.first { index in
                    !claimed.contains(server[index].id) && role(server[index].role) == message.role
                        && server[index].requestId == id
                }
            }
            guard let index = byID ?? server.indices.first(where: { index in
                let candidate = server[index]
                return !claimed.contains(candidate.id)
                    && role(candidate.role) == message.role
                    && normalized(candidate.text) == text
                    && message.attachments.map(\.id) == (candidate.attachments ?? []).map(\.id)
                    && candidate.at >= message.timestamp.addingTimeInterval(-clockSlack)
            }) else { continue }
            claimed.insert(server[index].id)
            uuidForServerID[server[index].id] = message.id
            matchedServerIndex[message.id] = index
        }

        var result: [(message: ChatMessage, sortKey: Date)] = []

        // Older than the page: the daemon said nothing about these.
        for message in local where message.timestamp < oldest && !message.isStreaming && !message.isFailed && !message.deliveryUnknown {
            if let serverID = message.serverID, serverIDs.contains(serverID) { continue }
            if matchedServerIndex[message.id] != nil { continue }
            result.append((message, message.timestamp))
        }

        for item in server {
            var message = ChatMessage(
                id: uuidForServerID[item.id] ?? UUID(),
                role: role(item.role),
                text: item.text,
                errorCode: item.errorCode,
                timestamp: item.at,
                serverID: item.id,
                sourceNodeId: item.sourceNodeId,
                sourceName: item.sourceName,
                attachments: (item.attachments ?? []).map { preview in
                    local.first(where: { $0.id == uuidForServerID[item.id] })?.attachments.first(where: { $0.id == preview.id && $0.data != nil }) ?? preview
                },
                dispatchedAgents: item.dispatchedAgents,
                media: item.media,
                decisionCards: item.decisionCards
            )
            message.threadRootId = item.threadRootId
            message.replyToMessageId = item.replyToMessageId
            message.replyToText = item.replyToText
            message.inThreadOnly = item.inThreadOnly
            message.threadDetail = item.threadDetail
            message.autoLinkedThread = item.autoLinkedThread
            message.threadTitle = item.threadTitle
            message.threadRequestId = item.threadRequestId
            message.threadReplyCount = item.threadReplyCount
            message.threadLastReplyAt = item.threadLastReplyAt
            message.threadLastReplyPreview = item.threadLastReplyPreview
            message.threadHasDetail = item.threadHasDetail
            message.requestID = item.requestId
            message.tools = ChatToolStep.from(item.tools)
            result.append((message, item.at))
        }

        // Inside or after the page's window, local-only lines survive only
        // when the daemon cannot know about them yet.
        // Streaming and failed lines are always decided here, whatever their
        // time: a failed reply's clock can read earlier than the page.
        for (position, message) in local.enumerated()
        where message.timestamp >= oldest || message.isStreaming || message.isFailed || message.deliveryUnknown {
            if message.serverID != nil || matchedServerIndex[message.id] != nil { continue }
            // The user line this one answers, if it is on the daemon's page:
            // matched just now, or already server-backed (a refresh that
            // landed mid-stream tied it to its server id).
            let askedAt = precedingUserIndex(position, in: local).flatMap { index in
                local[index].serverID.flatMap { serverIndexForID[$0] } ?? matchedServerIndex[local[index].id]
            }
            if message.isStreaming {
                // Main already stored this turn's reply (or its failure):
                // that copy is on the page, so the placeholder would repeat it.
                if message.role == .assistant, let id = message.requestID,
                   server.contains(where: { $0.role == .assistant && $0.requestId == id }) { continue }
                result.append((message, .distantFuture))
            } else if message.isFailed || message.deliveryUnknown {
                // Unknown delivery is pending, like a failure: kept until main's
                // reply to that very turn is on the page (recovery then decides).
                if message.role == .assistant, let id = message.requestID,
                   server.contains(where: { $0.role == .assistant && $0.requestId == id }) { continue }
                if message.role == .assistant, let asked = askedAt, hasReply(after: asked, in: server) { continue }
                let anchor = askedAt.map { max(server[$0].at, message.timestamp) } ?? message.timestamp
                result.append((message, anchor))
            } else if message.role == .user, let next = local[safe: position + 1], next.role == .assistant,
                      next.isStreaming || next.isFailed || next.deliveryUnknown, next.serverID == nil {
                // Asked, and its reply is still streaming or failed, and the
                // daemon has not stored the question: keep it beside its reply.
                result.append((message, next.isStreaming ? .distantFuture : message.timestamp))
            } else if message.timestamp > newest {
                result.append((message, message.timestamp))
            }
        }

        // Stable: equal keys keep insertion order (older, server, pending).
        return result.enumerated()
            .sorted { lhs, rhs in
                lhs.element.sortKey == rhs.element.sortKey ? lhs.offset < rhs.offset : lhs.element.sortKey < rhs.element.sortKey
            }
            .map(\.element.message)
    }

    private static func role(_ role: ConversationMessage.Role) -> ChatMessage.Role {
        role == .user ? .user : .assistant
    }

    private static func normalized(_ text: String) -> String {
        text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func precedingUserIndex(_ position: Int, in local: [ChatMessage]) -> Int? {
        guard position > 0 else { return nil }
        return local[..<position].lastIndex(where: { $0.role == .user })
    }

    // Whether the daemon stored an assistant line after the user line at
    // `index`, before the next user line.
    private static func hasReply(after index: Int, in server: [ConversationMessage]) -> Bool {
        for item in server[(index + 1)...] {
            if item.role == .user { return false }
            if item.role == .assistant { return true }
        }
        return false
    }
}

private extension Array {
    subscript(safe index: Int) -> Element? {
        indices.contains(index) ? self[index] : nil
    }
}

// After a history refresh, decides what each reply whose stream was lost
// (accepted by main, `isDetached`) has become. The page is the newest one;
// `inFlight` is nil from a main that cannot say which turns are running.
enum ChatTurnRecovery {
    // Matches the dashboard: a turn can run several provider hops and tools.
    static let staleAfter: TimeInterval = 30 * 60
    static let interruptedText = "This reply stopped before it finished (OpenAGI restarted)."
    static let staleText = "No reply yet. OpenAGI may still be working on it."

    // Phone and hub clocks can differ: a page "covers" a send only when its
    // oldest line is at least this much older than the send.
    static let clockMargin: TimeInterval = 60


    // Lines still asked about by turn id: delivery unknown, a resend due, or
    // "Not sent" after its one resend (a late arrival still shows as working),
    // the last only for as long as a turn could plausibly still turn up.
    static func checksReceipt(_ message: ChatMessage, now: Date = Date()) -> Bool {
        guard message.awaitsReceipt else { return false }
        if message.deliveryUnknown || message.autoRetry { return true }
        return now.timeIntervalSince(message.timestamp) < staleAfter
    }

    /// `concludeNeverReceived`: history may decide a send never arrived (only
    /// for a main without GET …/turns, which answers that exactly).
    static func resolve(_ messages: [ChatMessage], page: ConversationPage, now: Date = Date(),
                        concludeNeverReceived: Bool = true) -> [ChatMessage] {
        let running = Set((page.inFlight ?? []).map(\.requestId))
        var result: [ChatMessage] = []
        for var message in messages {
            // Delivery unknown, or marked never received (its one resend due
            // or used): main's history decides (it may have arrived late).
            if message.awaitsReceipt, let id = message.requestID {
                result.append(contentsOf: reconcileUnknown(message, id: id, page: page, running: running,
                                                           concludeNeverReceived: concludeNeverReceived))
                continue
            }
            guard message.isDetached, let id = message.requestID else { result.append(message); continue }
            // Main stored the reply (or its failure record): show that instead.
            if page.messages.contains(where: { $0.role == .assistant && $0.requestId == id }) { continue }
            if running.contains(id) {
                result.append(message)
                continue
            }
            let askedOnPage = page.messages.contains { $0.role == .user && $0.requestId == id }
            if askedOnPage && page.inFlight != nil {
                // Stored, not running, never answered: main lost it.
                result.append(failed(message, text: interruptedText, newRequest: true))
            } else if now.timeIntervalSince(message.timestamp) > staleAfter {
                result.append(failed(message, text: staleText, newRequest: false))
            } else {
                result.append(message)
            }
        }
        return result
    }

    // A send whose acknowledgment was lost, checked against main's history by
    // its turn id. Nothing is resent here; a send main never got is marked
    // for its one automatic resend under the same id (main runs it once).
    private static func reconcileUnknown(_ message: ChatMessage, id: String, page: ConversationPage, running: Set<String>,
                                         concludeNeverReceived: Bool) -> [ChatMessage] {
        // It went through and main answered: the stored reply shows instead.
        if page.messages.contains(where: { $0.role == .assistant && $0.requestId == id }) { return [] }
        var settled = message
        settled.deliveryUnknown = false
        // It went through and main is working on it.
        if running.contains(id) {
            settled.accepted = true
            settled.isDetached = true
            settled.isStreaming = true
            settled.isFailed = false
            settled.autoRetry = false
            settled.receiptCheck = false
            settled.text = ""
            settled.activity = ChatHistoryCodec.stillWorking
            return [settled]
        }
        let asked = page.messages.contains { $0.role == .user && $0.requestId == id }
        // Main stored it but is not running it and never answered: lost.
        if asked && page.inFlight != nil {
            return [failed(message, text: interruptedText, newRequest: true)]
        }
        // Only a page that reaches back past the send, from a main that lists
        // its running turns, can show it never arrived.
        let oldest = page.messages.map(\.at).min()
        let covers = page.nextBefore == nil || (oldest.map { $0 <= message.timestamp.addingTimeInterval(-clockMargin) } ?? false)
        if concludeNeverReceived && !asked && page.inFlight != nil && covers {
            return [neverReceived(message)]
        }
        return [message]
    }

    /// Settles sends whose delivery is unknown from main's own answer
    /// (GET …/turns). Never resends; marks a turn main never took for its one
    /// resend under the same id, and only while main runs nothing in the thread.
    static func apply(_ states: TurnStates, to messages: [ChatMessage]) -> [ChatMessage] {
        var result: [ChatMessage] = []
        for message in messages {
            guard message.awaitsReceipt, let id = message.requestID,
                  let state = states.state(of: id) else { result.append(message); continue }
            switch state {
            case "done":
                // Its reply is in main's history, maybe not on this phone yet:
                // the line stays until that record is here (see
                // ChatConversation.fetchFinishedRecords), never dropped blind.
                result.append(message)
            case "failed":
                let code = states.turns.first { $0.requestId == id }?.code
                if let text = queueEndText(code) {
                    // Left the hub's queue without running: no history record
                    // will replace this line, so it says what happened. A retry
                    // is a new turn, and only by the owner.
                    result.append(failed(message, text: text, newRequest: true))
                } else if code == "stopped" {
                    // Stopped from another device: before it ran (a queue
                    // record only) or while running (stored, with what it
                    // did). Main's answer doesn't say which, so this never
                    // claims nothing ran; the stored record, if any, replaces
                    // it (ChatConversation.fetchFinishedRecords). A retry is
                    // a new turn (the same id would only replay the stop).
                    result.append(failed(message, text: stoppedElsewhereText, newRequest: true))
                } else {
                    // A failure record is in history: kept until it is here.
                    result.append(message)
                }
            case "running", "queued":
                var working = message
                working.deliveryUnknown = false
                working.isFailed = false
                working.autoRetry = false
                working.receiptCheck = false
                working.accepted = true
                working.isDetached = true
                working.isStreaming = true
                working.text = ""
                working.activity = ChatHistoryCodec.stillWorking
                result.append(working)
            case "interrupted":
                result.append(failed(message, text: interruptedText, newRequest: true))
            case "unknown":
                guard states.active.isEmpty else { result.append(message); continue }
                result.append(neverReceived(message))
            default:
                result.append(message)
            }
        }
        return result
    }

    /// What a turn that left the hub's queue without running says (it has no
    /// history record). Nil for a failure main may have stored in history,
    /// including "stopped" (see `stoppedElsewhereText`).
    static func queueEndText(_ code: String?) -> String? {
        switch code {
        case "removed": return "Not sent: removed from the queue on another device."
        case "not_run": return "Not sent: the device that queued it was unpaired."
        default: return nil
        }
    }

    static let stoppedElsewhereText = "Stopped from another device. Anything already under way may have finished; nothing was undone."

    // Main says it has no trace of this turn: "Not sent". The first time,
    // its one automatic resend (same id) is due; after that resend (or the
    // owner's Retry) the line keeps being checked, never resent on its own.
    private static func neverReceived(_ message: ChatMessage) -> ChatMessage {
        var notSent = failed(message, text: ChatHistoryCodec.unconfirmedText, newRequest: false)
        notSent.autoRetry = message.receiptCheck ? (message.isFailed && message.autoRetry) : true
        notSent.receiptCheck = true
        return notSent
    }

    private static func failed(_ message: ChatMessage, text: String, newRequest: Bool) -> ChatMessage {
        var failed = message
        failed.isStreaming = false
        failed.isDetached = false
        failed.activity = nil
        failed.isFailed = true
        failed.retrySafe = true
        failed.text = text
        failed.newRequestOnRetry = newRequest
        failed.deliveryUnknown = false
        // Only a send main never got is resent automatically (callers set it);
        // an interrupted turn (a new id) needs the owner's explicit Retry.
        failed.autoRetry = false
        failed.receiptCheck = false
        return failed
    }
}
