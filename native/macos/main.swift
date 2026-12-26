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

final class Desktop {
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
    private func capture(_ target: Target) throws -> Object {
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
              image.width == config.width, image.height == config.height,
              let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]),
              png.count <= 7500000 else { throw unavailable }
        return ["frameId": UUID().uuidString, "width": image.width, "height": image.height,
                "mimeType": "image/png", "data": png.base64EncodedString()]
    }

    func request(_ method: String, _ params: Object) throws -> Any {
        if method == "listApps" {
            return applications().map { (id, app) in ["id":id, "name":app.localizedName ?? id] }
        }
        guard ["getWindows", "tree", "invoke", "setValue", "screenshot"].contains(method) else {
            throw Failure("unsupported", "No coordinate or keyboard input backend on macOS.")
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
        if method == "screenshot" {
            guard #available(macOS 14.0, *) else { throw Failure("unsupported", "Requires macOS 14.") }
            return try capture(target)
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
