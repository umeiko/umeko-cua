import AppKit
import ApplicationServices
import ScreenCaptureKit

// Describe only the topmost surface under a display pixel. Preserve ordering:
// e.g. a menu above an app must block a click through to that app.
private struct Surface: Equatable {
    let number: CGWindowID
    let pid: pid_t
    let layer: Int
    let rect: CGRect
    let title: String

    // Some macOS versions leave transparent full-display containers above
    // every app. Match only these system containers. Actual controls still
    // have to pass both system-wide AX hit tests on the target window.
    private func isSystemContainer(on display: CGRect) -> Bool {
        guard rect == display, layer == 20 || layer == 21,
              let app = NSRunningApplication(processIdentifier:pid), !app.isTerminated else { return false }
        switch (layer, title, app.bundleIdentifier) {
        case (20, "Dock", "com.apple.dock"):
            return app.executableURL?.path == "/System/Library/CoreServices/Dock.app/Contents/MacOS/Dock"
        case (21, "Notification Center", "com.apple.notificationcenterui"):
            return app.executableURL?.path == "/System/Library/CoreServices/NotificationCenter.app/Contents/MacOS/NotificationCenter"
        default: return false
        }
    }

    static func visible(on display: CGRect) throws -> [Surface] {
        guard let rows = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [Object] else {
            throw Failure("unavailable", "Cannot verify display stacking order.")
        }
        var surfaces: [Surface] = []
        for row in rows {
            guard let owner = row[kCGWindowOwnerPID as String] as? NSNumber,
                  let number = row[kCGWindowNumber as String] as? NSNumber,
                  let layer = row[kCGWindowLayer as String] as? NSNumber,
                  let value = row[kCGWindowBounds as String] as? [String: Any],
                  let rect = CGRect(dictionaryRepresentation: value as CFDictionary) else {
                throw Failure("unavailable", "Cannot verify visible windows.")
            }
            if owner.int32Value == getpid() { continue }
            let surface = Surface(number:number.uint32Value,pid:owner.int32Value,layer:layer.intValue,
                                  rect:rect,title:row[kCGWindowName as String] as? String ?? "")
            if !surface.isSystemContainer(on:display) { surfaces.append(surface) }
        }
        return surfaces
    }
}

private struct ScreenShot {
    let frame: Frame
    let before: [Surface]
    let after: [Surface]
    let front: pid_t?

    func surface(at point: CGPoint) throws -> Surface {
        guard let first = before.first(where: { $0.rect.contains(point) }),
              first == after.first(where: { $0.rect.contains(point) }),
              first.layer == 0, !first.title.isEmpty else {
            throw Failure("unavailable","Choose an unobstructed app window. Use win.focus() then observe again. System controls are unavailable.")
        }
        return first
    }
}

private func screenID(_ screen: NSScreen) -> CGDirectDisplayID? {
    (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value
}

private func wireSize(_ rect: CGRect, scale: CGFloat) -> (Int,Int) {
    let ratio = min(scale,1024 / max(rect.width,rect.height))
    return (max(1,Int((rect.width*ratio).rounded())),max(1,Int((rect.height*ratio).rounded())))
}

final class ScreenControl {
    private var last: ScreenShot?
    private var identities: [pid_t:String] = [:]
    func invalidate() {
        last = nil
        identities.removeAll()
    }

    @available(macOS 14.0, *)
    private func capture(_ id: CGDirectDisplayID, indicator: Indicator) throws -> ScreenShot {
        let denied = Failure("permission_required","Screen Recording and Accessibility are required.")
        let stale = Failure("stale_display","Display changed. Select it and observe again.")
        guard CGPreflightScreenCaptureAccess(), AXIsProcessTrusted() else { throw denied }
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
                try indicator.check()
            }
            guard CGPreflightScreenCaptureAccess(), AXIsProcessTrusted() else { throw denied }
            guard done else { throw Failure("capture_busy","Display capture is busy. Observe again when other operations finish.") }
            guard let value = result else { throw Failure("unavailable","Cannot capture this display.") }
            return value
        }

        let content: SCShareableContent = try wait {
            SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly:true, completionHandler:$0)
        }
        guard let display = content.displays.first(where: { $0.displayID == id }),
              CGDisplayIsActive(id) != 0, display.frame == CGDisplayBounds(id),
              display.frame.width > 0, display.frame.height > 0 else { throw stale }
        // The stop control, rim and pointer belong to this helper. Never
        // composite them into the observation or the dispatch verification.
        let excluded = content.applications.filter { $0.processID == getpid() }
        let filter: SCContentFilter
        if !excluded.isEmpty {
            filter = SCContentFilter(display:display, excludingApplications:excluded, exceptingWindows:[])
        } else {
            let ids = Set(NSApp.windows.map { $0.windowNumber })
            let panels = content.windows.filter { $0.owningApplication?.processID == getpid() || ids.contains(Int($0.windowID)) }
            filter = SCContentFilter(display:display, excludingWindows:panels)
        }
        if #available(macOS 14.2, *) { filter.includeMenuBar = true }
        let config = SCStreamConfiguration()
        let rect = display.frame
        let scale = CGFloat(filter.pointPixelScale)
        let (width,height) = wireSize(rect,scale:scale)
        // Keep enough detail for OCR without retaining a full 6K/8K raster.
        let density = min(scale,3072 / max(rect.width,rect.height))
        config.width = max(1,Int((rect.width*density).rounded()))
        config.height = max(1,Int((rect.height*density).rounded()))
        config.showsCursor = false
        let before = try Surface.visible(on:rect)
        let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let image: CGImage = try wait {
            SCScreenshotManager.captureImage(contentFilter:filter, configuration:config, completionHandler:$0)
        }
        guard CGDisplayIsActive(id) != 0, CGDisplayBounds(id) == rect,
              image.width == config.width, image.height == config.height,
              NSWorkspace.shared.frontmostApplication?.processIdentifier == front else { throw stale }
        let frame = Frame(key:String(id),number:id,rect:rect,title:"",image:image,width:width,height:height)
        return try ScreenShot(frame:frame,before:before,after:Surface.visible(on:rect),front:front)
    }

    @available(macOS 14.0, *)
    func perform(_ method: String, _ params: Object, indicator: Indicator,
                 applications: () -> [String:NSRunningApplication],
                 windows: (NSRunningApplication) throws -> [AXUIElement],
                 send: (Target, CGPoint, CGRect, CGWindowID, AXUIElement, Bool, Bool, Int) throws -> Object) throws -> Any {
        guard params["screenControl"] as? Bool == true, params["continuousActivity"] as? Bool == true else {
            throw Failure("denied","Display access requires explicit local desktop consent.")
        }
        if method == "listDisplays" {
            return NSScreen.screens.compactMap { screen -> Object? in
                guard let id = screenID(screen), CGDisplayIsActive(id) != 0 else { return nil }
                let (w,h) = wireSize(CGDisplayBounds(id),scale:screen.backingScaleFactor)
                return ["id":String(id),"name":screen.localizedName,"primary":id == CGMainDisplayID(),"width":w,"height":h]
            }
        }
        let old = last
        let apps = identities
        invalidate()
        let key = try string(params,"displayId")
        guard let id = CGDirectDisplayID(key), NSScreen.screens.contains(where:{screenID($0)==id}) else {
            throw Failure("stale_display","Select a connected display.")
        }
        if method == "displayScreenshot" || method == "displayReadScreen" {
            try indicator.showDisplay(id,title:"正在读取整屏")
            let current = applications()
            let shot = try capture(id,indicator:indicator)
            let frame = shot.frame
            var result: Object = ["frameId":frame.token, "displayId":key, "width":frame.width, "height":frame.height]
            if method == "displayReadScreen" {
                result["labels"] = try screenLabels(frame.image,width:frame.width,height:frame.height)
            } else {
                guard let data = NSBitmapImageRep(cgImage:try frame.preview()).representation(using:.png,properties:[:]),
                      data.count <= 7500000 else { throw Failure("unavailable","Display image is too large.") }
                result["mimeType"] = "image/png"
                result["data"] = data.base64EncodedString()
            }
            last = shot
            for (name, app) in current where !app.isTerminated { identities[app.processIdentifier] = name }
            return result
        }

        let stale = Failure("stale_frame","The display or target changed. Observe again before acting.")
        guard method == "displayClick" || method == "displayScroll",
              let old, old.frame.key == key, old.frame.token == params["frameId"] as? String,
              let x = params["x"] as? Int, let y = params["y"] as? Int,
              ProcessInfo.processInfo.systemUptime-old.frame.created < 60 else { throw stale }
        let scroll = method == "displayScroll"
        let delta = params["delta"] as? Int ?? 0
        guard !scroll || (delta != 0 && (-12000...12000).contains(delta)) else {
            throw Failure("invalid_params","Invalid scroll delta.")
        }
        let point = try old.frame.point(x,y)
        let surface = try old.surface(at:point)
        guard let appID = apps[surface.pid], let app = applications()[appID],
              NSWorkspace.shared.frontmostApplication?.processIdentifier == old.front,
              try Surface.visible(on:old.frame.rect).first(where: { $0.rect.contains(point) }) == surface else { throw stale }
        let matches = try windows(app).filter {
            boundsOf($0) == surface.rect && attribute($0,kAXTitleAttribute) as? String == surface.title &&
                attribute($0,kAXMinimizedAttribute) as? Bool == false
        }
        guard matches.count == 1, let window = matches.first else {
            throw Failure("unavailable","Cannot verify the visible app window. Use win.focus() and inspect the window.")
        }
        let target = Target(appID:appID,app:app,window:window)
        let item = try hit(target,point,system:true)
        let pressable = !scroll && canPress(item)
        let press = pressable && !inFront(target)
        // A visible background AX button can be invoked without stealing focus.
        // Process-directed pointer events require a foreground window.
        guard press || inFront(target) else {
            throw Failure("foreground_required","Use await win.focus() for the target app, then observe the display again.")
        }
        try indicator.show(target,surface.rect,point:point,title:scroll ? "正在滚动窗口" : "正在点击控件",continuous:true)
        let fresh = try capture(id,indicator:indicator)
        let (px,py) = old.frame.pixel(x,y)
        guard old.frame.rect == fresh.frame.rect, old.frame.width == fresh.frame.width, old.frame.height == fresh.frame.height,
              old.frame.image.width == fresh.frame.image.width, old.frame.image.height == fresh.frame.image.height,
              old.front == fresh.front, try fresh.surface(at:point) == surface,
              let original = old.frame.patch(px,py), original == fresh.frame.patch(px,py),
              ProcessInfo.processInfo.systemUptime-old.frame.created < 60,
              !app.isTerminated, boundsOf(window) == surface.rect,
              same(try hit(target,point,system:true),item), scroll || (canPress(item) == pressable) else { throw stale }
        try indicator.check()
        return try send(target,point,surface.rect,surface.number,item,press,scroll,delta)
    }
}
