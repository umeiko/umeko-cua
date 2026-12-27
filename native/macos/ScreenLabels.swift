import CoreGraphics
import Vision

// Read only the authorized window frame. Locations use the same top-left
// image pixels as click(), including on displays with a non-unit backing scale.
@available(macOS 14.0, *)
func screenLabels(_ image: CGImage) throws -> [[String: Any]] {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["zh-Hans", "en-US"]
    request.usesLanguageCorrection = false
    try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
    return (request.results ?? []).prefix(256).compactMap { row in
        guard let label = row.topCandidates(1).first else { return nil }
        let text = label.string.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, text.count <= 256 else { return nil }
        let box = row.boundingBox
        let x = Int(box.midX * CGFloat(image.width))
        let y = Int((1 - box.midY) * CGFloat(image.height))
        guard (0..<image.width).contains(x), (0..<image.height).contains(y) else { return nil }
        return ["text": text, "point": [x, y]]
    }
}
