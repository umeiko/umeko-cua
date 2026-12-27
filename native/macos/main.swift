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
    let windowID: String
    let token: String
    let entries: [String: AXUIElement]
}

private struct Frame {
    let token = UUID().uuidString
    let created = ProcessInfo.processInfo.systemUptime
    let key: String
    let number: CGWindowID
    let rect: CGRect
    let title: String
    let image: CGImage

    func point(_ x: Int, _ y: Int) throws -> CGPoint {
        guard x >= 0, y >= 0, x < image.width, y < image.height else {
            throw Failure("invalid_params","Outside screenshot")
        }
        return CGPoint(x:rect.minX + (CGFloat(x)+0.5)*rect.width/CGFloat(image.width),
                       y:rect.minY + (CGFloat(y)+0.5)*rect.height/CGFloat(image.height))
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

private func hit(_ target:Target,_ point:CGPoint, system:Bool = false) throws -> AXUIElement {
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
        guard !role.isEmpty, !["AXTextField","AXTextArea","AXComboBox"].contains(role),
              text(node,kAXSubroleAttribute) != "AXSecureTextField",
              attribute(node,"AXProtectedContent") as? Bool != true else { throw blocked }
        if same(node,target.window) { return item }
        guard let parent = attribute(node,kAXParentAttribute), CFGetTypeID(parent) == AXUIElementGetTypeID() else { throw blocked }
        node = parent as! AXUIElement
    }
    throw blocked
}

private func canPress(_ item:AXUIElement) -> Bool {
    var actions: CFArray?
    return AXUIElementCopyActionNames(item,&actions) == .success &&
        (actions as? [String])?.contains(kAXPressAction as String) == true
}

final class Desktop {
    private let indicator = Indicator()
    private var frame: Frame?

    private var windows: [String: Target] = [:]
    private var snapshot: Observation?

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
        snapshot = nil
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
            guard text(element, kAXSubroleAttribute) != "AXSecureTextField" else { continue }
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
        snapshot = Observation(windowID: windowID, token: token, entries: entries)
        return ["snapshotId":token, "elements":rows, "truncated":truncated || !stack.isEmpty]
    }

    @available(macOS 14.0, *)
    private func capture(_ target: Target, _ key:String) throws -> Frame {
        let unavailable = Failure("unavailable", "Cannot verify this single window. Observe again.")
        let denied = Failure("permission_required", "Grant Screen Recording to the host/helper, then restart it.")
        // A command-line helper has no AppKit run loop to initialize CoreGraphics.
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
            guard let value = result else { throw unavailable }
            return value
        }

        // No public AX-to-CG window identifier. Accept only one AX window
        // and one visible shareable normal window for this process, with exact metadata.
        func resolve() throws -> (SCWindow, SCContentFilter) {
            guard CGPreflightScreenCaptureAccess() else { throw denied }
            let content: SCShareableContent = try wait {
                SCShareableContent.getExcludingDesktopWindows(true, onScreenWindowsOnly: true, completionHandler: $0)
            }
            let candidates = content.windows.filter {
                $0.owningApplication?.processID == target.app.processIdentifier && $0.windowLayer == 0
            }
            guard candidates.count == 1, let w = candidates.first, w.isOnScreen,
                  let title = w.title, !title.isEmpty,
                  let app = applications()[target.appID], !target.app.isTerminated else { throw unavailable }
            let windows = try currentWindows(app)
            let ax = target.window
            var origin = CGPoint.zero
            var size = CGSize.zero
            guard windows.count == 1, same(windows[0], ax),
                  attribute(ax, kAXMinimizedAttribute) as? Bool == false,
                  attribute(ax, kAXTitleAttribute) as? String == title,
                  let pos = attribute(ax, kAXPositionAttribute), CFGetTypeID(pos) == AXValueGetTypeID(),
                  let dim = attribute(ax, kAXSizeAttribute), CFGetTypeID(dim) == AXValueGetTypeID(),
                  AXValueGetValue(pos as! AXValue, .cgPoint, &origin),
                  AXValueGetValue(dim as! AXValue, .cgSize, &size),
                  CGRect(origin: origin, size: size) == w.frame else { throw unavailable }
            let filter = SCContentFilter(desktopIndependentWindow: w)
            guard filter.contentRect.size == size else { throw unavailable }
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
        return Frame(key:key, number:window.windowID, rect:window.frame, title:window.title ?? "", image:image)
    }

    @available(macOS 14.0, *)
    private func click(_ target: Target, _ key:String, _ params:Object) throws -> Object {
        let stale = Failure("stale_frame","Take a new screenshot. Do not replay input.")
        let saved = frame
        frame = nil
        snapshot = nil
        guard let old = saved, old.key == key, old.token == (params["frameId"] as? String),
              let x = params["x"] as? Int, let y = params["y"] as? Int,
              ProcessInfo.processInfo.systemUptime-old.created < 60 else { throw stale }
        let p = try old.point(x,y)
        let item = try hit(target,p)
        let press = canPress(item)
        let front = { target.app.isActive && attribute(target.window,kAXMainAttribute) as? Bool == true }
        let sessionControl = params["sessionControl"] as? Bool == true
        if !press {
            // Only raise the already resolved target. Recheck the foreground hit
            // and captured pixels after activation before dispatching any input.
            if sessionControl && !front() {
                _ = target.app.activate(options: [])
                AXUIElementPerformAction(target.window, kAXRaiseAction as CFString)
                let deadline = Date(timeIntervalSinceNow: 0.7)
                while !front() && Date() < deadline {
                    RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.02))
                }
            }
            guard front(), same(try hit(target,p,system:true),item) else {
                throw Failure("foreground_required","Cannot verify the selected window in front. Ask the user to bring it forward, then observe it again.")
            }
        }
        let ask = !press && !sessionControl
        try indicator.show(old.rect, point:p, title:ask ? "向当前窗口发送一次点击" : "正在点击控件", ask:ask)
        let now = try capture(target,key)
        guard old.number == now.number, old.title == now.title, old.rect == now.rect,
              old.image.width == now.image.width, old.image.height == now.image.height,
              let before = old.patch(x,y), before == now.patch(x,y),
              ProcessInfo.processInfo.systemUptime-old.created < 60,
              same(try hit(target,p),item), canPress(item) == press else { throw stale }
        if press {
            guard AXUIElementPerformAction(item,kAXPressAction as CFString) == .success else {
                throw Failure("uncertain","Check the control before retrying.")
            }
            return ["dispatched":true,"via":"AXPress"]
        }
        // Never post to the global event stream.
        let pid = target.app.processIdentifier
        // CGEvent(mouseEventSource:...) sent to a PID arrives with windowNumber 0.
        // AppKit cannot resolve another process's window to convert its coordinates:
        // supply the top-left offset in the window, flipped about the main screen.
        // Changing CGEvent.location afterwards would discard this local position.
        let local = NSPoint(x: p.x - now.rect.minX,
                            y: CGDisplayBounds(CGMainDisplayID()).height - (p.y - now.rect.minY))
        func mouse(_ type: NSEvent.EventType) -> CGEvent? {
            NSEvent.mouseEvent(with:type, location:local, modifierFlags:[],
                timestamp:ProcessInfo.processInfo.systemUptime, windowNumber:Int(now.number),
                context:nil, eventNumber:0, clickCount:1, pressure:type == .leftMouseDown ? 1 : 0)?.cgEvent
        }
        guard front(), same(try hit(target,p,system:true),item),
              !CGEventSource.buttonState(.combinedSessionState,button:.left),
              let down = mouse(.leftMouseDown), let up = mouse(.leftMouseUp)
        else { throw stale }
        for event in [down,up] {
            event.postToPid(pid)
        }
        return ["dispatched":true,"via":"process","verify":true]
    }

    func request(_ method: String, _ params: Object) throws -> Any {
        guard !indicator.stopped else { throw Failure("denied","Stopped. Reset this session.") }
        if method == "listApps" {
            return applications().map { (id, app) in ["id":id, "name":app.localizedName ?? id] }
        }
        guard ["getWindows", "tree", "invoke", "setValue", "screenshot", "readScreen", "click"].contains(method) else {
            throw Failure("unsupported", "No scrolling or keyboard input backend on macOS.")
        }
        let appID = try string(params, "appId")
        guard let app = applications()[appID] else { throw Failure("stale_app", "Select a running application.") }
        let current = try currentWindows(app)
        if method == "getWindows" {
            windows = windows.filter { $0.value.appID != appID && !$0.value.app.isTerminated }
            return current.map { w -> [String:String] in
                let id = UUID().uuidString
                windows[id] = Target(appID:appID, app:app, window:w)
                return ["id":id, "title":text(w, kAXTitleAttribute)]
            }
        }
        let windowID = try string(params, "windowId")
        guard let target = windows[windowID], target.appID == appID,
              !target.app.isTerminated, current.contains(where: { same($0, target.window) }) else {
            throw Failure("stale_window", "Select this application's window again.")
        }
        if method == "tree" { return observe(target, windowID) }
        if method == "screenshot" || method == "readScreen" || method == "click" {
            guard #available(macOS 14.0, *) else { throw Failure("unsupported", "Requires macOS 14.") }
            if method == "click" { return try click(target,windowID,params) }
            frame = nil
            let shot = try capture(target,windowID)
            if method == "readScreen" {
                try indicator.show(shot.rect, point:nil, title:"正在读取窗口文字", duration:0.38)
                let labels: [Object]
                do { labels = try screenLabels(shot.image) }
                catch { throw Failure("unavailable","Window text recognition failed. Use win.tree() or win.screenshot().") }
                frame = shot
                return ["frameId":shot.token, "width":shot.image.width, "height":shot.image.height,
                        "labels":labels, "active":target.app.isActive]
            }
            guard let png = NSBitmapImageRep(cgImage:shot.image).representation(using:.png,properties:[:]),
                  png.count <= 7500000 else { throw Failure("unavailable","Window PNG too large.") }
            try indicator.show(shot.rect,point:nil,title:"正在查看窗口",duration:0.38)
            frame = shot
            return ["frameId":shot.token,"width":shot.image.width,"height":shot.image.height,
                    "mimeType":"image/png","data":png.base64EncodedString()]
        }
        let token = try string(params, "snapshotId")
        let id = try string(params, "elementId")
        guard let saved = snapshot, saved.windowID == windowID, saved.token == token,
              let element = saved.entries[id] else {
            throw Failure("stale_snapshot", "Read a new tree first.")
        }
        snapshot = nil
        var pid: pid_t = 0
        guard AXUIElementGetPid(element, &pid) == .success, pid == app.processIdentifier,
              text(element, kAXSubroleAttribute) != "AXSecureTextField",
              let owner = attribute(element, kAXWindowAttribute), CFEqual(owner, target.window) else {
            throw Failure("stale_element", "The element is no longer available in this window.")
        }
        frame = nil
        if let rect = boundsOf(target.window) {
            let point = boundsOf(element).map { CGPoint(x:$0.midX,y:$0.midY) }
            try indicator.show(rect,point:point,title:method == "invoke" ? "正在操作控件" : "正在填写内容")
            guard !app.isTerminated, boundsOf(target.window) == rect,
                  let owner = attribute(element,kAXWindowAttribute), CFEqual(owner,target.window),
                  text(element,kAXSubroleAttribute) != "AXSecureTextField" else {
                throw Failure("stale_element","Recheck the window.")
            }
        }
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

let desktop = Desktop()
while let line = readLine() {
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
