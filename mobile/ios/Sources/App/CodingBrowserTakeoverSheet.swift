import SupervisorChannelsKit
import SwiftUI
import UIKit

struct CodingBrowserTakeoverSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    let chatId: String?
    let projectId: String?
    var initialUrl: String? = nil
    var autoStartPrivateLogin: Bool = false
    var profileLabel: String? = nil

    @State private var sessions: [CodingBrowserSession] = []
    @State private var activeSession: CodingBrowserSession? = nil
    @State private var profiles: [CodingBrowserProfile] = []
    @State private var frameImage: UIImage? = nil
    @State private var urlDraft: String = "http://127.0.0.1:3000"
    @State private var inputDraft: String = ""
    @State private var busy: Bool = false
    @State private var streamConnected: Bool = false
    @State private var statusNote: String? = nil
    @State private var errorText: String? = nil
    @State private var wsTask: URLSessionWebSocketTask? = nil
    @State private var receiveTask: Task<Void, Never>? = nil
    @State private var didSeedInitialURL: Bool = false
    @State private var didAutoStart: Bool = false

    private var isPrivateLogin: Bool {
        activeSession?.controlMode == .humanPrivateLogin
    }

    private var isHumanInteractive: Bool {
        activeSession?.controlMode.isHumanInteractive == true
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if isPrivateLogin {
                    privateLoginShieldBanner
                }

                if let errorText {
                    Text(errorText)
                        .font(.footnote)
                        .foregroundStyle(.red)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal)
                        .padding(.vertical, 6)
                        .background(Color.red.opacity(0.08))
                }

                // Live Canvas
                GeometryReader { geo in
                    ZStack {
                        Color(.secondarySystemBackground)
                        if let frameImage {
                            Image(uiImage: frameImage)
                                .resizable()
                                .scaledToFit()
                                .contentShape(Rectangle())
                                .gesture(
                                    SpatialTapGesture()
                                        .onEnded { value in
                                            guard isHumanInteractive, let sid = activeSession?.sessionId else { return }
                                            let pt = Self.mapToViewport(
                                                point: value.location,
                                                containerSize: geo.size,
                                                imageSize: frameImage.size
                                            )
                                            Task {
                                                try? await model.client.codingBrowserInputPoint(sessionId: sid, op: "touch", x: pt.x, y: pt.y)
                                            }
                                        }
                                )
                                .gesture(
                                    DragGesture(minimumDistance: 24)
                                        .onEnded { value in
                                            guard isHumanInteractive, let sid = activeSession?.sessionId else { return }
                                            let pt = Self.mapToViewport(
                                                point: value.location,
                                                containerSize: geo.size,
                                                imageSize: frameImage.size
                                            )
                                            let scaleY = frameImage.size.height / max(1, Self.aspectFitRect(imageSize: frameImage.size, containerSize: geo.size).height)
                                            let dy = Int(-value.translation.height * scaleY)
                                            Task {
                                                try? await model.client.codingBrowserInputPoint(
                                                    sessionId: sid,
                                                    op: "scroll",
                                                    x: pt.x,
                                                    y: pt.y,
                                                    deltaY: dy
                                                )
                                            }
                                        }
                                )
                        } else {
                            VStack(spacing: 8) {
                                Image(systemName: isPrivateLogin ? "lock.shield.fill" : "safari")
                                    .font(.largeTitle)
                                    .foregroundStyle(isPrivateLogin ? .orange : .secondary)
                                Text(activeSession == nil
                                     ? "Launch an isolated QA preview or pick a live browser session."
                                     : (streamConnected ? "Live browser stream active" : "Connecting to live stream…"))
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                                    .multilineTextAlignment(.center)
                                    .padding(.horizontal)
                            }
                        }
                    }
                    .frame(width: geo.size.width, height: geo.size.height)
                }
                .frame(minHeight: 240, maxHeight: 340)

                // Control Actions
                controlActionBar

                if isHumanInteractive {
                    urlNavigationBar
                    textInputBar
                }

                if let statusNote {
                    Text(statusNote)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal)
                        .padding(.vertical, 6)
                }

                // Scoped Profile Vault & Session List
                List {
                    if activeSession == nil {
                        Section("Open Browser") {
                            TextField("https://api.slack.com/apps", text: $urlDraft)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .keyboardType(.URL)
                            Button {
                                Task { await launchSession(profileId: matchingProfileID(), startPrivateLogin: true) }
                            } label: {
                                Label("Open in Private Login", systemImage: "lock.shield.fill")
                                    .font(.subheadline.weight(.semibold))
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(.indigo)
                            .disabled(busy)
                            .accessibilityIdentifier("coding-browser-open-private-login")
                            Button("Launch Ephemeral QA Browser") {
                                Task { await launchSession(profileId: nil, startPrivateLogin: false) }
                            }
                            .disabled(busy)
                        }
                    }

                    if !profiles.isEmpty {
                        Section("Scoped Profile Vault") {
                            ForEach(profiles) { profile in
                                VStack(alignment: .leading, spacing: 6) {
                                    HStack {
                                        Text(profile.label)
                                            .font(.subheadline.weight(.semibold))
                                        Spacer()
                                        Text(profile.isActive ? "Active" : "Revoked")
                                            .font(.caption2)
                                            .foregroundStyle(profile.isActive ? .green : .red)
                                    }
                                    Text(profile.projectId)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                    if !profile.allowedOrigins.isEmpty {
                                        Text(profile.allowedOrigins.joined(separator: ", "))
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                            .lineLimit(2)
                                    }
                                    if profile.isActive {
                                        HStack(spacing: 12) {
                                            Button("Attach") {
                                                Task { await launchSession(profileId: profile.profileId) }
                                            }
                                            .buttonStyle(.bordered)
                                            .controlSize(.small)
                                            Button("Revoke") {
                                                Task { await revokeProfile(profile.profileId) }
                                            }
                                            .buttonStyle(.bordered)
                                            .controlSize(.small)
                                            Button("Logout & Wipe", role: .destructive) {
                                                Task { await logoutProfile(profile.profileId) }
                                            }
                                            .buttonStyle(.bordered)
                                            .controlSize(.small)
                                        }
                                    }
                                }
                                .padding(.vertical, 2)
                            }
                        }
                    }
                }
                .listStyle(.insetGrouped)
            }
            .navigationTitle(activeSession?.controlMode.displayLabel ?? "Browser Takeover")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") {
                        disconnectStream()
                        dismiss()
                    }
                }
                ToolbarItem(placement: .primaryAction) {
                    Button("Refresh", systemImage: "arrow.clockwise") {
                        Task { await loadAll() }
                    }
                }
            }
            .task {
                await loadAll()
            }
            .onDisappear {
                disconnectStream()
            }
        }
    }

    private var privateLoginShieldBanner: some View {
        HStack(spacing: 8) {
            Image(systemName: "lock.shield.fill")
                .foregroundStyle(.orange)
            Text("Private Login — Agent Blindfolded (423). Keystrokes & cookies are never logged.")
                .font(.caption.weight(.semibold))
            Spacer()
        }
        .padding(.horizontal)
        .padding(.vertical, 8)
        .background(Color.orange.opacity(0.16))
        .accessibilityIdentifier("coding-browser-private-login-banner")
    }

    private var controlActionBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                Button {
                    Task { await takeControl() }
                } label: {
                    Label("Take Control", systemImage: "hand.tap")
                }
                .buttonStyle(.bordered)
                .disabled(busy || activeSession == nil || activeSession?.controlMode == .humanControl)
                .accessibilityIdentifier("coding-browser-take-control")

                Button {
                    Task { await startPrivateLogin() }
                } label: {
                    Label(isPrivateLogin ? "Private Active" : "Private Login", systemImage: "lock.shield.fill")
                }
                .buttonStyle(.borderedProminent)
                .tint(isPrivateLogin ? .orange : .indigo)
                .disabled(busy || activeSession == nil)
                .accessibilityIdentifier("coding-browser-private-login")

                Button {
                    Task { await handBack() }
                } label: {
                    Label("Hand Back", systemImage: "arrow.uturn.left.circle")
                }
                .buttonStyle(.bordered)
                .disabled(busy || !isHumanInteractive)
                .accessibilityIdentifier("coding-browser-handback")

                if let pid = activeSession?.profileId {
                    Button(role: .destructive) {
                        Task { await logoutProfile(pid) }
                    } label: {
                        Label("Revoke/Logout", systemImage: "trash.slash")
                    }
                    .buttonStyle(.bordered)
                    .disabled(busy)
                    .accessibilityIdentifier("coding-browser-revoke-logout")
                } else if activeSession != nil {
                    Button(role: .destructive) {
                        Task { await closeActiveSession() }
                    } label: {
                        Label("Close", systemImage: "xmark.circle")
                    }
                    .buttonStyle(.bordered)
                    .disabled(busy)
                }
            }
            .padding(.horizontal)
            .padding(.vertical, 8)
        }
    }

    private var textInputBar: some View {
        HStack(spacing: 8) {
            if isPrivateLogin {
                SecureField("Password or MFA code (private)…", text: $inputDraft)
                    .textFieldStyle(.roundedBorder)
                    .accessibilityIdentifier("coding-browser-private-input")
            } else {
                TextField("Type into browser…", text: $inputDraft)
                    .textFieldStyle(.roundedBorder)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("coding-browser-text-input")
            }
            Button("Send") {
                Task { await sendTypedText() }
            }
            .buttonStyle(.borderedProminent)
            .disabled(inputDraft.isEmpty)
            Button("Enter") {
                Task { await sendEnterKey() }
            }
            .buttonStyle(.bordered)
        }
        .padding(.horizontal)
        .padding(.bottom, 8)
    }

    private var urlNavigationBar: some View {
        HStack(spacing: 8) {
            TextField("https://…", text: $urlDraft)
                .textFieldStyle(.roundedBorder)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .keyboardType(.URL)
                .accessibilityIdentifier("coding-browser-url-bar")
            Button("Go") {
                Task { await navigateToDraftURL() }
            }
            .buttonStyle(.bordered)
            .disabled(busy || urlDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        .padding(.horizontal)
        .padding(.bottom, 6)
    }

    private func matchingProfileID() -> String? {
        guard let target = URL(string: urlDraft.trimmingCharacters(in: .whitespacesAndNewlines)),
              let scheme = target.scheme, let host = target.host else {
            return profiles.first(where: \.isActive)?.profileId
        }
        let origin = "\(scheme)://\(host)\(target.port.map { ":\($0)" } ?? "")".lowercased()
        return profiles.first(where: { profile in
            profile.isActive && profile.allowedOrigins.contains(where: { $0.lowercased() == origin })
        })?.profileId
    }

    private func navigateToDraftURL() async {
        guard let sid = activeSession?.sessionId else { return }
        let target = urlDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !target.isEmpty else { return }
        do {
            try await model.client.codingBrowserInput(sessionId: sid, payload: ["op": "navigate", "url": target])
            statusNote = "Navigating to \(target)…"
        } catch {
            errorText = error.localizedDescription
        }
    }

    static func aspectFitRect(imageSize: CGSize, containerSize: CGSize) -> CGRect {
        guard imageSize.width > 0, imageSize.height > 0, containerSize.width > 0, containerSize.height > 0 else {
            return CGRect(origin: .zero, size: containerSize)
        }
        let scale = min(containerSize.width / imageSize.width, containerSize.height / imageSize.height)
        let w = imageSize.width * scale
        let h = imageSize.height * scale
        return CGRect(
            x: (containerSize.width - w) * 0.5,
            y: (containerSize.height - h) * 0.5,
            width: w,
            height: h
        )
    }

    static func mapToViewport(point: CGPoint, containerSize: CGSize, imageSize: CGSize) -> (x: Int, y: Int) {
        let fit = aspectFitRect(imageSize: imageSize, containerSize: containerSize)
        let clampedX = min(max(point.x - fit.minX, 0), max(1, fit.width))
        let clampedY = min(max(point.y - fit.minY, 0), max(1, fit.height))
        let x = Int((clampedX / max(1, fit.width)) * imageSize.width)
        let y = Int((clampedY / max(1, fit.height)) * imageSize.height)
        return (x, y)
    }

    private func loadAll() async {
        if !didSeedInitialURL, let initialUrl, !initialUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            didSeedInitialURL = true
            urlDraft = initialUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        busy = true
        errorText = nil
        defer { busy = false }
        do {
            async let s = model.client.codingBrowserSessions(chatId: chatId, projectId: projectId)
            async let p = model.client.codingBrowserProfiles(projectId: projectId)
            let (fetchedSessions, fetchedProfiles) = try await (s, p)
            sessions = fetchedSessions
            profiles = fetchedProfiles
            if let currentId = activeSession?.sessionId,
               let updated = fetchedSessions.first(where: { $0.sessionId == currentId })
            {
                activeSession = updated
            } else if activeSession == nil, let first = fetchedSessions.first {
                activeSession = first
                await connectStream(sessionId: first.sessionId)
            } else if activeSession == nil && autoStartPrivateLogin && !didAutoStart {
                didAutoStart = true
                await launchSession(profileId: matchingProfileID(), startPrivateLogin: true)
            }
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func launchSession(profileId: String?, startPrivateLogin: Bool = false) async {
        busy = true
        errorText = nil
        defer { busy = false }
        do {
            var opened = try await model.client.codingBrowserOpenSession(
                chatId: chatId,
                projectId: projectId,
                profileId: profileId,
                initialUrl: urlDraft.trimmingCharacters(in: .whitespacesAndNewlines)
            )
            if startPrivateLogin {
                opened = try await model.client.codingBrowserPrivateLogin(sessionId: opened.sessionId)
                statusNote = "Private Login active — agent blindfolded."
            }
            activeSession = opened
            await connectStream(sessionId: opened.sessionId)
            await loadAll()
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func connectStream(sessionId: String) async {
        disconnectStream()
        do {
            let req = try await model.client.codingBrowserStreamRequest(sessionId: sessionId)
            let task = URLSession.shared.webSocketTask(with: req)
            wsTask = task
            task.resume()
            streamConnected = true
            receiveTask = Task { @MainActor in
                while !Task.isCancelled {
                    do {
                        let message = try await task.receive()
                        if case .string(let text) = message {
                            handleStreamPayload(text)
                        } else if case .data(let data) = message, let text = String(data: data, encoding: .utf8) {
                            handleStreamPayload(text)
                        }
                    } catch {
                        streamConnected = false
                        break
                    }
                }
            }
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func disconnectStream() {
        receiveTask?.cancel()
        receiveTask = nil
        wsTask?.cancel(with: .normalClosure, reason: nil)
        wsTask = nil
        streamConnected = false
    }

    @MainActor
    private func handleStreamPayload(_ text: String) {
        guard let data = text.data(using: .utf8),
              let msg = try? JSONDecoder().decode(CodingBrowserStreamMessage.self, from: data)
        else { return }
        if let updated = msg.session {
            activeSession = updated
        }
        if msg.type == "frame", let b64 = msg.dataBase64, let imgData = Data(base64Encoded: b64), let img = UIImage(data: imgData) {
            frameImage = img
        } else if msg.type == "revoked" {
            statusNote = "Session revoked and closed."
            disconnectStream()
        } else if msg.type == "error", let message = msg.message {
            errorText = message
        }
    }

    private func takeControl() async {
        guard let sid = activeSession?.sessionId else { return }
        busy = true
        errorText = nil
        defer { busy = false }
        do {
            activeSession = try await model.client.codingBrowserTakeover(sessionId: sid)
            statusNote = "Interactive takeover active."
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func startPrivateLogin() async {
        guard let sid = activeSession?.sessionId else { return }
        busy = true
        errorText = nil
        defer { busy = false }
        do {
            activeSession = try await model.client.codingBrowserPrivateLogin(sessionId: sid)
            statusNote = "Private Login active — agent blindfolded."
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func handBack() async {
        guard let sid = activeSession?.sessionId else { return }
        busy = true
        errorText = nil
        defer { busy = false }
        do {
            let res = try await model.client.codingBrowserHandback(sessionId: sid)
            activeSession = res.session
            inputDraft = ""
            statusNote = "Handed back to agent on \(res.event?.origin ?? "active tab")."
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func sendTypedText() async {
        guard let sid = activeSession?.sessionId, !inputDraft.isEmpty else { return }
        let text = inputDraft
        inputDraft = ""
        do {
            try await model.client.codingBrowserInput(sessionId: sid, payload: ["op": "type", "text": text])
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func sendEnterKey() async {
        guard let sid = activeSession?.sessionId else { return }
        do {
            try await model.client.codingBrowserInput(sessionId: sid, payload: ["op": "pressKey", "key": "Enter"])
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func revokeProfile(_ profileId: String) async {
        busy = true
        errorText = nil
        defer { busy = false }
        do {
            _ = try await model.client.codingBrowserRevokeProfile(profileId: profileId)
            statusNote = "Revoked \(profileId)."
            await loadAll()
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func logoutProfile(_ profileId: String) async {
        busy = true
        errorText = nil
        defer { busy = false }
        do {
            _ = try await model.client.codingBrowserLogoutProfile(profileId: profileId)
            disconnectStream()
            activeSession = nil
            frameImage = nil
            statusNote = "Logged out and wiped \(profileId)."
            await loadAll()
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func closeActiveSession() async {
        guard let sid = activeSession?.sessionId else { return }
        busy = true
        errorText = nil
        defer { busy = false }
        do {
            try await model.client.codingBrowserClose(sessionId: sid)
            disconnectStream()
            activeSession = nil
            frameImage = nil
            statusNote = "Closed browser session."
            await loadAll()
        } catch {
            errorText = error.localizedDescription
        }
    }
}
