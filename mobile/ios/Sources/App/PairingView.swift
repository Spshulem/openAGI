import SwiftUI
#if os(iOS)
import UIKit
#endif

// Shown before the phone has any Credentials. A person gets here one of two
// ways: they typed the six-digit code `openagi pair-phone` printed, or they
// tapped the `openagi://pair` link it also printed and the fields below
// arrive prefilled. Either way this view drives the same enrollment.
struct PairingView: View {
    @State private var serverText: String
    @State private var codeText: String
    @State private var isPairing = false
    @State private var didPair = false
    @State private var errorHeadline: String?
    @State private var errorDetail: String?
    @State private var discovery = ServerDiscovery()
    @State private var showingFallback = false
    @State private var promptingHost = false
    @State private var promptNotice: String?
    @FocusState private var codeFocused: Bool
    private let savedServer: URL?
    private let canResumeServer: Bool

    let onCancel: (() -> Void)?
    let onPaired: () -> Void

    init(prefillServer: URL? = nil, prefillCode: String? = nil, onCancel: (() -> Void)? = nil, onPaired: @escaping () -> Void) {
        let backup = Credentials.load(from: .server)
        let candidate = backup ?? Credentials.load()
        let savedServer = candidate.flatMap { $0.isEmbedded ? nil : $0.server }
        self.savedServer = savedServer
        self.canResumeServer = savedServer != nil && (prefillServer == nil || prefillServer == savedServer)
        _serverText = State(initialValue: (prefillServer ?? savedServer)?.absoluteString ?? "")
        _codeText = State(initialValue: prefillCode ?? "")
        self.onCancel = onCancel
        self.onPaired = onPaired
    }

    private func scrollToCode(_ scroll: ScrollViewProxy) {
        Task { @MainActor in
            // After the keyboard's own animation (about 0.3 s).
            try? await Task.sleep(for: .milliseconds(350))
            withAnimation { scroll.scrollTo("pairing-code", anchor: .center) }
        }
    }

    var body: some View {
        NavigationStack {
            ScrollViewReader { scroll in
                ScrollView {
                    VStack(alignment: .leading, spacing: Theme.Spacing.x6) {
                        VStack(alignment: .leading, spacing: Theme.Spacing.x1) {
                            Text("Connect to a server")
                                .font(Theme.Typography.screenTitle)
                                .foregroundStyle(Theme.ink)
                            Text("Find your main server, then enter its address and one-time pairing code.")
                                .font(Theme.Typography.secondary)
                                .foregroundStyle(Theme.muted)
                        }

                        if canResumeServer, let savedServer {
                            VStack(alignment: .leading, spacing: 8) {
                                Text("Saved server ready")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(Theme.live)
                                Text(savedServer.absoluteString)
                                    .font(Theme.Typography.dataMono)
                                    .foregroundStyle(Theme.ink)
                                PrimaryButton(title: "Return to saved server · no new code needed", isLoading: isPairing) {
                                    Task {
                                        isPairing = true
                                        defer { isPairing = false }
                                        do {
                                            if Credentials.load(from: .server) != nil {
                                                try await AppSession.shared.switchBackToServer()
                                                onPaired()
                                            } else {
                                                AppSession.shared.goBack()
                                            }
                                        } catch {
                                            errorHeadline = "Can't return to the saved server yet."
                                            errorDetail = ServerConnectionGuidance.savedPairingFailure(error, server: savedServer)
                                        }
                                    }
                                }
                                .disabled(isPairing)
                            }
                            .padding(Theme.Spacing.x4)
                            .background(Theme.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Theme.live.opacity(0.35), lineWidth: 1))
                        } else if let savedServer {
                            Text("Your saved server is \(savedServer.absoluteString). Reconnect with the saved pairing; you don't need a new code after a disconnection.")
                                .font(.footnote).foregroundStyle(.secondary)
                        }
                        Button("Use a local or hosted model", systemImage: "apple.intelligence") { showingFallback = true }
                            .buttonStyle(.bordered)
                        Text("Apple Intelligence chat works right on this iPhone without a server or API key.")
                            .font(.footnote).foregroundStyle(.secondary)
                        ShareLink(
                            item: URL(string: "https://github.com/Spshulem/openAGI/releases/latest")!,
                            subject: Text("Download OpenAGI for Mac"),
                            message: Text("Install OpenAGI on your Mac, then open Menu → Connect a phone:")
                        ) {
                            Label("Send Mac app download link to yourself", systemImage: "paperplane")
                                .font(.footnote.weight(.semibold))
                        }
                        .buttonStyle(.bordered)
                        .accessibilityIdentifier("pairing-share-mac-link")
                        VStack(alignment: .leading, spacing: 8) {
                            Button(discovery.searching ? "Searching…" : "Find servers · Wi-Fi / Tailscale address", systemImage: "network") {
                                discovery.start(addresses: [savedServer, TailscaleServerAddress.parse(serverText)].compactMap { $0 })
                            }
                            .disabled(discovery.searching)
                            .accessibilityIdentifier("pairing-find-servers")
                            ForEach(discovery.servers) { server in
                                Button {
                                    serverText = server.address.absoluteString
                                    discovery.stop()
                                    // Scrolled again once the list collapses and the
                                    // keyboard is up (onChange below): this frame's
                                    // layout is about to change under it.
                                    scroll.scrollTo("pairing-code", anchor: .center)
                                    codeFocused = true
                                    Task { await triggerMacPairingPopup(for: server.address) }
                                } label: {
                                    VStack(alignment: .leading, spacing: 3) {
                                        HStack {
                                            Text(server.name).font(.subheadline.weight(.semibold))
                                            Spacer()
                                            Text("Tap to show code")
                                                .font(.caption2.weight(.semibold))
                                                .foregroundStyle(Theme.live)
                                        }
                                        Text(server.address.absoluteString).font(.caption)
                                        Text(server.reachable.map { $0 ? "Server reachable · tap to request code on Mac" : "Not reachable · check server and network" } ?? "Nearby announcement or connection check pending")
                                            .font(.caption).foregroundStyle(.secondary)
                                    }
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                }
                                .buttonStyle(.bordered)
                                .accessibilityIdentifier("pairing-discovered-server-\(server.id)")
                            }
                            if let promptNotice {
                                Label(promptNotice, systemImage: "macbook.and.iphone")
                                    .font(.footnote.weight(.medium))
                                    .foregroundStyle(Theme.live)
                            }
                            if let note = discovery.note { Text(note).font(.footnote).foregroundStyle(.secondary) }
                            Text("Tailscale does not broadcast servers. In Tailscale, open the device list → your Mac or Distiller → copy DNS name. Enter it below, then tap Find servers. Keep Tailscale and Use Tailscale DNS enabled on both devices.")
                                .font(.footnote).foregroundStyle(.secondary)
                        }
                        VStack(alignment: .leading, spacing: 8) {
                            Text("How to get a code").font(.headline)
                            Text("On your main server's dashboard, open Nodes → Connect a phone. On Mac, use Connect a phone… in the OpenAGI menu. You can also run this command on main. A worker Mac cannot issue main-server codes. You don't need to copy an auth token.")
                            Text("openagi pair-phone --platform ios").font(.system(.footnote, design: .monospaced)).textSelection(.enabled)
                            Text("Codes last 30 minutes and work once. Each phone needs its own code. Enter the server address printed with the code.")
                        }
                        .font(.footnote)

                        RowGroup {
                            VStack(alignment: .leading, spacing: Theme.Spacing.x1) {
                                Text("Daemon address")
                                    .font(Theme.Typography.caption)
                                    .foregroundStyle(Theme.muted)
                                TextField("http://mac.tail1234.ts.net:43210", text: $serverText)
                                    .font(Theme.Typography.dataMono)
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                    .keyboardType(.URL)
                                    .accessibilityIdentifier("pairing-server")
                                Text("Use the complete address shown with your code. HTTP and HTTPS can use different ports.")
                                    .font(.footnote).foregroundStyle(.secondary)
                                if let server = TailscaleServerAddress.parse(serverText),
                                   ServerConnectionGuidance.requiresTailscale(server) {
                                    Label(ServerConnectionGuidance.tailscaleRequirement, systemImage: "network")
                                        .font(.footnote)
                                        .accessibilityIdentifier("pairing-tailscale-required")
                                }
                                if let parsedServer = TailscaleServerAddress.parse(serverText), parsedServer.host != nil {
                                    Button {
                                        codeFocused = true
                                        Task { await triggerMacPairingPopup(for: parsedServer) }
                                    } label: {
                                        Label(promptingHost ? "Sending prompt to Mac…" : "Pop up pairing code on this computer", systemImage: "macbook.and.iphone")
                                            .font(.footnote.weight(.semibold))
                                    }
                                    .buttonStyle(.bordered)
                                    .disabled(promptingHost || isPairing)
                                    .padding(.top, 4)
                                }
                            }
                            .padding(Theme.Spacing.x4)
                        }

                        Text("Tailscale is optional: use a local Wi-Fi address or your server’s public HTTPS address instead.")
                            .font(.footnote).foregroundStyle(.secondary)

                        VStack(spacing: Theme.Spacing.x2) {
                            Text("Pairing code")
                                .font(Theme.Typography.caption)
                                .foregroundStyle(Theme.muted)
                            TextField("000000", text: $codeText)
                                .font(Theme.Typography.codeEntryMono)
                                .tracking(Theme.codeEntryTracking)
                                .kerning(Theme.codeEntryTracking)
                                .multilineTextAlignment(.center)
                                .keyboardType(.numberPad)
                                .focused($codeFocused)
                                .accessibilityIdentifier("pairing-code")
                                .frame(maxWidth: .infinity)
                            Text("Enter the one-time code from this server's dashboard: Nodes → Connect a phone. Your saved pairing stays in place until you tap Pair and the code is accepted.")
                                .font(.footnote).foregroundStyle(.secondary)
                        }
                        .id("pairing-code")
                        .frame(maxWidth: .infinity)

                        if let errorHeadline {
                            VStack(alignment: .leading, spacing: Theme.Spacing.x1) {
                                Text(errorHeadline)
                                    .font(Theme.Typography.body.weight(.semibold))
                                    .foregroundStyle(Theme.alert)
                                if let errorDetail {
                                    Text(errorDetail)
                                        .font(Theme.Typography.secondary)
                                        .foregroundStyle(Theme.muted)
                                }
                            }
                        }

                        PrimaryButton(title: didPair ? "Paired" : "Pair", isLoading: isPairing) {
                            Task { await pair() }
                        }
                        .disabled(isPairing || didPair || serverText.isEmpty || codeText.count != 6)
                        .accessibilityLabel(didPair ? "Paired" : "Pair with OpenAGI")
                    }
                    .padding(Theme.gutter)
                }
                .background(Theme.canvas)
                .accessibilityIdentifier("pairing-form")
                .sheet(isPresented: $showingFallback) { FallbackChatView() }
                .task {
                    if !ProcessInfo.processInfo.arguments.contains("--ui-testing") && !discovery.searching && discovery.servers.isEmpty {
                        discovery.start(addresses: [savedServer, TailscaleServerAddress.parse(serverText)].compactMap { $0 })
                    }
                }
                .onDisappear { discovery.stop() }
                // Selecting a server removes the result rows, raises the
                // number pad and may add a notice above the code, all after
                // the first scroll. Bring the code into view again once each
                // settles, so it never ends up under the keyboard.
                .onChange(of: codeFocused) { _, focused in
                    if focused { scrollToCode(scroll) }
                }
                .onChange(of: promptNotice) { _, _ in
                    if codeFocused { scrollToCode(scroll) }
                }
                .toolbar {
                    if let onCancel {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("Back", action: onCancel).disabled(isPairing)
                                .accessibilityIdentifier("pairing-cancel")
                        }
                    }
                }
            }
        }
    }

    private func triggerMacPairingPopup(for server: URL) async {
        guard !promptingHost else { return }
        promptingHost = true
        promptNotice = nil
        defer { promptingHost = false }
        do {
            try await DaemonClient.requestPairingPrompt(server: server, deviceName: Self.deviceName())
            promptNotice = "Check your Mac — the 6-digit pairing code window just popped up."
        } catch DaemonError.conflict {
            promptNotice = "Pairing window already requested — check your Mac screen."
        } catch {
            promptNotice = "On your Mac menu bar, click OpenAGI → Connect a phone… to view the 6-digit code."
        }
    }

    private func pair() async {
        errorHeadline = nil
        errorDetail = nil
        guard let server = TailscaleServerAddress.parse(serverText), server.host != nil else {
            errorHeadline = "That address can't be reached from a phone."
            errorDetail = "Enter the full address the daemon printed, including http:// or https://."
            return
        }
        isPairing = true
        defer { isPairing = false }

        let nodeID = "mobile:" + UUID().uuidString
        let token = Self.generateNodeToken()

        do {
            let enrollment = try await DaemonClient.enroll(
                server: server, code: codeText, nodeID: nodeID, nodeToken: token, name: Self.deviceName()
            )
            let credentials = Credentials(server: server, nodeID: enrollment.node.id, token: enrollment.nodeToken)
            try credentials.save()
            try? credentials.save(to: .server)
            AppSession.shared.prepareForPairing()
            // Kick the first refresh so the day's tasks are already on disk
            // by the time the tab bar appears; failure here is not fatal to
            // pairing itself, so it's not surfaced as a pairing error.
            let client = DaemonClient(server: credentials.server, nodeID: credentials.nodeID, token: credentials.token)
            _ = await RefreshCoordinator(client: client).refresh()
            didPair = true
            onPaired()
        } catch let error as DaemonError {
            (errorHeadline, errorDetail) = Self.message(for: error, server: server)
        } catch {
            errorHeadline = "Pairing failed."
            errorDetail = error.localizedDescription
        }
    }

    // A 43-character base64url token with no padding: 32 random bytes
    // base64-encode to 44 characters with one trailing `=`, which trimming
    // removes.
    static func generateNodeToken() -> String {
        Data((0..<32).map { _ in UInt8.random(in: 0...255) })
            .base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    private static func deviceName() -> String {
        #if os(iOS)
        UIDevice.current.name
        #else
        "iOS"
        #endif
    }

    // DESIGN.md's copy rules, verbatim where they give exact wording.
    private static func message(for error: DaemonError, server: URL) -> (headline: String, detail: String) {
        switch error {
        case .unreachableHost(let host) where HostAllowlist.isBlockedByAppTransportSecurity(host):
            return ("That address can't be reached from a phone.",
                    "iOS blocks plain http to Tailscale's 100.x range. Pair using the *.ts.net address instead.")
        case .unreachableHost:
            return ("That address can't be reached from a phone.",
                    "Plain http works only on a tailnet or your home network. Loopback never works — the phone isn't the machine.")
        case .unauthorized:
            return ("That code didn't work.", "Codes last 30 minutes and work once. Run openagi pair-phone for a new one.")
        case .conflict:
            return ("This phone is already paired.", "Revoke it from Settings first, then pair again.")
        case .transport(let cause):
            return ("Can't reach OpenAGI.", PairingConnectionFailure.detail(for: cause, server: server))
        case .mainConnection(let issue):
            return ("Main connection needs attention", issue.message)
        case .notFound, .server, .malformedResponse, .agentHostDisabled, .imagesUnsupported, .invalidImages:
            return ("Pairing failed.", "Try again.")
        }
    }
}
