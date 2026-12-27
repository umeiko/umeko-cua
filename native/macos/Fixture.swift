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

    override func scrollWheel(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        if bounds.contains(point) {
            window?.title = event.scrollingDeltaY < 0 ? "Scrolled down" : "Scrolled up"
        }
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

    let secure = NSSecureTextField(frame: NSRect(x: 20, y: 70, width: 280, height: 24))

    override init() {
        super.init()
        window.isReleasedWhenClosed = false
        window.title = "Umeko Fixture"
        field.target = self
        field.action = #selector(apply)
        field.setAccessibilityLabel("Test field")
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
                        let panels = windows?.filter {
                            ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid &&
                            ($0[kCGWindowLayer as String] as? NSNumber)?.intValue == NSWindow.Level.floating.rawValue
                        }.compactMap { row -> [String:Int]? in
                            guard var frame = row[kCGWindowBounds as String] as? [String:Int],
                                  let id = row[kCGWindowNumber as String] as? Int else { return nil }
                            frame["id"] = id
                            return frame
                        } ?? []
                        var data = try! JSONSerialization.data(withJSONObject:panels)
                        data.append(10)
                        FileHandle.standardOutput.write(data)
                        return
                    }
                    switch command {
                    // Keep the fixture frontmost and stop caret blinking so PNG
                    // equality measures just the presence of the overlay.
                    case "settle":
                        app.activate(ignoringOtherApps: true)
                        fixture.window.makeKeyAndOrderFront(nil)
                        fixture.window.makeFirstResponder(nil)
                    case "focus", "secure":
                        app.activate(ignoringOtherApps:true)
                        fixture.window.makeKeyAndOrderFront(nil)
                        fixture.field.stringValue = ""
                        fixture.window.makeFirstResponder(command == "secure" ? fixture.secure : fixture.field)
                    case "value":
                        let data = try! JSONSerialization.data(withJSONObject:[fixture.field.stringValue])
                        FileHandle.standardOutput.write(data + Data([10]))
                        return
                    case "primary":
                        let screen = NSScreen.screens[0].visibleFrame
                        let size = fixture.window.frame.size
                        fixture.window.setFrameOrigin(NSPoint(x:screen.midX - size.width/2, y:screen.midY - size.height/2))
                        fixture.window.makeKeyAndOrderFront(nil)
                        fixture.window.makeFirstResponder(nil)
                    case "canvasPoint":
                        // Fixture-local coordinates only. Never guess a point on the user's desktop.
                        let screen = NSScreen.screens[0].frame
                        let point = fixture.window.convertPoint(toScreen: NSPoint(x:252,y:34))
                        let local = NSPoint(x:252,y:34)
                        let own = fixture.window.isKeyWindow && app.isActive &&
                            NSWindow.windowNumber(at:point,belowWindowWithWindowNumber:0) == fixture.window.windowNumber &&
                            fixture.window.contentView?.hitTest(local) is Canvas
                        let value = own ? [point.x-screen.minX, screen.maxY-point.y, screen.width, screen.height] : []
                        let data = try! JSONSerialization.data(withJSONObject:value)
                        FileHandle.standardOutput.write(data + Data([10]))
                        return
                    case "reset": fixture.window.title = "Umeko Fixture"
                    case "close": fixture.window.close()
                    case "minimize": fixture.window.miniaturize(nil)
                    case "restore": fixture.window.deminiaturize(nil)
                    case "wide":
                        fixture.window.setContentSize(NSSize(width: 1100, height: 310))
                        fixture.window.center()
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
