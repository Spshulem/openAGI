import AVFoundation
import Observation
import SupervisorChannelsKit
import SwiftUI
import UIKit
import UserNotifications

/// The one model behind both the chat window and the presence.
@MainActor @Observable
final class VisionModel {
    enum Mood: Equatable { case idle, listening, thinking, attention, offline }

    /// A message OpenAGI has not confirmed. Resending keeps the same id, so
    /// the hub never runs the turn twice.
    struct Unsent: Equatable {
        let text: String
        let thread: ConversationThread
        let requestID: String
    }

    private(set) var credentials: Credentials?
    private(set) var messages: [ConversationThread: [ConversationMessage]] = [:]
    private(set) var isLoadingHistory = false
    private(set) var historyError: String?
    private(set) var sending: Unsent?
    private(set) var unsent: Unsent?
    private(set) var liveReply = ""
    private(set) var activity: String?
    private(set) var note: String?
    private(set) var cards: [SupervisorWatchCard] = []
    private(set) var ping: SupervisorWatchCard?
    private(set) var pendingAction: SupervisorDeviceAction?
    private(set) var actionState: SupervisorActionState?
    private(set) var spokenDraft = ""
    private(set) var lastReply: String?
    private(set) var presenceRequests = 0
    private(set) var isDemo = false

    var thread: ConversationThread = .supervisor
    var pairingLink: PairingPayload?
    var presenceVisible = false
    var speaksReplies = UserDefaults.standard.object(forKey: "vision.speaksReplies") as? Bool ?? true {
        didSet { UserDefaults.standard.set(speaksReplies, forKey: "vision.speaksReplies") }
    }

    let dictation = ChatDictation()
    @ObservationIgnored private var client: DaemonClient?
    @ObservationIgnored private var stream: EventStreamController?
    @ObservationIgnored private var streamTask: Task<Void, Never>?
    @ObservationIgnored private var knownCards: Set<String>?
    @ObservationIgnored private var started = false
    @ObservationIgnored private var mainActive = true
    @ObservationIgnored private let speaker = AVSpeechSynthesizer()

    var isPaired: Bool { credentials != nil || isDemo }
    var isConnected: Bool { isDemo || stream?.isConnected == true }
    var serverName: String { isDemo ? "Demo" : credentials?.server.host ?? "" }

    var mood: Mood {
        if dictation.isListening || dictation.isStarting { return .listening }
        if sending != nil || actionState == .sending { return .thinking }
        if ping != nil { return .attention }
        return isConnected ? .idle : .offline
    }

    // MARK: Connection

    func start() async {
        guard !started else { return }
        started = true
        #if DEBUG
        if let scene = VisionDemo.requested { VisionDemo.apply(scene, to: self); return }
        #endif
        if let saved = Credentials.load() { await connect(saved) }
    }

    func pair(server: URL, code: String) async throws {
        let token = Self.newNodeToken()
        let enrollment = try await DaemonClient.enroll(
            server: server, code: code, nodeID: "mobile:" + UUID().uuidString,
            nodeToken: token, name: UIDevice.current.name)
        let paired = Credentials(server: server, nodeID: enrollment.node.id, token: enrollment.nodeToken)
        try paired.save()
        await connect(paired)
    }

    func unpair() async {
        let old = client
        disconnect()
        Credentials.clear()
        try? await old?.revoke()
    }

    private func connect(_ credentials: Credentials) async {
        disconnect()
        let client = DaemonClient(server: credentials.server, nodeID: credentials.nodeID, token: credentials.token)
        let stream = EventStreamController(client: client)
        self.client = client
        self.stream = stream
        self.credentials = credentials
        streamTask = Task { [weak self] in
            for await event in stream.events() {
                guard let self, !Task.isCancelled else { return }
                await self.handle(event)
            }
        }
        await reload()
        await refreshCards()
    }

    private func disconnect() {
        streamTask?.cancel()
        stream?.stop()
        dictation.stop()
        speaker.stopSpeaking(at: .immediate)
        streamTask = nil; stream = nil; client = nil; credentials = nil
        messages = [:]; cards = []; ping = nil; pendingAction = nil; actionState = nil
        sending = nil; unsent = nil; liveReply = ""; activity = nil; note = nil
        spokenDraft = ""; lastReply = nil; historyError = nil; knownCards = nil
    }

    private func handle(_ event: DaemonEvent) async {
        switch event {
        case .hello: await reload(); await refreshCards()
        case .conversationUpdated: await reload()
        case .fleet, .pendingAction, .pendingActionResolved: await refreshCards()
        default: break
        }
    }

    func mainPhaseChanged(active: Bool) {
        mainActive = active
        guard active, let stream else { return }
        stream.reconnectNow()
        Task { await reload(); await refreshCards() }
    }

    // MARK: Chat

    func reload() async {
        guard let client else { return }
        let thread = thread
        isLoadingHistory = messages[thread] == nil
        defer { isLoadingHistory = false }
        do {
            let page = try await client.conversationMessages(thread: thread)
            guard self.client === client else { return }
            messages[thread] = page.messages
            historyError = nil
            if let unsent, page.messages.contains(where: { $0.requestId == unsent.requestID }) { self.unsent = nil }
        } catch {
            guard self.client === client else { return }
            historyError = "Couldn't refresh this conversation. Check that OpenAGI is running, then try again."
        }
    }

    func send(_ text: String, thread: ConversationThread, spoken: Bool = false) async {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        await deliver(Unsent(text: text, thread: thread, requestID: UUID().uuidString.lowercased()), spoken: spoken)
    }

    func retryUnsent() async {
        guard let unsent else { return }
        await deliver(unsent, spoken: false)
    }

    func discardUnsent() { unsent = nil; note = nil }

    private func deliver(_ message: Unsent, spoken: Bool) async {
        guard sending == nil else { return }
        guard let client else {
            if isDemo { note = "Demo: messages aren't sent anywhere." }
            return
        }
        sending = message
        unsent = nil; note = nil; liveReply = ""; lastReply = nil; activity = "Getting started"
        var accepted = false
        var reply: String?
        var failure: String?
        do {
            let events = try await client.sendMessageStreaming(
                text: message.text, thread: message.thread, requestId: message.requestID)
            for try await event in events {
                switch event {
                case .session: accepted = true
                case .status(let frame): activity = frame.activityLabel ?? activity
                case .delta(let frame): accepted = true; liveReply = frame.reset ? frame.text : liveReply + frame.text
                case .final(let frame): accepted = true; reply = frame.reply ?? liveReply
                case .failure(let frame): accepted = true; failure = frame.error ?? "OpenAGI couldn't finish that reply."
                }
            }
        } catch {
            if !accepted { unsent = message }
        }
        guard self.client === client else { return }
        if let failure {
            note = failure
        } else if unsent != nil {
            note = "OpenAGI didn't confirm this message. Try again; it won't be run twice."
        } else if reply == nil {
            note = "The connection dropped. OpenAGI has your message, and the reply will appear in the chat."
        }
        await reload()
        sending = nil; liveReply = ""; activity = nil
        if let reply, !reply.isEmpty {
            lastReply = reply
            if spoken && speaksReplies { speak(reply) }
        }
    }

    // MARK: Talking to it

    /// First tap listens; the next one stops and shows the words to confirm.
    func toggleTalk() async {
        if dictation.isListening { dictation.finish(); return }
        speaker.stopSpeaking(at: .immediate)
        spokenDraft = ""; lastReply = nil; note = nil
        await dictation.start(draft: "", currentDraft: { [weak self] in self?.spokenDraft ?? "" }) { [weak self] text in
            self?.spokenDraft = text
        }
    }

    func sendSpoken() async {
        let text = spokenDraft
        dictation.stop()
        // About the decision on show, so the Supervisor knows what "that" is.
        let about = ping.map { "About \"\($0.headline)\": " } ?? ""
        spokenDraft = ""
        await send(about + text, thread: .supervisor, spoken: true)
    }

    func cancelSpoken() { dictation.stop(); spokenDraft = "" }
    func clearReply() { lastReply = nil; note = nil; speaker.stopSpeaking(at: .immediate) }

    private func speak(_ text: String) {
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .spokenAudio, options: .duckOthers)
        let plain = (try? AttributedString(markdown: text)).map { String($0.characters) } ?? text
        speaker.speak(AVSpeechUtterance(string: String(plain.prefix(600))))
    }

    // MARK: Decisions that need the person

    func refreshCards() async {
        guard let client, let state = try? await client.fleetState(), self.client === client else { return }
        update(cards: SupervisorWatchCards.cards(from: state))
    }

    func update(cards new: [SupervisorWatchCard]) {
        // The first read is what was already waiting: shown, not announced.
        let fresh = knownCards.map { known in new.filter { !known.contains($0.id) } } ?? []
        cards = new
        knownCards = Set(new.map(\.id))
        if let current = ping {
            let latest = new.first { $0.id == current.id }
            // A changed decision voids a confirmation still on screen.
            if latest?.revision != current.revision, actionState == nil { pendingAction = nil }
            if latest != nil || actionState == nil { ping = latest }
        }
        guard let card = fresh.first else { return }
        if ping == nil { ping = card; actionState = nil }
        presenceRequests += 1
        if !mainActive && !presenceVisible { notify(card) }
    }

    func show(_ card: SupervisorWatchCard) {
        ping = card; pendingAction = nil; actionState = nil
        presenceRequests += 1
    }

    func dismissPing() { ping = nil; pendingAction = nil; actionState = nil }

    func choose(_ choice: SupervisorWatchCard.Choice) {
        guard let ping else { return }
        actionState = nil
        pendingAction = ping.action(for: choice, origin: .phone)
    }

    func cancelAction() { pendingAction = nil }

    /// The only place an answer is sent, after the person confirmed it.
    func confirmAction() async {
        guard let action = pendingAction, actionState != .sending else { return }
        pendingAction = nil
        guard let client else { actionState = .delivered("Demo: nothing was sent."); return }
        actionState = .sending
        let result = await client.actOnCard(action)
        guard self.client === client else { return }
        actionState = result
        await refreshCards()
    }

    func requestPresence() { presenceRequests += 1 }

    func allowPings() async -> Bool {
        (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])) ?? false
    }

    private func notify(_ card: SupervisorWatchCard) {
        let content = UNMutableNotificationContent()
        content.title = "OpenAGI needs you"
        content.body = card.headline
        content.sound = .default
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: card.id, content: content, trigger: nil))
    }

    // 32 random bytes, base64url without padding, as the hub requires.
    private static func newNodeToken() -> String {
        Data((0..<32).map { _ in UInt8.random(in: 0...255) }).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    #if DEBUG
    func loadDemo(messages: [ConversationThread: [ConversationMessage]], cards: [SupervisorWatchCard], ping: SupervisorWatchCard?) {
        isDemo = true
        self.messages = messages
        self.cards = cards
        self.ping = ping
        knownCards = Set(cards.map(\.id))
    }
    #endif
}
