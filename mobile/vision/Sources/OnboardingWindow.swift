import SupervisorChannelsKit
import SwiftUI

/// Setup in the room: the agent floats in front of a glass window, and the
/// step controls sit in an ornament below it.
struct OnboardingWindow: View {
    enum Step: Int, CaseIterable { case meet, find, code }

    @Environment(VisionModel.self) private var model
    @State private var step: Step = .meet
    @State private var discovery = ServerDiscovery()
    @State private var address = ""
    @State private var code = ""
    @State private var pairing = false
    @State private var error: String?

    var body: some View {
        HStack(spacing: 24) {
            AgentMarkView(mood: pairing ? .thinking : .idle)
                .frame(width: 400)
                .padding(.leading, 40)
                .frame(maxHeight: .infinity)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 24) { content }
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(48)
        .ornament(attachmentAnchor: .scene(.bottom), contentAlignment: .top) { controls.padding(.top, 16) }
        .onChange(of: model.pairingLink, initial: true) { _, link in
            guard let link else { return }
            address = link.serverURL.absoluteString; code = link.code; step = .code
        }
        .onAppear {
            #if DEBUG
            if VisionDemo.requested == .setup { address = "studio.example.ts.net:43210"; step = .code; code = "123456" }
            #endif
        }
        .onDisappear { discovery.stop() }
    }

    @ViewBuilder private var content: some View {
        switch step {
        case .meet:
            Text("Meet your agent").font(.extraLargeTitle2)
            Text("It lives in your room, tells you when it needs a decision, and listens when you tap it.")
                .font(.title3).foregroundStyle(.secondary)
        case .find:
            Text("Find your OpenAGI").font(.extraLargeTitle2)
            Text("Choose the computer that runs OpenAGI, or enter its address.").foregroundStyle(.secondary)
            ForEach(discovery.servers.prefix(3)) { server in
                Button { address = server.address.absoluteString; advance() } label: {
                    Label {
                        VStack(alignment: .leading) {
                            Text(server.name)
                            Text(server.address.absoluteString).font(.caption).foregroundStyle(.secondary)
                        }
                    } icon: { Image(systemName: "desktopcomputer") }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .buttonBorderShape(.roundedRectangle)
                .controlSize(.large)
            }
            if discovery.searching && discovery.servers.isEmpty {
                HStack(spacing: 12) { ProgressView(); Text("Looking on your network…").foregroundStyle(.secondary) }
            }
            TextField("Address, like main.tail1234.ts.net:43210", text: $address)
                .textFieldStyle(.roundedBorder)
                .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                .onSubmit { if canContinue { advance() } }
        case .code:
            Text("Enter the code").font(.extraLargeTitle2)
            Text("On your Mac, open the OpenAGI menu and choose **Connect a phone…** to see a 6-digit code.")
                .foregroundStyle(.secondary)
            TextField("6-digit code", text: $code)
                .textFieldStyle(.roundedBorder)
                .font(.title.monospacedDigit())
                .keyboardType(.numberPad)
                .frame(width: 240)
                .onChange(of: code) { _, new in
                    let digits = String(new.filter(\.isNumber).prefix(6))
                    if digits != new { code = digits }
                }
            Label(address, systemImage: "desktopcomputer").font(.callout).foregroundStyle(.secondary)
        }
        if let error { Text(error).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true) }
    }

    private var controls: some View {
        HStack(spacing: 24) {
            if step != .meet {
                Button("Back", systemImage: "chevron.left") { back() }.labelStyle(.iconOnly).disabled(pairing)
            }
            HStack(spacing: 8) {
                ForEach(Step.allCases, id: \.self) { item in
                    Circle().fill(item == step ? .primary : .tertiary).frame(width: 8, height: 8)
                }
            }
            .accessibilityElement()
            .accessibilityLabel("Step \(step.rawValue + 1) of \(Step.allCases.count)")
            Button(step == .code ? (pairing ? "Connecting…" : "Connect") : "Continue") { advance() }
                .buttonStyle(.borderedProminent)
                .tint(AgentPalette.green)
                .disabled(!canContinue || pairing)
        }
        .padding(16)
        .glassBackgroundEffect(in: .capsule)
    }

    private var canContinue: Bool {
        switch step {
        case .meet: true
        case .find: TailscaleServerAddress.parse(address) != nil
        case .code: code.count == 6
        }
    }

    private func back() {
        error = nil
        step = Step(rawValue: step.rawValue - 1) ?? .meet
        if step == .find { search() }
    }

    private func advance() {
        error = nil
        switch step {
        case .meet: step = .find; search()
        case .find: discovery.stop(); step = .code
        case .code: Task { await pair() }
        }
    }

    private func search() { discovery.start(addresses: [TailscaleServerAddress.parse(address)].compactMap { $0 }) }

    private func pair() async {
        guard let entered = TailscaleServerAddress.parse(address) else { error = "Check the address and try again."; return }
        pairing = true
        defer { pairing = false }
        guard let server = await TailscaleServerAddress.resolve(entered) else {
            error = "Vision Pro can't use that address. Enter the server's Tailscale name (ending in .ts.net), a local address, or an HTTPS address."
            return
        }
        do {
            try await model.pair(server: server, code: code)
            _ = await model.allowPings()
            model.requestPresence()
        } catch DaemonError.unauthorized {
            error = "That code didn't work. Codes expire quickly, so get a new one on your Mac."
        } catch let failure as CredentialsError {
            error = failure.localizedDescription
        } catch DaemonError.transport(let underlying) {
            // The iPhone app's diagnosis, in this device's words.
            error = PairingConnectionFailure.detail(for: underlying, server: server)
                .replacingOccurrences(of: "phone", with: "Vision Pro")
        } catch {
            self.error = "OpenAGI couldn't complete the connection. Update it on your Mac, then try again."
        }
    }
}
