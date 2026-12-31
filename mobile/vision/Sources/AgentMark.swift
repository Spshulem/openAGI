import RealityKit
import SwiftUI
import UIKit

enum AgentPalette {
    static let green = Color(red: 0.10, green: 0.66, blue: 0.50)
    static let mint = UIColor(red: 0.12, green: 0.83, blue: 0.64, alpha: 1)
    static let lime = UIColor(red: 0.60, green: 0.89, blue: 0.31, alpha: 1)
    static let amber = UIColor(red: 1.00, green: 0.70, blue: 0.25, alpha: 1)
    static let blue = UIColor(red: 0.35, green: 0.70, blue: 1.00, alpha: 1)
    static let grey = UIColor(white: 0.55, alpha: 1)
}

/// The OpenAGI mark built in 3D from the app icon's own shapes: a ring, a
/// face with two eyes, and two leaves. Sized to fit 0.2 m.
@MainActor
final class AgentRig {
    let root = Entity()
    var mood: VisionModel.Mood = .idle { didSet { if mood != oldValue { recolor() } } }
    var reduceMotion = false

    private let ring = Entity()
    private let face = Entity()
    private var eyes: [Entity] = []
    private var tinted: [ModelEntity] = []
    private var time: Float = 0
    var subscription: EventSubscription?

    func build() async {
        // Icon units (1024 square, y down) to metres, centred, y up.
        let scale: CGFloat = 0.2 / 700
        let place = CGAffineTransform(a: scale, b: 0, c: 0, d: -scale, tx: -512 * scale, ty: 500 * scale)

        var arc = Path()
        arc.addArc(center: CGPoint(x: 512, y: 475), radius: 296, startAngle: .degrees(-77), endAngle: .degrees(64), clockwise: false)
        arc.move(to: CGPoint(x: 512 + 296 * cos(116 * CGFloat.pi / 180), y: 475 + 296 * sin(116 * CGFloat.pi / 180)))
        arc.addArc(center: CGPoint(x: 512, y: 475), radius: 296, startAngle: .degrees(116), endAngle: .degrees(257), clockwise: false)
        await add(arc.strokedPath(StrokeStyle(lineWidth: 42, lineCap: .round)).applying(place), depth: 0.012, z: 0, to: ring)

        var leaves = Path()
        leaves.move(to: CGPoint(x: 508, y: 850))
        leaves.addQuadCurve(to: CGPoint(x: 347, y: 640), control: CGPoint(x: 370, y: 800))
        leaves.addQuadCurve(to: CGPoint(x: 508, y: 850), control: CGPoint(x: 500, y: 650))
        leaves.closeSubpath()
        await add(leaves.applying(place), depth: 0.010, z: 0.010, to: ring, color: AgentPalette.lime)
        let mirrored = leaves.applying(CGAffineTransform(a: -1, b: 0, c: 0, d: 1, tx: 1024, ty: 0))
        await add(mirrored.applying(place), depth: 0.010, z: 0.010, to: ring)

        // Outer minus inner: stroking this shape leaves spikes at its joins.
        let outline = Path(roundedRect: CGRect(x: 334, y: 340, width: 352, height: 254), cornerRadius: 120)
            .subtracting(Path(roundedRect: CGRect(x: 370, y: 377, width: 280, height: 181), cornerRadius: 85))
        await add(outline.applying(place), depth: 0.014, z: 0.028, to: face)
        for x in [446.0, 573.0] {
            let eye = Entity()
            eye.position = [Float((x - 512) * scale), Float((500 - 468) * scale), 0]
            let shape = Path(roundedRect: CGRect(x: -17, y: -36, width: 34, height: 72), cornerRadius: 17)
                .applying(CGAffineTransform(scaleX: scale, y: scale))
            await add(shape, depth: 0.012, z: 0.030, to: eye)
            eyes.append(eye)
            face.addChild(eye)
        }

        root.addChild(ring)
        root.addChild(face)
        root.components.set(InputTargetComponent())
        root.components.set(CollisionComponent(shapes: [.generateSphere(radius: 0.1)]))
        root.components.set(HoverEffectComponent())
        var access = AccessibilityComponent()
        access.isAccessibilityElement = true
        access.label = "Your agent"
        access.traits = [.button]
        root.components.set(access)
        recolor()
    }

    private func add(_ path: Path, depth: Float, z: Float, to parent: Entity, color: UIColor? = nil) async {
        var options = MeshResource.ShapeExtrusionOptions()
        options.extrusionMethod = .linear(depth: depth)
        options.chamferRadius = 0.0015
        options.boundaryResolution = .uniformSegmentsPerSpan(segmentCount: 24)
        guard let mesh = try? await MeshResource(extruding: path, extrusionOptions: options) else { return }
        let part = ModelEntity(mesh: mesh, materials: [Self.material(color ?? AgentPalette.mint)])
        part.position.z = z
        parent.addChild(part)
        if color == nil { tinted.append(part) }
    }

    private static func material(_ color: UIColor) -> PhysicallyBasedMaterial {
        var material = PhysicallyBasedMaterial()
        material.baseColor = .init(tint: color)
        material.roughness = 0.25
        material.metallic = 0.1
        material.clearcoat = .init(floatLiteral: 1)
        material.emissiveColor = .init(color: color)
        material.emissiveIntensity = 0.35
        return material
    }

    private func recolor() {
        let color: UIColor = switch mood {
        case .idle, .thinking: AgentPalette.mint
        case .listening: AgentPalette.blue
        case .attention: AgentPalette.amber
        case .offline: AgentPalette.grey
        }
        for part in tinted { part.model?.materials = [Self.material(color)] }
    }

    func tick(_ delta: Float) {
        time += delta
        let blink: Float = time.truncatingRemainder(dividingBy: 4.2) < 0.14 ? 0.12 : 1
        for eye in eyes { eye.scale.y = mood == .listening ? 1.2 : blink }
        guard !reduceMotion else { face.position = .zero; ring.scale = .one; root.orientation = .init(); return }
        face.position.y = sin(time * 1.4) * 0.003
        let pulse: Float = switch mood {
        case .listening: 1 + 0.03 * sin(time * 6)
        case .attention: 1 + 0.025 * sin(time * 3)
        default: 1
        }
        ring.scale = .init(repeating: pulse)
        let sway: Float = mood == .thinking ? 0.45 * sin(time * 2.4) : 0.12 * sin(time * 0.6)
        root.orientation = simd_quatf(angle: sway, axis: [0, 1, 0])
    }
}

struct AgentMarkView: View {
    let mood: VisionModel.Mood
    /// Metres above the centre, to clear controls below it.
    var lift: Float = 0
    var onTap: (() -> Void)?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var rig = AgentRig()

    var body: some View {
        RealityView { content in
            await rig.build()
            let stand = Entity()
            stand.position.y = lift
            stand.addChild(rig.root)
            content.add(stand)
            let rig = rig
            rig.subscription = content.subscribe(to: SceneEvents.Update.self) { event in
                rig.tick(Float(event.deltaTime))
            }
        } update: { _ in
            rig.mood = mood
            rig.reduceMotion = reduceMotion
        }
        .gesture(TapGesture().targetedToAnyEntity().onEnded { _ in onTap?() })
    }
}
