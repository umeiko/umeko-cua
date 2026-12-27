import AppKit

// A custom-drawn view with no AXPress, like a Flutter surface. Only a
// correctly addressed click inside the text rectangle changes the title.
final class Canvas: NSView {
    override func draw(_ rect: NSRect) {
        NSColor.white.setFill()
        bounds.fill()
        ("LIVE" as NSString).draw(at: NSPoint(x: 16, y: 8), withAttributes: [
            .font: NSFont.boldSystemFont(ofSize: 22), .foregroundColor: NSColor.black,
        ])
    }

    override func mouseDown(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        if NSRect(x: 16, y: 8, width: 52, height: 26).contains(point) {
            window?.title = "Canvas clicked"
        }
    }
}

final class Fixture: NSObject {
    let window = NSWindow(contentRect: NSRect(x: 50, y: 50, width: 320, height: 154),
                          styleMask: [.titled, .closable, .miniaturizable],
                          backing: .buffered, defer: false)
    let field = NSTextField(frame: NSRect(x: 20, y: 110, width: 280, height: 24))

    override init() {
        super.init()
        window.isReleasedWhenClosed = false
        window.title = "Umeko Fixture"
        field.setAccessibilityLabel("Test field")
        let secure = NSSecureTextField(frame: NSRect(x: 20, y: 70, width: 280, height: 24))
        secure.setAccessibilityLabel("Excluded fixture control")
        let button = NSButton(title: "Apply fixture", target: self, action: #selector(apply))
        button.frame = NSRect(x: 20, y: 20, width: 160, height: 32)
        let canvas = Canvas(frame: NSRect(x: 210, y: 12, width: 88, height: 42))
        canvas.setAccessibilityElement(true)
        canvas.setAccessibilityRole(.group)
        for view in [field, secure, button, canvas] { window.contentView?.addSubview(view) }

    }

    @objc func apply() {
        window.title = field.stringValue == "fixture-value" ? "Applied" : "Mismatch"
    }

    func report() {
        let size = window.convertToBacking(window.frame).size
        FileHandle.standardOutput.write(Data("[\(Int(size.width)),\(Int(size.height))]\n".utf8))
    }
}

final class Delegate: NSObject, NSApplicationDelegate {
    var fixture: Fixture?
    func applicationDidFinishLaunching(_ notification: Notification) {
        app.mainMenu = NSMenu()
        let fixture = Fixture()
        self.fixture = fixture
        fixture.window.orderFront(nil)
        fixture.report()
        DispatchQueue.global().async {
            while let command = readLine() {
                DispatchQueue.main.async {
                    // Inspect the WindowServer from outside the helper. Sending the
                    // helper another request would let it drain pending UI work.
                    if command.hasPrefix("overlays "), let pid = Int32(command.dropFirst(9)) {
                        let windows = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID)
                            as? [[String: Any]]
                        let count = windows?.filter {
                            ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid &&
                            ($0[kCGWindowLayer as String] as? NSNumber)?.intValue == NSWindow.Level.floating.rawValue
                        }.count ?? -1
                        FileHandle.standardOutput.write(Data("\(count)\n".utf8))
                        return
                    }
                    switch command {
                    case "reset": fixture.window.title = "Umeko Fixture"
                    case "close": fixture.window.close()
                    case "minimize": fixture.window.miniaturize(nil)
                    case "restore": fixture.window.deminiaturize(nil)
                    case "resize": fixture.window.setContentSize(NSSize(width: 420, height: 210))
                    default: break
                    }
                    fixture.report()
                }
            }
            DispatchQueue.main.async { app.terminate(nil) }
        }
    }
}
let app = NSApplication.shared
let delegate = Delegate()
app.setActivationPolicy(.regular)
app.delegate = delegate
app.run()
