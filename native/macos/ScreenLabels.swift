import CoreGraphics
import Vision

// Read only the authorized window frame. Locations use the same top-left
// image pixels as click(), including on displays with a non-unit backing scale.
@available(macOS 14.0, *)
func screenLabels(_ image: CGImage, width: Int, height: Int) throws -> [[String: Any]] {
    // Small, unscaled Flutter windows often have 11–13 px button labels.
    // Enlarge only the OCR input, not screenshots, frame patches or coordinates.
    var input = image
    if image.width * image.height <= 1_200_000,
       let context = CGContext(data:nil, width:image.width*2, height:image.height*2,
                               bitsPerComponent:8, bytesPerRow:0, space:CGColorSpaceCreateDeviceRGB(),
                               bitmapInfo:CGImageAlphaInfo.premultipliedLast.rawValue) {
        context.interpolationQuality = .high
        context.draw(image, in:CGRect(x:0,y:0,width:context.width,height:context.height))
        input = context.makeImage() ?? image
    }
    let request = VNRecognizeTextRequest()
    request.minimumTextHeight = 0.008
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["zh-Hans", "en-US"]
    request.usesLanguageCorrection = false
    try VNImageRequestHandler(cgImage: input, options: [:]).perform([request])
    return (request.results ?? []).prefix(256).compactMap { row in
        guard let label = row.topCandidates(1).first else { return nil }
        let text = label.string.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, text.count <= 256 else { return nil }
        let box = row.boundingBox
        let x = Int(box.midX * CGFloat(width))
        let y = Int((1 - box.midY) * CGFloat(height))
        guard (0..<width).contains(x), (0..<height).contains(y) else { return nil }
        return ["text": text, "point": [x, y]]
    }
}
