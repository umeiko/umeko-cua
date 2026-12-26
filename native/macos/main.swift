// Local accessibility backend. Only the trusted host talks to this executable.
import AppKit
import ApplicationServices
import Foundation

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
        for app in NSWorkspace.shared.runningApplications where app.activationPolicy == .regular && !app.isTerminated {
            guard let path = app.executableURL?.path, let launch = app.launchDate else { continue }
            let id = "\(path)@\(app.processIdentifier):\(launch.timeIntervalSince1970)"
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
        guard let windows = attribute(root, kAXWindowsAttribute) as? [AXUIElement] else {
            throw Failure("unavailable", "The application did not return accessible windows.")
        }
        return Array(windows.prefix(256))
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

    func request(_ method: String, _ params: Object) throws -> Any {
        if method == "listApps" {
            return applications().map { (id, app) in ["id":id, "name":app.localizedName ?? id] }
        }
        guard ["getWindows", "tree", "invoke", "setValue"].contains(method) else {
            throw Failure("unsupported", "This macOS backend currently implements Accessibility actions only.")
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
