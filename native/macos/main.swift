// Local accessibility backend. Only the trusted host talks to this executable.
import AppKit
import ApplicationServices
import Foundation
import ScreenCaptureKit

typealias Object = [String: Any]

struct Failure: Error {
    let code: String
    let message: String
    init(_ code: String, _ message: String) {
        self.code = code
        self.message = message
    }
}

func string(_ params: Object, _ key: String) throws -> String {
    guard let value = params[key] as? String else {
        throw Failure("invalid_params", "Missing " + key)
    }
    return value
}

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
    return value
}

func text(_ element: AXUIElement, _ name: String) -> String {
    String(((attribute(element, name) as? String) ?? "").prefix(512))
}

func same(_ a: AXUIElement, _ b: AXUIElement) -> Bool { CFEqual(a, b) }

struct Target {
    let appID: String
    let app: NSRunningApplication
    let window: AXUIElement
}

struct Observation {
    let created = ProcessInfo.processInfo.systemUptime
    let windowID: String
    let token: String
    let entries: [String: AXUIElement]
}

struct Frame {
    let token = UUID().uuidString
    let created = ProcessInfo.processInfo.systemUptime
    let key: String
    let number: CGWindowID
    let rect: CGRect
    let title: String
    let image: CGImage

    // Pi resizes larger tool images before sending them to the model. Pick the
    // wire size here, before issuing coordinates. Keep native pixels for OCR
    // and for the pre-dispatch patch check, including on Retina displays.
    let width: Int
    let height: Int

    func pixel(_ x: Int, _ y: Int) -> (Int, Int) {
        ((2*x+1)*image.width/(2*width), (2*y+1)*image.height/(2*height))
    }

    func preview() throws -> CGImage {
        if width == image.width && height == image.height { return image }
        let failed = Failure("unavailable", "Could not prepare the window image.")
        guard let ctx = CGContext(data:nil, width:width, height:height, bitsPerComponent:8,
            bytesPerRow:0, space:CGColorSpaceCreateDeviceRGB(),
            bitmapInfo:CGImageAlphaInfo.premultipliedLast.rawValue) else { throw failed }
        ctx.interpolationQuality = .high
        ctx.draw(image, in:CGRect(x:0,y:0,width:width,height:height))
        guard let result = ctx.makeImage() else { throw failed }
        return result
    }

    func point(_ x: Int, _ y: Int) throws -> CGPoint {
        guard x >= 0, y >= 0, x < width, y < height else {
            throw Failure("invalid_params","Outside screenshot")
        }
        return CGPoint(x:rect.minX + (CGFloat(x)+0.5)*rect.width/CGFloat(width),
                       y:rect.minY + (CGFloat(y)+0.5)*rect.height/CGFloat(height))
    }

    func patch(_ x:Int,_ y:Int) -> Data? {
        let region = CGRect(x:x-14,y:y-14,width:29,height:29)
            .intersection(CGRect(x:0,y:0,width:image.width,height:image.height))
        guard let part = image.cropping(to:region) else { return nil }
        return NSBitmapImageRep(cgImage:part).representation(using:.png,properties:[:])
    }
}

func boundsOf(_ ax:AXUIElement) -> CGRect? {
    var p = CGPoint.zero
    var s = CGSize.zero
    guard let pos = attribute(ax,kAXPositionAttribute), CFGetTypeID(pos) == AXValueGetTypeID(),
          let dim = attribute(ax,kAXSizeAttribute), CFGetTypeID(dim) == AXValueGetTypeID(),
          AXValueGetValue(pos as! AXValue,.cgPoint,&p), AXValueGetValue(dim as! AXValue,.cgSize,&s),
          s.width > 0, s.height > 0 else { return nil }
    return CGRect(origin:p,size:s)
}

func hit(_ target:Target,_ point:CGPoint, system:Bool = false) throws -> AXUIElement {
    let pid = target.app.processIdentifier
    let root = system ? AXUIElementCreateSystemWide() : AXUIElementCreateApplication(pid)
    var found: AXUIElement?
    var owner: pid_t = 0
    let blocked = Failure("unavailable","Cannot verify a safe target in the selected window.")
    guard AXUIElementCopyElementAtPosition(root,Float(point.x),Float(point.y),&found) == .success,
          let item = found, AXUIElementGetPid(item,&owner) == .success, owner == pid,
          let window = attribute(item,kAXWindowAttribute), CFEqual(window,target.window),
          attribute(item,kAXEnabledAttribute) as? Bool != false else { throw blocked }
    var node = item
    for _ in 0..<32 {
        let role = text(node,kAXRoleAttribute)
        guard !role.isEmpty,
              text(node,kAXSubroleAttribute) != "AXSecureTextField",
              attribute(node,"AXProtectedContent") as? Bool != true else { throw blocked }
        if same(node,target.window) { return item }
        guard let parent = attribute(node,kAXParentAttribute), CFGetTypeID(parent) == AXUIElementGetTypeID() else { throw blocked }
        node = parent as! AXUIElement
    }
    throw blocked
}

func canPress(_ item:AXUIElement) -> Bool {
    var actions: CFArray?
    return AXUIElementCopyActionNames(item,&actions) == .success &&
        (actions as? [String])?.contains(kAXPressAction as String) == true
}

func inFront(_ target: Target) -> Bool {
    !target.app.isTerminated && target.app.isActive &&
        attribute(target.window,kAXMainAttribute) as? Bool == true
}

final class Desktop {
    private let indicator = Indicator()
    private let screen = ScreenControl()
    // A second application can be inspected without invalidating the first.
    // Bound the number of retained native images (each <= 12 MP).
    private var frames: [String: Frame] = [:]
    private var snapshots: [String: Observation] = [:]
    private func remember(_ shot: Frame) {
        frames = frames.filter { shot.created - $0.value.created < 60 }
        if frames.count >= 2, let oldest = frames.values.min(by: { $0.created < $1.created }) {
            frames[oldest.key] = nil
        }
        frames[shot.key] = shot
    }
    // A self-drawn surface may expose no editable AX child. Require a recent
    // verified click on this exact window before sending keys to such a surface.
    private var canvasClick: (windowID: String, at: TimeInterval)?

    private var windows: [String: Target] = [:]

    private func applications() -> [String: NSRunningApplication] {
        var list: [String: NSRunningApplication] = [:]
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.01))
        for app in NSWorkspace.shared.runningApplications where app.activationPolicy == .regular && !app.isTerminated {
            guard let path = app.executableURL?.path else { continue }
            // Directly spawned AppKit processes can have no Launch Services launchDate.
            var info = proc_bsdinfo()
            let bytes = Int32(MemoryLayout<proc_bsdinfo>.size)
            let launch: String
            if proc_pidinfo(app.processIdentifier, PROC_PIDTBSDINFO, 0, &info, bytes) == bytes {
                launch = "\(info.pbi_start_tvsec).\(info.pbi_start_tvusec)"
            } else if let date = app.launchDate {
                launch = "ls-\(date.timeIntervalSince1970)"
            } else { continue }
            let id = "\(path)@\(app.processIdentifier):\(launch)"
            list[id] = app
        }
        return list
    }

    private func currentWindows(_ app: NSRunningApplication) throws -> [AXUIElement] {
        guard AXIsProcessTrusted() else {
            throw Failure("permission_required", "Grant Accessibility to the host/helper in System Settings, then restart it.")
        }
        let root = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 1.0)
        guard text(root, kAXRoleAttribute) == kAXApplicationRole else { throw Failure("unavailable", "Application is unavailable.") }
        // Requesting index zero on an empty AXWindows list can return illegalArgument.
        var count = 0
        if AXUIElementGetAttributeValueCount(root, kAXWindowsAttribute as CFString, &count) == .success,
           count == 0 { return [] }
        var raw: CFArray?
        guard AXUIElementCopyAttributeValues(root, kAXWindowsAttribute as CFString, 0, 256, &raw) == .success,
              let windows = raw as? [AXUIElement] else {
            throw Failure("unavailable", "The application did not return accessible windows.")
        }
        return windows.filter { text($0, kAXRoleAttribute) == kAXWindowRole }
    }

    private func observe(_ target: Target, _ windowID: String) -> Object {
        snapshots[windowID] = nil
        var rows: [Object] = []
        var entries: [String: AXUIElement] = [:]
        var stack: [(AXUIElement, String?, Int)] = [(target.window, nil, 0)]
        var truncated = false
        var visited = Set<CFHashCode>()
        while rows.count < 1000, let (element, parent, depth) = stack.popLast() {
            guard visited.insert(CFHash(element)).inserted else { continue }
            var pid: pid_t = 0
            guard AXUIElementGetPid(element, &pid) == .success, pid == target.app.processIdentifier else { continue }
            if depth > 0 {
                guard let owner = attribute(element, kAXWindowAttribute), CFEqual(owner, target.window) else { continue }
            }
            guard text(element, kAXSubroleAttribute) != "AXSecureTextField",
                  attribute(element,"AXProtectedContent") as? Bool != true else { continue }
            let id = String(rows.count)
            let title = text(element, kAXTitleAttribute)
            var row: Object = ["id":id, "role":text(element, kAXRoleAttribute),
                               "name":title.isEmpty ? text(element, kAXDescriptionAttribute) : title]
            if let parent = parent { row["parentId"] = parent }
            rows.append(row)
            entries[id] = element
            if let children = attribute(element, kAXChildrenAttribute) as? [AXUIElement] {
                if depth >= 24 {
                    if !children.isEmpty { truncated = true }
                    continue
                }
                if children.count > 256 { truncated = true }
                for child in children.prefix(256).reversed() {
                    stack.append((child, id, depth + 1))
                }
            }
        }
        let token = UUID().uuidString
        if snapshots.count >= 4, let oldest = snapshots.min(by: { $0.value.created < $1.value.created }) {
            snapshots[oldest.key] = nil
        }
        snapshots[windowID] = Observation(windowID: windowID, token: token, entries: entries)
        return ["snapshotId":token, "elements":rows, "truncated":truncated || !stack.isEmpty]
    }

    @available(macOS 14.0, *)
    private func capture(_ target: Target, _ key:String, preview: Bool = false) throws -> Frame {
        let unavailable = Failure("unavailable", "Cannot verify this single window. Observe again.")
        let denied = Failure("permission_required", "Grant Screen Recording to the host/helper, then restart it.")
        // SCContentFilter requires a live display connection, even for a single window.
        guard !NSScreen.screens.isEmpty else { throw unavailable }
        let deadline = Date(timeIntervalSinceNow: 8)
        func wait<T>(_ start: (@escaping (T?, Error?) -> Void) -> Void) throws -> T {
            var done = false
            var result: T?
            start { value, error in
                DispatchQueue.main.async {
                    if error == nil { result = value }
                    done = true
                }
            }
            while !done && Date() < deadline {
                RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.01))
            }
            guard CGPreflightScreenCaptureAccess() else { throw denied }
            guard done else {
                throw Failure("capture_busy", "The window did not return a frame. Let other active desktop operations finish, then observe again.")
            }
            guard let value = result else { throw unavailable }
            return value
        }

        // Match both directions. Preview appends the page count to AXTitle
        // but exposes its actual title via AXTitleUIElement (same as SCWindow).
        func matchesTitle(_ window: AXUIElement, _ title: String) -> Bool {
            if text(window,kAXTitleAttribute) == title { return true }
            guard let raw = attribute(window,kAXTitleUIElementAttribute),
                  CFGetTypeID(raw) == AXUIElementGetTypeID(),
                  text(raw as! AXUIElement,kAXValueAttribute) == title,
                  let document = attribute(window,kAXDocumentAttribute) as? String,
                  let url = URL(string:document), url.isFileURL else { return false }
            return url.lastPathComponent == title
        }
        func resolve() throws -> (SCWindow, SCContentFilter) {
            guard CGPreflightScreenCaptureAccess() else { throw denied }
            let content: SCShareableContent = try wait {
                SCShareableContent.getExcludingDesktopWindows(true, onScreenWindowsOnly: true, completionHandler: $0)
            }
            guard let app = applications()[target.appID], !target.app.isTerminated,
                  let rect = boundsOf(target.window),
                  attribute(target.window, kAXMinimizedAttribute) as? Bool == false else { throw unavailable }
            let windows = try currentWindows(app)
            let candidates = content.windows.filter {
                $0.owningApplication?.processID == target.app.processIdentifier &&
                $0.windowLayer == 0 && $0.isOnScreen && $0.frame == rect &&
                $0.title.map { !$0.isEmpty && matchesTitle(target.window, $0) } == true
            }
            guard candidates.count == 1, let w = candidates.first, let title = w.title else { throw unavailable }
            let owners = windows.filter { boundsOf($0) == rect && matchesTitle($0,title) }
            guard owners.count == 1, same(owners[0],target.window) else { throw unavailable }
            let filter = SCContentFilter(desktopIndependentWindow: w)
            guard filter.contentRect.size == rect.size else { throw unavailable }
            return (w, filter)
        }
        let (window, filter) = try resolve()
        let scale = CGFloat(filter.pointPixelScale)
        let width = (window.frame.width * scale).rounded()
        let height = (window.frame.height * scale).rounded()
        guard width >= 1, height >= 1, width * height <= 12000000 else { throw unavailable }
        let config = SCStreamConfiguration()
        config.width = Int(width)
        config.height = Int(height)
        config.showsCursor = false
        config.ignoreShadowsSingleWindow = true
        let image: CGImage = try wait {
            SCScreenshotManager.captureImage(contentFilter: filter, configuration: config, completionHandler: $0)
        }
        let (after, updated) = try resolve()
        guard window.windowID == after.windowID, window.frame == after.frame,
              window.title == after.title, filter.pointPixelScale == updated.pointPixelScale,
              image.width == config.width, image.height == config.height else { throw unavailable }
        let ratio = preview ? min(1, 1024 / max(width, height)) : 1
        return Frame(key:key, number:window.windowID, rect:window.frame, title:window.title ?? "", image:image,
                     width:max(1,Int((width*ratio).rounded())), height:max(1,Int((height*ratio).rounded())))
    }

    private func bringForward(_ target: Target) throws {
        if inFront(target) { return }
        let failed = Failure("foreground_required","Cannot verify the selected window in front. No input sent.")
        guard !target.app.isTerminated, attribute(target.window,kAXMinimizedAttribute) as? Bool != true else { throw failed }
        try indicator.check()
        // A background helper's activate() can be rejected even if AXRaise
        // succeeds. Ask AX to activate the exact process, then verify the window.
        let root = AXUIElementCreateApplication(target.app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 1)
        if AXUIElementSetAttributeValue(root,kAXFrontmostAttribute as CFString,kCFBooleanTrue) != .success {
            _ = target.app.activate(options: [])
        }
        AXUIElementPerformAction(target.window, kAXRaiseAction as CFString)
        let deadline = ProcessInfo.processInfo.systemUptime + 0.8
        while !inFront(target) {
            try indicator.check()
            guard ProcessInfo.processInfo.systemUptime < deadline else { throw failed }
            RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.02))
        }
    }

    @available(macOS 14.0, *)
    private func pointer(_ target: Target, _ key:String, _ params:Object, scroll: Bool, continuous: Bool) throws -> Object {
        let stale = Failure("stale_frame","Window, content or target changed before dispatch. Observe again and verify the intended control.")
        let saved = frames.removeValue(forKey:key)
        snapshots[key] = nil
        guard let old = saved, old.key == key, old.token == (params["frameId"] as? String),
              let x = params["x"] as? Int, let y = params["y"] as? Int,
              ProcessInfo.processInfo.systemUptime-old.created < 60 else { throw stale }
        let p = try old.point(x,y)
        let sessionControl = params["sessionControl"] as? Bool == true
        // A background canvas may expose only the window itself. After raising
        // the authorized window, resolve the actual child once it is focused.
        // The fresh pixel patch and system hit tests below still gate dispatch.
        if sessionControl && !inFront(target) {
            try bringForward(target)
        }
        var item = try hit(target,p)
        // Chromium can resolve a button to its nested text on the next AX
        // pass. Let that lookup settle before choosing the dispatch method.
        // Never replay a click or accept a different control.
        if !scroll && text(item,kAXRoleAttribute) == kAXButtonRole && !canPress(item) {
            RunLoop.main.run(until: Date(timeIntervalSinceNow:0.065))
            try indicator.check()
            let leaf = try hit(target,p)
            if !same(item,leaf) {
                guard text(leaf,kAXRoleAttribute) == kAXStaticTextRole,
                      let parent = attribute(leaf,kAXParentAttribute), CFEqual(parent,item),
                      boundsOf(item)?.contains(p) == true else { throw stale }
                item = leaf
            }
        }
        let pressable = !scroll && canPress(item)
        // Coordinate clicks on the focused window must hit the selected pixel,
        // even inside a larger accessible control. Keep legacy AX-only grants.
        let press = pressable && !sessionControl
        let delta = params["delta"] as? Int ?? 0
        if scroll && (delta == 0 || !(-12000...12000).contains(delta)) {
            throw Failure("invalid_params","Use a nonzero scroll delta between -12000 and 12000.")
        }
        if !press {
            guard inFront(target), same(try hit(target,p,system:true),item) else {
                throw Failure("foreground_required","Cannot verify the selected window in front. Ask the user to bring it forward, then observe it again.")
            }
        }
        let ask = !press && !sessionControl
        let title = scroll ? (ask ? "向当前窗口发送一次滚动" : "正在滚动窗口")
                           : (ask ? "向当前窗口发送一次点击" : "正在点击控件")
        try indicator.show(target, old.rect, point:p, title:title,
                           ask:ask, continuous:continuous)
        let now = try capture(target,key)
        let (px,py) = old.pixel(x,y)
        guard old.number == now.number, old.title == now.title, old.rect == now.rect,
              old.image.width == now.image.width, old.image.height == now.image.height,
              let before = old.patch(px,py), before == now.patch(px,py),
              ProcessInfo.processInfo.systemUptime-old.created < 60,
              same(try hit(target,p),item), scroll || canPress(item) == pressable else { throw stale }
        try indicator.check()
        return try dispatchPointer(target,p,now.rect,now.number,item,press,scroll,delta,key:key)
    }

    // Both window and display routes reach this only after pixel and AX validation.
    private func dispatchPointer(_ target:Target, _ p:CGPoint, _ rect:CGRect, _ number:CGWindowID,
                                 _ item:AXUIElement, _ press:Bool, _ scroll:Bool, _ delta:Int,
                                 key:String? = nil) throws -> Object {
        if press {
            guard AXUIElementPerformAction(item,kAXPressAction as CFString) == .success else {
                throw Failure("uncertain","Check the control before retrying.")
            }
            return ["dispatched":true,"via":"AXPress"]
        }
        let stale = Failure("unavailable","Cannot create a directed input event. No input sent.")
        // Never post to the global event stream.
        let pid = target.app.processIdentifier
        // CGEvent(mouseEventSource:...) sent to a PID arrives with windowNumber 0.
        // AppKit cannot resolve another process's window to convert its coordinates:
        // supply the top-left offset in the window, flipped about the main screen.
        // Changing CGEvent.location afterwards would discard this local position.
        let local = NSPoint(x: p.x - rect.minX,
                            y: CGDisplayBounds(CGMainDisplayID()).height - (p.y - rect.minY))
        func mouse(_ type: NSEvent.EventType) -> CGEvent? {
            NSEvent.mouseEvent(with:type, location:local, modifierFlags:[],
                timestamp:ProcessInfo.processInfo.systemUptime, windowNumber:Int(number),
                context:nil, eventNumber:0, clickCount:1, pressure:type == .leftMouseDown ? 1 : 0)?.cgEvent
        }
        guard inFront(target), same(try hit(target,p,system:true),item),
              !CGEventSource.buttonState(.combinedSessionState,button:.left) else {
            throw Failure("foreground_changed","No input sent. Check foreground focus and wait for user interaction to finish.")
        }
        if scroll {
            // A standalone CG scroll event loses the window number on postToPid.
            // Preserve AppKit's window-local routing and copy the pixel wheel fields.
            guard let wheel = mouse(.mouseMoved),
                  let sample = CGEvent(scrollWheelEvent2Source:nil, units:.pixel, wheelCount:1,
                                       wheel1:Int32(delta), wheel2:0, wheel3:0) else { throw stale }
            wheel.type = .scrollWheel
            for field: CGEventField in [.scrollWheelEventIsContinuous, .scrollWheelEventDeltaAxis1,
                                        .scrollWheelEventPointDeltaAxis1, .scrollWheelEventFixedPtDeltaAxis1] {
                wheel.setIntegerValueField(field, value:sample.getIntegerValueField(field))
            }
            wheel.postToPid(pid)
            return ["dispatched":true,"via":"process","verify":true]
        }
        guard let down = mouse(.leftMouseDown), let up = mouse(.leftMouseUp) else { throw stale }
        for event in [down,up] {
            event.postToPid(pid)
        }
        if let key { canvasClick = (key, ProcessInfo.processInfo.systemUptime) }
        return ["dispatched":true,"via":"process","verify":true]
    }

    func request(_ method: String, _ params: Object) throws -> Any {
        if method == "endActivity" {
            screen.invalidate()
            canvasClick = nil
            indicator.end(showFeedback:true)
            return ["ended":true,"stopped":indicator.stopped]
        }
        try indicator.begin()
        let continuous = params["continuousActivity"] as? Bool == true
        do {
            let result = try perform(method, params, continuous:continuous)
            try indicator.check()
            if ["click", "displayClick", "invoke", "setValue"].contains(method) { indicator.dispatched() }
            indicator.finish(continuous:continuous)
            return result
        } catch {
            canvasClick = nil
            indicator.end()
            throw error
        }
    }

    private func perform(_ method: String, _ params: Object, continuous: Bool) throws -> Any {
        if ["listDisplays","displayScreenshot","displayReadScreen","displayClick","displayScroll"].contains(method) {
            guard #available(macOS 14.0, *) else { throw Failure("unsupported","Requires macOS 14.") }
            if method == "displayClick" || method == "displayScroll" {
                canvasClick = nil
                frames.removeAll()
                snapshots.removeAll()
            }
            return try screen.perform(method,params,indicator:indicator,applications:applications,
                                      windows:currentWindows) { target,point,rect,number,item,press,scroll,delta in
                try self.dispatchPointer(target,point,rect,number,item,press,scroll,delta)
            }
        }
        if ["click","scroll","invoke","setValue","pressKey","typeText","focus"].contains(method) {
            screen.invalidate()
        }
        if method == "listApps" {
            return applications().map { (id, app) in ["id":id, "name":app.localizedName ?? id] }
        }
        guard ["getWindows", "focus", "tree", "invoke", "setValue", "screenshot", "readScreen", "click", "scroll", "typeText", "pressKey"].contains(method) else {
            throw Failure("unsupported", "Unsupported macOS operation.")
        }
        let appID = try string(params, "appId")
        guard let app = applications()[appID] else { throw Failure("stale_app", "Select a running application.") }
        let current = try currentWindows(app)
        if method == "getWindows" {
            indicator.select(appID)
            // Preserve handles only for the same process launch and AX object.
            // Titles, order and screen position are not window identity.
            let previous = windows.filter { $0.value.appID == appID && !$0.value.app.isTerminated }
            windows = windows.filter { $0.value.appID != appID && !$0.value.app.isTerminated }
            defer {
                frames = frames.filter { windows[$0.key] != nil }
                snapshots = snapshots.filter { windows[$0.key] != nil }
                if let last = canvasClick, windows[last.windowID] == nil { canvasClick = nil }
            }
            return current.map { w -> [String:String] in
                let id = previous.first(where: { same($0.value.window,w) })?.key ?? UUID().uuidString
                windows[id] = Target(appID:appID, app:app, window:w)
                return ["id":id, "title":text(w, kAXTitleAttribute)]
            }
        }
        let windowID = try string(params, "windowId")
        guard let target = windows[windowID], target.appID == appID,
              !target.app.isTerminated, current.contains(where: { same($0, target.window) }) else {
            throw Failure("stale_window", "Select this application's window again.")
        }
        if method == "focus" {
            frames[windowID] = nil
            snapshots[windowID] = nil
            canvasClick = nil
            guard let rect = boundsOf(target.window) else { throw Failure("unavailable","Missing window bounds.") }
            if params["sessionControl"] as? Bool != true {
                try indicator.show(target,rect,point:nil,title:"切换到所选窗口",ask:true,continuous:continuous)
            }
            try bringForward(target)
            try indicator.show(target,boundsOf(target.window) ?? rect,point:nil,
                               title:"正在切换窗口",continuous:continuous)
            return ["dispatched":true, "active":true]
        }
        if method == "typeText" || method == "pressKey" {
            frames[windowID] = nil
            snapshots[windowID] = nil
            // postToPid returns before Chromium publishes the new focused field.
            // Let the click settle before resolving focus, never resend input.
            let age = canvasClick.flatMap { click -> TimeInterval? in
                guard click.windowID == windowID else { return nil }
                return ProcessInfo.processInfo.systemUptime - click.at
            } ?? .infinity
            if age < 0.12 {
                RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.12 - age))
                try indicator.check()
            }
            return try WindowKeyboard(target:target, indicator:indicator)
                .send(method, params, clickedCanvas:age < 60, continuous:continuous)
        }
        if ["click", "scroll", "invoke", "setValue"].contains(method) { canvasClick = nil }
        if method == "tree" {
            if continuous, let rect = boundsOf(target.window) {
                try indicator.show(target, rect, point:nil, title:"正在查看控件", continuous:true)
            }
            return observe(target, windowID)
        }
        if ["screenshot", "readScreen", "click", "scroll"].contains(method) {
            guard #available(macOS 14.0, *) else { throw Failure("unsupported", "Requires macOS 14.") }
            if method == "click" || method == "scroll" {
                return try pointer(target,windowID,params,scroll:method == "scroll",continuous:continuous)
            }
            frames[windowID] = nil
            let shot = try capture(target,windowID,preview:continuous)
            try indicator.show(target, shot.rect, point:nil,
                               title:method == "readScreen" ? "正在读取窗口文字" : "正在查看窗口",
                               continuous:continuous)
            if method == "readScreen" {
                let labels: [Object]
                do { labels = try screenLabels(shot.image, width:shot.width, height:shot.height) }
                catch { throw Failure("unavailable","Window text recognition failed. Use win.tree() or win.screenshot().") }
                remember(shot)
                return ["frameId":shot.token, "width":shot.width, "height":shot.height,
                        "labels":labels, "active":inFront(target)]
            }
            guard let png = NSBitmapImageRep(cgImage:try shot.preview()).representation(using:.png,properties:[:]),
                  png.count <= 7500000 else { throw Failure("unavailable","Window PNG too large.") }
            remember(shot)
            return ["frameId":shot.token,"width":shot.width,"height":shot.height,
                    "active":inFront(target),"mimeType":"image/png","data":png.base64EncodedString()]
        }
        let token = try string(params, "snapshotId")
        let id = try string(params, "elementId")
        guard let saved = snapshots[windowID], saved.windowID == windowID, saved.token == token,
              let element = saved.entries[id] else {
            throw Failure("stale_snapshot", "Read a new tree first.")
        }
        snapshots[windowID] = nil
        var pid: pid_t = 0
        guard AXUIElementGetPid(element, &pid) == .success, pid == app.processIdentifier,
              text(element, kAXSubroleAttribute) != "AXSecureTextField",
              attribute(element,"AXProtectedContent") as? Bool != true,
              let owner = attribute(element, kAXWindowAttribute), CFEqual(owner, target.window) else {
            throw Failure("stale_element", "The element is no longer available in this window.")
        }
        frames[windowID] = nil
        if let rect = boundsOf(target.window) {
            let initialBounds = boundsOf(element)
            let point = initialBounds.map { CGPoint(x:$0.midX,y:$0.midY) }
            try indicator.show(target, rect, point:point,
                               title:method == "invoke" ? "正在操作控件" : "正在填写内容", continuous:continuous)
            guard !app.isTerminated, boundsOf(target.window) == rect, boundsOf(element) == initialBounds,
                  AXUIElementGetPid(element, &pid) == .success, pid == app.processIdentifier,
                  let owner = attribute(element,kAXWindowAttribute), CFEqual(owner,target.window),
                  text(element,kAXSubroleAttribute) != "AXSecureTextField",
                  attribute(element,"AXProtectedContent") as? Bool != true else {
                throw Failure("stale_element","Recheck the window.")
            }
        }
        try indicator.check()
        let status: AXError
        if method == "invoke" {
            status = AXUIElementPerformAction(element, kAXPressAction as CFString)
        } else {
            let value = try string(params, "value")
            status = AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, value as CFString)
        }
        guard status == .success else { throw Failure("action_failed", "AX status \(status.rawValue). Recheck the window.") }
        return ["dispatched":true]
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let desktop = Desktop()
func respond(_ line: String) {
    autoreleasepool {
        var reply: Object = ["id":NSNull()]
        do {
            guard let request = try JSONSerialization.jsonObject(with: Data(line.utf8)) as? Object,
                  let id = request["id"] as? Int, let method = request["method"] as? String,
                  let params = request["params"] as? Object else {
                throw Failure("invalid_params", "Expected id, method and params.")
            }
            reply["id"] = id
            reply["result"] = try desktop.request(method, params)
        } catch let failure as Failure {
            reply["error"] = ["code":failure.code, "message":failure.message]
        } catch {
            reply["error"] = ["code":"invalid_message", "message":"Invalid JSON request."]
        }
        if var data = try? JSONSerialization.data(withJSONObject:reply) {
            data.append(10)
            FileHandle.standardOutput.write(data)
        }
    }
}

// stdin can be silent for an entire model response. AppKit must still process
// Stop, redraws, window invalidation and idle expiry. The trusted host waits
// for each response before issuing another native operation.
DispatchQueue.global().async {
    while let line = readLine() {
        RunLoop.main.perform { respond(line) }
    }
    RunLoop.main.perform { app.terminate(nil) }
}
app.run()
