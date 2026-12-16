import AppKit
import Foundation
import SupervisorChannelsKit
import SwiftUI

@MainActor
final class CodingBrowserTakeoverController: ObservableObject {
  @Published var sessions: [CodingBrowserSession] = []
  @Published var activeSession: CodingBrowserSession? = nil
  @Published var profiles: [CodingBrowserProfile] = []
  @Published var frameImage: NSImage? = nil
  @Published var urlDraft: String = "http://127.0.0.1:3000"
  @Published var inputDraft: String = ""
  @Published var isLoading: Bool = false
  @Published var isConnectedToStream: Bool = false
  @Published var statusNote: String? = nil
  @Published var errorMessage: String? = nil

  private let session: URLSession
  private var wsTask: URLSessionWebSocketTask? = nil
  private var receiveLoopTask: Task<Void, Never>? = nil

  private var baseURL: URL { AppState.shared.baseURL }

  init(session: URLSession = .shared) {
    self.session = session
  }

  private func authed(_ req: inout URLRequest) {
    if let token = AppState.shared.authToken(), !token.isEmpty {
      req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    }
    req.setValue("openagi-mac", forHTTPHeaderField: "X-OpenAGI-Client")
  }

  private func request<T: Decodable>(
    _ type: T.Type,
    path: String,
    method: String = "GET",
    body: [String: Any]? = nil
  ) async throws -> T {
    var req = URLRequest(url: AppState.buildURL(base: baseURL, path: path))
    req.httpMethod = method
    req.timeoutInterval = 30
    if let body {
      req.setValue("application/json", forHTTPHeaderField: "Content-Type")
      req.httpBody = try JSONSerialization.data(withJSONObject: body)
    }
    authed(&req)
    let (data, response) = try await session.data(for: req)
    try AppState.ensureOK(response, data)
    return try JSONDecoder().decode(T.self, from: data)
  }

  func refresh(chatId: String? = nil, projectId: String? = nil) async {
    isLoading = true
    errorMessage = nil
    defer { isLoading = false }
    do {
      var sessionPath = "/coding/api/browser/sessions"
      // Browser sessions are shared at project scope. When a chat is selected,
      // include every session in that project so a login or takeover is visible
      // from sibling chats as well as the owning chat.
      if let projectId, !projectId.isEmpty {
        sessionPath += "?projectId=\(projectId)"
      } else if let chatId, !chatId.isEmpty {
        sessionPath += "?chatId=\(chatId)"
      }
      var profilePath = "/coding/api/browser/profiles"
      if let projectId, !projectId.isEmpty {
        profilePath += "?projectId=\(projectId)"
      }
      async let sessRes = request(CodingBrowserSessionsResponse.self, path: sessionPath)
      async let profRes = request(CodingBrowserProfilesResponse.self, path: profilePath)
      let (s, p) = try await (sessRes, profRes)
      sessions = s.sessions
      profiles = p.profiles
      if let currentId = activeSession?.sessionId,
         let updated = s.sessions.first(where: { $0.sessionId == currentId })
      {
        activeSession = updated
      } else if activeSession == nil, let first = s.sessions.first {
        selectSession(first)
      }
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  func openSession(chatId: String?, projectId: String?, profileId: String? = nil) async {
    isLoading = true
    errorMessage = nil
    defer { isLoading = false }
    do {
      var body: [String: Any] = [
        "initialUrl": urlDraft.trimmingCharacters(in: .whitespacesAndNewlines)
      ]
      if let chatId, !chatId.isEmpty { body["chatId"] = chatId }
      if let projectId, !projectId.isEmpty { body["projectId"] = projectId }
      if let profileId, !profileId.isEmpty { body["profileId"] = profileId }
      let res = try await request(
        CodingBrowserSessionResponse.self,
        path: "/coding/api/browser/sessions",
        method: "POST",
        body: body
      )
      selectSession(res.session)
      await refresh(chatId: chatId, projectId: projectId)
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  func selectSession(_ target: CodingBrowserSession) {
    activeSession = target
    if let u = target.url, !u.isEmpty, target.controlMode != .humanPrivateLogin {
      urlDraft = u
    }
    connectStream(sessionId: target.sessionId)
  }

  func connectStream(sessionId: String) {
    disconnectStream()
    guard var comps = URLComponents(url: AppState.buildURL(base: baseURL, path: "/coding/api/browser/sessions/\(sessionId)/stream"), resolvingAgainstBaseURL: false) else {
      return
    }
    comps.scheme = (comps.scheme == "https") ? "wss" : "ws"
    guard let wsURL = comps.url else { return }

    let task: URLSessionWebSocketTask
    if let token = AppState.shared.authToken(), !token.isEmpty {
      task = session.webSocketTask(with: wsURL, protocols: ["openagi-browser", token])
    } else {
      task = session.webSocketTask(with: wsURL)
    }
    wsTask = task
    task.resume()
    isConnectedToStream = true

    receiveLoopTask = Task { [weak self] in
      while !Task.isCancelled {
        do {
          let message = try await task.receive()
          guard let self else { return }
          switch message {
          case .string(let text):
            self.handleStreamText(text)
          case .data(let data):
            if let text = String(data: data, encoding: .utf8) {
              self.handleStreamText(text)
            }
          @unknown default:
            break
          }
        } catch {
          await MainActor.run { [weak self] in
            self?.isConnectedToStream = false
          }
          break
        }
      }
    }
  }

  func disconnectStream() {
    receiveLoopTask?.cancel()
    receiveLoopTask = nil
    wsTask?.cancel(with: .normalClosure, reason: nil)
    wsTask = nil
    isConnectedToStream = false
  }

  private func handleStreamText(_ text: String) {
    guard let data = text.data(using: .utf8),
          let msg = try? JSONDecoder().decode(CodingBrowserStreamMessage.self, from: data)
    else { return }
    if let updated = msg.session {
      activeSession = updated
      if let idx = sessions.firstIndex(where: { $0.sessionId == updated.sessionId }) {
        sessions[idx] = updated
      }
    }
    if msg.type == "frame", let b64 = msg.dataBase64, let imgData = Data(base64Encoded: b64), let img = NSImage(data: imgData) {
      frameImage = img
    } else if msg.type == "revoked" {
      statusNote = "Session revoked and closed."
      disconnectStream()
    } else if msg.type == "error", let m = msg.message {
      errorMessage = m
    }
  }

  func takeControl() async {
    guard let sid = activeSession?.sessionId else { return }
    errorMessage = nil
    do {
      let res = try await request(
        CodingBrowserSessionResponse.self,
        path: "/coding/api/browser/sessions/\(sid)/takeover",
        method: "POST",
        body: ["device": "mac"]
      )
      activeSession = res.session
      statusNote = "You have interactive control."
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  func togglePrivateLogin() async {
    guard let current = activeSession else { return }
    if current.controlMode == .humanPrivateLogin {
      await takeControl()
      return
    }
    errorMessage = nil
    do {
      let res = try await request(
        CodingBrowserSessionResponse.self,
        path: "/coding/api/browser/sessions/\(current.sessionId)/private-login",
        method: "POST",
        body: ["device": "mac"]
      )
      activeSession = res.session
      statusNote = "Private Login active — agent input, snapshots, screenshots & logs are blindfolded."
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  func handBackToAgent() async {
    guard let sid = activeSession?.sessionId else { return }
    errorMessage = nil
    do {
      let res = try await request(
        CodingBrowserHandbackResponse.self,
        path: "/coding/api/browser/sessions/\(sid)/handback",
        method: "POST",
        body: ["device": "mac"]
      )
      activeSession = res.session
      inputDraft = ""
      statusNote = "Handed back to agent (fencing token #\(res.session.fencingToken))."
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  func sendHumanInput(_ payload: [String: Any]) async {
    guard let sid = activeSession?.sessionId else { return }
    errorMessage = nil
    do {
      var body = payload
      body["device"] = "mac"
      var req = URLRequest(url: AppState.buildURL(base: baseURL, path: "/coding/api/browser/sessions/\(sid)/input"))
      req.httpMethod = "POST"
      req.setValue("application/json", forHTTPHeaderField: "Content-Type")
      req.httpBody = try JSONSerialization.data(withJSONObject: body)
      authed(&req)
      let (data, response) = try await session.data(for: req)
      try AppState.ensureOK(response, data)
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  func navigateToDraftURL() async {
    let trimmed = urlDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    await sendHumanInput(["op": "navigate", "url": trimmed])
  }

  func submitTypedInput() async {
    let raw = inputDraft
    guard !raw.isEmpty else { return }
    inputDraft = ""
    await sendHumanInput(["op": "type", "text": raw])
  }

  func revokeAndLogout(profileId: String) async {
    errorMessage = nil
    do {
      _ = try await request(
        CodingBrowserProfileActionResponse.self,
        path: "/coding/api/browser/profiles/\(profileId)/logout",
        method: "POST",
        body: ["reason": "mac_owner_logout"]
      )
      statusNote = "Revoked & wiped profile \(profileId)."
      await refresh()
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  func revokeProfile(profileId: String) async {
    errorMessage = nil
    do {
      _ = try await request(
        CodingBrowserProfileActionResponse.self,
        path: "/coding/api/browser/profiles/\(profileId)/revoke",
        method: "POST",
        body: ["reason": "mac_owner_revoke"]
      )
      statusNote = "Revoked profile grant \(profileId)."
      await refresh()
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  func closeActiveSession() async {
    guard let sid = activeSession?.sessionId else { return }
    errorMessage = nil
    do {
      _ = try await request(
        CodingBrowserSessionResponse.self,
        path: "/coding/api/browser/sessions/\(sid)/close",
        method: "POST",
        body: ["reason": "mac_owner_close"]
      )
      disconnectStream()
      activeSession = nil
      frameImage = nil
      statusNote = "Browser session closed."
      await refresh()
    } catch {
      errorMessage = error.localizedDescription
    }
  }
}

struct CodingBrowserTakeoverView: View {
  let chatId: String?
  let projectId: String?
  var onClose: (() -> Void)? = nil

  @StateObject private var controller = CodingBrowserTakeoverController()

  private var isPrivateLogin: Bool {
    controller.activeSession?.controlMode == .humanPrivateLogin
  }

  private var isHumanInteractive: Bool {
    controller.activeSession?.controlMode.isHumanInteractive == true
  }

  var body: some View {
    VStack(spacing: 0) {
      headerBar
      Divider()

      if isPrivateLogin {
        privateLoginBanner
      }

      if let err = controller.errorMessage, !err.isEmpty {
        Text(err)
          .font(.caption)
          .foregroundStyle(.red)
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(.horizontal, 12)
          .padding(.vertical, 6)
          .background(Color.red.opacity(0.08))
      }

      HStack(spacing: 0) {
        liveCanvasColumn
          .frame(maxWidth: .infinity, maxHeight: .infinity)
        Divider()
        profileVaultSidebar
          .frame(width: 260)
      }
    }
    .frame(minWidth: 860, minHeight: 580)
    .task {
      await controller.refresh(chatId: chatId, projectId: projectId)
    }
    .onDisappear {
      controller.disconnectStream()
    }
  }

  private var headerBar: some View {
    HStack(spacing: 10) {
      Image(systemName: controller.activeSession?.controlMode.symbolName ?? "safari")
        .foregroundStyle(isPrivateLogin ? Color.orange : Color.accentColor)
      VStack(alignment: .leading, spacing: 2) {
        Text("Coding Browser Preview & Takeover")
          .font(.headline)
        if let active = controller.activeSession {
          Text("\(active.controlMode.displayLabel) · \(active.profileId ?? "ephemeral_qa") · token #\(active.fencingToken)")
            .font(.caption)
            .foregroundStyle(.secondary)
        } else {
          Text("Isolated ephemeral_qa default · Scoped Profile Vault")
            .font(.caption)
            .foregroundStyle(.secondary)
        }
      }

      Spacer()

      if let onClose {
        Button("Done") { onClose() }
      }
    }
    .padding(12)
  }

  private var privateLoginBanner: some View {
    HStack(spacing: 8) {
      Image(systemName: "lock.shield.fill")
        .foregroundStyle(.orange)
      Text("Private Login Mode Active — Agent input, DOM snapshots, screenshots, and logs are hard-blocked (423). Zero passwords or cookies are recorded.")
        .font(.caption.weight(.medium))
      Spacer()
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 8)
    .background(Color.orange.opacity(0.14))
  }

  private var liveCanvasColumn: some View {
    VStack(spacing: 0) {
      // URL bar & session launcher
      HStack(spacing: 8) {
        TextField("http://127.0.0.1:3000", text: $controller.urlDraft)
          .textFieldStyle(.roundedBorder)
          .disabled(isPrivateLogin)
          .onSubmit {
            Task {
              if controller.activeSession == nil {
                await controller.openSession(chatId: chatId, projectId: projectId)
              } else if isHumanInteractive {
                await controller.navigateToDraftURL()
              }
            }
          }
        if controller.activeSession == nil {
          Button("Launch QA Session") {
            Task { await controller.openSession(chatId: chatId, projectId: projectId) }
          }
          .buttonStyle(.borderedProminent)
          .disabled(controller.isLoading)
        } else {
          Button("Go") {
            Task { await controller.navigateToDraftURL() }
          }
          .disabled(!isHumanInteractive)
        }
      }
      .padding(10)

      // Control buttons bar
      HStack(spacing: 8) {
        Button {
          Task { await controller.takeControl() }
        } label: {
          Label("Take Control", systemImage: "hand.tap")
        }
        .buttonStyle(.bordered)
        .disabled(controller.activeSession == nil || controller.activeSession?.controlMode == .humanControl)

        Button {
          Task { await controller.togglePrivateLogin() }
        } label: {
          Label(isPrivateLogin ? "Private Login On" : "Private Login", systemImage: "lock.shield.fill")
        }
        .buttonStyle(.borderedProminent)
        .tint(isPrivateLogin ? .orange : .indigo)
        .disabled(controller.activeSession == nil)

        Button {
          Task { await controller.handBackToAgent() }
        } label: {
          Label("Hand Back to Agent", systemImage: "arrow.uturn.left.circle")
        }
        .buttonStyle(.bordered)
        .disabled(!isHumanInteractive)

        Spacer()

        if let pid = controller.activeSession?.profileId {
          Button(role: .destructive) {
            Task { await controller.revokeAndLogout(profileId: pid) }
          } label: {
            Label("Revoke & Logout", systemImage: "trash.slash")
          }
          .buttonStyle(.bordered)
        } else if controller.activeSession != nil {
          Button(role: .destructive) {
            Task { await controller.closeActiveSession() }
          } label: {
            Label("Close & Wipe", systemImage: "xmark.circle")
          }
          .buttonStyle(.bordered)
        }
      }
      .padding(.horizontal, 10)
      .padding(.bottom, 10)

      Divider()

      // Live frame canvas
      GeometryReader { geo in
        ZStack {
          Color.black.opacity(0.06)
          if let image = controller.frameImage {
            Image(nsImage: image)
              .resizable()
              .scaledToFit()
              .contentShape(Rectangle())
              .onTapGesture { location in
                guard isHumanInteractive else { return }
                let x = Int(location.x)
                let y = Int(location.y)
                Task { await controller.sendHumanInput(["op": "click", "x": x, "y": y]) }
              }
          } else {
            VStack(spacing: 8) {
              Image(systemName: isPrivateLogin ? "lock.shield" : "macwindow")
                .font(.system(size: 36))
                .foregroundStyle(.secondary)
              Text(controller.activeSession == nil
                   ? "Launch a browser session or pick an active session to watch and take over live."
                   : (controller.isConnectedToStream ? "Connected to live browser stream" : "Connecting to live stream…"))
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 360)
            }
          }
        }
        .frame(width: geo.size.width, height: geo.size.height)
      }

      if isHumanInteractive {
        Divider()
        HStack(spacing: 8) {
          if isPrivateLogin {
            SecureField("Type password or MFA code privately (never logged)…", text: $controller.inputDraft)
              .textFieldStyle(.roundedBorder)
              .onSubmit { Task { await controller.submitTypedInput() } }
          } else {
            TextField("Type text into focused element…", text: $controller.inputDraft)
              .textFieldStyle(.roundedBorder)
              .onSubmit { Task { await controller.submitTypedInput() } }
          }
          Button("Type") {
            Task { await controller.submitTypedInput() }
          }
          .disabled(controller.inputDraft.isEmpty)
          Button("Enter") {
            Task { await controller.sendHumanInput(["op": "pressKey", "key": "Enter"]) }
          }
        }
        .padding(10)
      }

      if let note = controller.statusNote, !note.isEmpty {
        Text(note)
          .font(.caption)
          .foregroundStyle(.secondary)
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(.horizontal, 10)
          .padding(.bottom, 8)
      }
    }
  }

  private var profileVaultSidebar: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack {
        Text("Scoped Profile Vault")
          .font(.subheadline.weight(.semibold))
        Spacer()
        Button {
          Task { await controller.refresh(chatId: chatId, projectId: projectId) }
        } label: {
          Image(systemName: "arrow.clockwise")
        }
        .buttonStyle(.plain)
      }
      .padding([.horizontal, .top], 10)

      if controller.profiles.isEmpty {
        Text("No saved owner-authorized profiles yet. Agent runs default to ephemeral_qa.")
          .font(.caption)
          .foregroundStyle(.secondary)
          .padding(.horizontal, 10)
      } else {
        List(controller.profiles) { profile in
          VStack(alignment: .leading, spacing: 4) {
            HStack {
              Text(profile.label)
                .font(.caption.weight(.semibold))
              Spacer()
              Text(profile.isActive ? "Active" : "Revoked")
                .font(.caption2)
                .foregroundStyle(profile.isActive ? Color.green : Color.red)
            }
            Text("Project: \(profile.projectId)")
              .font(.caption2)
              .foregroundStyle(.secondary)
            if !profile.allowedOrigins.isEmpty {
              Text(profile.allowedOrigins.joined(separator: ", "))
                .font(.caption2)
                .foregroundStyle(.secondary)
                .lineLimit(2)
            }
            if profile.isActive {
              HStack(spacing: 6) {
                Button("Attach") {
                  Task { await controller.openSession(chatId: chatId, projectId: profile.projectId, profileId: profile.profileId) }
                }
                .controlSize(.mini)
                Button("Revoke") {
                  Task { await controller.revokeProfile(profileId: profile.profileId) }
                }
                .controlSize(.mini)
                Button("Logout", role: .destructive) {
                  Task { await controller.revokeAndLogout(profileId: profile.profileId) }
                }
                .controlSize(.mini)
              }
            }
          }
          .padding(.vertical, 3)
        }
      }
    }
  }
}
