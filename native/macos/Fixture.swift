import AppKit

// No keyboard or mouse automation. The parent controls this window over a pipe.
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
        for view in [field, secure, button] { window.contentView?.addSubview(view) }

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
