// Splits the app icon into the visionOS icon's layers. Run on a Mac:
//   swift make-icon.swift <AppIcon.png> <AppIcon.solidimagestack>
// Back: opaque. Middle: ring and leaves. Front: face. (Artwork on the back
// layer alone gives an icon with no depth.)
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

let args = CommandLine.arguments
let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: args[1]) as CFURL, nil)!
let icon = CGImageSourceCreateImageAtIndex(source, 0, nil)!
let size = 1024
let space = CGColorSpace(name: CGColorSpace.sRGB)!

func context(alpha: CGImageAlphaInfo) -> CGContext {
    CGContext(data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: size * 4, space: space, bitmapInfo: alpha.rawValue)!
}
func write(_ image: CGImage, _ layer: String) {
    let url = URL(fileURLWithPath: args[2]).appendingPathComponent("\(layer).solidimagestacklayer/Content.imageset/\(layer).png")
    let out = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(out, image, nil)
    precondition(CGImageDestinationFinalize(out))
}

let input = context(alpha: .noneSkipLast)
input.draw(icon, in: CGRect(x: 0, y: 0, width: size, height: size))
let pixels = input.data!.bindMemory(to: UInt8.self, capacity: size * size * 4)

// The mark on transparency: remove the white it was drawn on.
func layer(_ include: (Int, Int) -> Bool) -> CGImage {
    let out = context(alpha: .premultipliedLast)
    let target = out.data!.bindMemory(to: UInt8.self, capacity: size * size * 4)
    for y in 0..<size {
        for x in 0..<size {
            let i = (y * size + x) * 4
            let rgb = (0..<3).map { Double(pixels[i + $0]) }
            let alpha = include(x, y) ? min(1, max(0, (255 - rgb.min()! - 16) / 110)) : 0
            for c in 0..<3 { target[i + c] = UInt8(min(255 * alpha, max(0, rgb[c] - (1 - alpha) * 255))) }
            target[i + 3] = UInt8(alpha * 255)
        }
    }
    return out.makeImage()!
}
let face = { (x: Int, y: Int) in (310...710).contains(x) && (320...615).contains(y) }
write(layer(face), "Front")
write(layer { !face($0, $1) }, "Middle")

let back = context(alpha: .noneSkipLast)
let colors = [CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1), CGColor(srgbRed: 0.84, green: 0.96, blue: 0.91, alpha: 1)] as CFArray
back.drawLinearGradient(CGGradient(colorsSpace: space, colors: colors, locations: [0, 1])!,
                        start: CGPoint(x: 0, y: size), end: CGPoint(x: size, y: 0), options: [])
write(back.makeImage()!, "Back")
