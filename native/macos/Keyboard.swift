import AppKit
import ApplicationServices
import Carbon.HIToolbox

// Typed text goes directly to the selected process. Never borrow the clipboard
// or change the user's keyboard layout. Key names refer to US physical keys.
private let keyCodes: [String:CGKeyCode] = [
    "a":0,"s":1,"d":2,"f":3,"h":4,"g":5,"z":6,"x":7,"c":8,"v":9,"b":11,
    "q":12,"w":13,"e":14,"r":15,"y":16,"t":17,"1":18,"2":19,"3":20,"4":21,
    "6":22,"5":23,"=":24,"9":25,"7":26,"-":27,"8":28,"0":29,"]":30,"o":31,
    "u":32,"[":33,"i":34,"p":35,"enter":36,"return":36,"l":37,"j":38,"'":39,
    "k":40,";":41,"\\":42,",":43,"/":44,"n":45,"m":46,".":47,"tab":48,
    "f1":122,"f2":120,"f3":99,"f4":118,"f5":96,"f6":97,
    "f7":98,"f8":100,"f9":101,"f10":109,"f11":103,"f12":111,
    "space":49,"`":50,"backspace":51,"escape":53,"esc":53,"home":115,
    "pageup":116,"delete":117,"end":119,"pagedown":121,"left":123,"right":124,
    "down":125,"up":126,"arrowleft":123,"arrowright":124,"arrowdown":125,"arrowup":126
]

private func keyModifiers(_ names: [String]) throws -> CGEventFlags {
    var result = CGEventFlags()
    for name in names {
        switch name.lowercased() {
        case "shift": result.insert(.maskShift)
        case "cmd", "command", "meta": result.insert(.maskCommand)
        case "option", "alt": result.insert(.maskAlternate)
        case "control", "ctrl": result.insert(.maskControl)
        default: throw Failure("invalid_params","Unknown modifier. Use Command, Control, Shift or Option.")
        }
    }
    return result
}

private func focus(_ target: Target) throws -> AXUIElement {
    let pid = target.app.processIdentifier
    let app = AXUIElementCreateApplication(pid)
    var owner: pid_t = 0
    guard !target.app.isTerminated, target.app.isActive, AXIsProcessTrusted(),
          !IsSecureEventInputEnabled(),
          let window = attribute(app,kAXFocusedWindowAttribute), CFEqual(window,target.window),
          let raw = attribute(app,kAXFocusedUIElementAttribute),
          CFGetTypeID(raw) == AXUIElementGetTypeID() else {
        throw Failure("no_focus","Focus the intended field in the selected window, then observe it again.")
    }
    let element = raw as! AXUIElement
    var node = element
    for _ in 0..<32 {
        guard AXUIElementGetPid(node,&owner) == .success, owner == pid,
              attribute(node,kAXEnabledAttribute) as? Bool != false,
              text(node,kAXSubroleAttribute) != "AXSecureTextField",
              attribute(node,"AXProtectedContent") as? Bool != true else { break }
        if same(node,target.window) { return element }
        guard let parent = attribute(node,kAXParentAttribute),
              CFGetTypeID(parent) == AXUIElementGetTypeID() else { break }
        node = parent as! AXUIElement
    }
    throw Failure("no_focus","Cannot verify a non-secure focus in this window.")
}

// Some cross-platform apps track modifier state from flagsChanged rather than
// the key event alone. Deliver one balanced chord to the same process.
private func postChord(_ down: CGEvent, _ up: CGEvent, _ flags: CGEventFlags, to pid: pid_t) throws {
    if flags.isEmpty {
        down.postToPid(pid)
        up.postToPid(pid)
        return
    }
    let codes: [(CGEventFlags, CGKeyCode)] = [(.maskControl,59),(.maskAlternate,58),(.maskShift,56),(.maskCommand,55)]
    var held = CGEventFlags()
    var press: [CGEvent] = [], release: [CGEvent] = []
    for (flag,code) in codes where flags.contains(flag) {
        guard let start = CGEvent(keyboardEventSource:nil, virtualKey:code, keyDown:true),
              let end = CGEvent(keyboardEventSource:nil, virtualKey:code, keyDown:false) else {
            throw Failure("unavailable","Cannot construct modifiers.")
        }
        end.type = .flagsChanged
        end.flags = held
        held.insert(flag)
        start.type = .flagsChanged
        start.flags = held
        press.append(start)
        release.append(end)
    }
    for event in press { event.postToPid(pid) }
    down.postToPid(pid)
    up.postToPid(pid)
    for event in release.reversed() { event.postToPid(pid) }
}

struct WindowKeyboard {
    let target: Target
    let indicator: Indicator

    func send(_ method: String, _ params: Object, clickedCanvas: Bool, continuous: Bool) throws -> Object {
        let typing = method == "typeText"
        let modifiers = try keyModifiers(params["modifiers"] as? [String] ?? [])
        let key: CGKeyCode
        let units: [String]
        if typing {
            let value = try string(params,"text")
            guard !value.isEmpty, value.utf16.count <= 1024,
                  value.rangeOfCharacter(from:.controlCharacters) == nil,
                  value.allSatisfy({ String($0).utf16.count <= 20 }) else {
                throw Failure("invalid_params","Use 1–1024 UTF-16 units of plain text. Send Enter or Tab separately.")
            }
            key = 0
            units = value.map { String($0) }
        } else {
            guard let code = keyCodes[try string(params,"key").lowercased()] else {
                throw Failure("invalid_params","Unsupported key. Use a letter, digit, editing or navigation key and separate modifiers.")
            }
            key = code
            units = [""]
        }
        let initial = try focus(target)
        let role = text(initial,kAXRoleAttribute)
        let canvas = ["AXGroup","AXWindow","AXScrollArea","AXSplitGroup"].contains(role)
        if canvas && !clickedCanvas {
            throw Failure("no_focus","Click the intended custom control in this window first.")
        }
        if typing && !canvas && !["AXTextField","AXTextArea","AXComboBox"].contains(role) {
            throw Failure("no_focus","Click a text field before typing.")
        }
        guard let rect = boundsOf(target.window) else { throw Failure("stale_window","Recheck window bounds.") }
        let ask = params["sessionControl"] as? Bool != true
        try indicator.show(target, rect, point:nil, title:typing ? "正在输入文字" : "正在发送按键",
                           ask:ask, continuous:continuous)
        let pid = target.app.processIdentifier
        for (index, unit) in units.enumerated() {
            if index > 0 && index % 8 == 0 {
                // Keep the on-screen Stop button responsive during long text.
                while let event = NSApp.nextEvent(matching:.any, until:.distantPast, inMode:.default, dequeue:true) {
                    NSApp.sendEvent(event)
                }
                RunLoop.main.run(until:Date(timeIntervalSinceNow:0.008))
            }
            try indicator.check()
            guard boundsOf(target.window) == rect, same(try focus(target),initial) else {
                throw Failure("foreground_changed","Focus changed. Check for partial input before continuing.")
            }
            let code = typing ? (keyCodes[unit.lowercased()] ?? 0) : key
            guard let down = CGEvent(keyboardEventSource:nil, virtualKey:code, keyDown:true),
                  let up = CGEvent(keyboardEventSource:nil, virtualKey:code, keyDown:false) else {
                throw Failure("uncertain","Cannot construct key. Check for partial input.")
            }
            for event in [down,up] {
                event.flags = modifiers
                if typing {
                    let utf16 = Array(unit.utf16)
                    event.keyboardSetUnicodeString(stringLength:utf16.count, unicodeString:utf16)
                }
            }
            try postChord(down, up, modifiers, to:pid)
        }
        return ["dispatched":true, "via":"process", "verify":true]
    }
}
