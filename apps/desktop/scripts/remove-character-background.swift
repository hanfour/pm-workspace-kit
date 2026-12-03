// macOS 14+: local Vision foreground extraction. No external API.
import Foundation
import Vision
import CoreImage
import AppKit

func extract(_ input: String, _ output: String) throws {
    let source = URL(fileURLWithPath: input)
    let destination = URL(fileURLWithPath: output)
    let handler = VNImageRequestHandler(url: source, options: [:])
    let request = VNGenerateForegroundInstanceMaskRequest()
    try handler.perform([request])
    guard let observation = request.results?.first, !observation.allInstances.isEmpty else {
        throw NSError(domain: "OneADCutout", code: 1, userInfo: [NSLocalizedDescriptionKey: "No foreground found"])
    }
    let buffer = try observation.generateMaskedImage(ofInstances: observation.allInstances, from: handler, croppedToInstancesExtent: false)
    let image = CIImage(cvPixelBuffer: buffer)
    let context = CIContext(options: [.useSoftwareRenderer: false])
    guard let cgImage = context.createCGImage(image, from: image.extent, format: .RGBA8, colorSpace: CGColorSpaceCreateDeviceRGB()),
          let png = NSBitmapImageRep(cgImage: cgImage).representation(using: .png, properties: [:]) else {
        throw NSError(domain: "OneADCutout", code: 2, userInfo: [NSLocalizedDescriptionKey: "Could not encode PNG"])
    }
    try png.write(to: destination)
    print("Saved \(destination.lastPathComponent): \(cgImage.width)x\(cgImage.height), foreground instances \(observation.allInstances.count)")

}

guard CommandLine.arguments.count >= 3, CommandLine.arguments.count % 2 == 1 else {
    fputs("Usage: swift remove-character-background.swift input.png output.png [input.png output.png ...]\n", stderr)
    exit(64)
}

do {
    for index in stride(from: 1, to: CommandLine.arguments.count, by: 2) {
        try extract(CommandLine.arguments[index], CommandLine.arguments[index + 1])
    }
} catch {
    fputs("Cutout failed: \(error)\n", stderr)
    exit(1)
}
