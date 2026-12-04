import AppKit
import QuartzCore

// Use public macOS APIs to resize the original artwork and clip its corners.
guard CommandLine.arguments.count == 3 else {
    fputs("Usage: render-app-icon.swift SOURCE.png OUTPUT.png\n", stderr)
    exit(1)
}
let sourceURL = URL(fileURLWithPath: CommandLine.arguments[1])
let outputURL = URL(fileURLWithPath: CommandLine.arguments[2])
guard let image = NSImage(contentsOf: sourceURL),
      let source = image.cgImage(forProposedRect: nil, context: nil, hints: nil),
      source.width == source.height, source.width >= 512 else {
    fputs("Source must be a square image of at least 512px\n", stderr)
    exit(1)
}
let canvas = 1024
let tile: CGFloat = 824
let padding = (CGFloat(canvas) - tile) / 2
guard let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
      let context = CGContext(data: nil, width: canvas, height: canvas,
                              bitsPerComponent: 8, bytesPerRow: canvas * 4,
                              space: colorSpace,
                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
    fputs("Could not create macOS image context\n", stderr)
    exit(1)
}
context.clear(CGRect(x: 0, y: 0, width: canvas, height: canvas))
let root = CALayer()
root.frame = CGRect(x: 0, y: 0, width: canvas, height: canvas)
let artwork = CALayer()
artwork.frame = CGRect(x: padding, y: padding, width: tile, height: tile)
artwork.contents = source
artwork.contentsGravity = .resizeAspect
artwork.minificationFilter = .trilinear
artwork.magnificationFilter = .linear
artwork.cornerRadius = 185
artwork.cornerCurve = .continuous
artwork.masksToBounds = true
root.addSublayer(artwork)
root.render(in: context)
guard let rendered = context.makeImage(),
      let png = NSBitmapImageRep(cgImage: rendered).representation(using: .png, properties: [:]) else {
    fputs("Could not encode macOS PNG\n", stderr)
    exit(1)
}
try png.write(to: outputURL, options: .atomic)
