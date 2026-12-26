import SwiftUI

enum VisionScene {
    static let main = "main"
    static let presence = "presence"
    // One value, so opening the presence again brings back the same volume.
    static let agent = "agent"
}

@main
struct OpenAGIVisionApp: App {
    @State private var model = VisionModel()

    var body: some Scene {
        WindowGroup(id: VisionScene.main) {
            MainWindow().environment(model)
        }
        .defaultSize(width: 1040, height: 720)

        WindowGroup(id: VisionScene.presence, for: String.self) { _ in
            PresenceVolume().environment(model)
        }
        .windowStyle(.volumetric)
        .defaultSize(width: 0.36, height: 0.36, depth: 0.2, in: .meters)
        .defaultWindowPlacement { _, context in
            if let main = context.windows.first(where: { $0.id == VisionScene.main }) {
                return WindowPlacement(.trailing(main))
            }
            return WindowPlacement(.none)
        }
    }
}

struct MainWindow: View {
    @Environment(VisionModel.self) private var model
    @Environment(\.openWindow) private var openWindow
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        Group {
            if model.isPaired { ChatWindow() } else { OnboardingWindow() }
        }
        .task { await model.start() }
        .onChange(of: model.presenceRequests) { _, _ in
            openWindow(id: VisionScene.presence, value: VisionScene.agent)
        }
        .onChange(of: scenePhase) { _, phase in model.mainPhaseChanged(active: phase == .active) }
        .onOpenURL { url in
            // A pairing link only fills in the form; the person still connects.
            if let payload = PairingPayload(url: url) { model.pairingLink = payload }
        }
    }
}
