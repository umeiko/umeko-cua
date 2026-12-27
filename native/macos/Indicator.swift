import AppKit
import QuartzCore

// The transparent decoration and the interactive strip are separate so the
// decoration never steals input. Coordinates supplied by AX use top-left.
private let blue = NSColor(srgbRed: 0.24, green: 0.51, blue: 1, alpha: 1)
private let pink = NSColor(srgbRed: 1, green: 0.44, blue: 0.62, alpha: 1)

// Static idle pose from desktop-pet/assets/yanami/live. No pet runtime needed.
struct CursorArt {
    let arrow: NSImage
    let portrait: NSImage

    init?(arrow: Data, portrait: Data) {
        guard let pointer = NSImage(data: arrow), let head = NSImage(data: portrait) else { return nil }
        self.arrow = pointer
        self.portrait = head
    }

    func draw(at point: CGPoint, left: Bool, above: Bool) {
        // The rounded nose is (5, 5) in the 52-unit SVG, drawn at half scale.
        let x = point.x - 2.5
        let top = point.y + 2.5
        NSGraphicsContext.saveGraphicsState()
        defer { NSGraphicsContext.restoreGraphicsState() }
        let shadow = NSShadow()
        shadow.shadowColor = NSColor(srgbRed: 0.03, green: 0.09, blue: 0.2, alpha: 0.24)
        shadow.shadowBlurRadius = 1.8
        shadow.shadowOffset = NSSize(width: 0, height: -0.8)
        shadow.set()
        NSGraphicsContext.current?.imageInterpolation = .high
        portrait.draw(in: CGRect(x: left ? x - 56 : x + 7, y: above ? top + 1 : top - 64, width: 56, height: 56))
        arrow.draw(in: CGRect(x: x, y: top - 26, width: 26, height: 26))
    }
}

// Integrate distance along the path at Umeko's PidTrajectory.js timestep.
// Sampling by elapsed time keeps the trajectory independent of display FPS.
private struct Motion {
    let distance: CGFloat
    private var position: CGFloat = 0
    private var velocity: CGFloat = 0
    private var integral: CGFloat = 0
    private var steps = 0

    init(_ distance: CGFloat) { self.distance = distance }

    mutating func fraction(_ elapsed: Double) -> CGFloat {
        let dt: CGFloat = 1.0 / 240
        func clamp(_ x: CGFloat, _ limit: CGFloat) -> CGFloat { min(limit, max(-limit, x)) }
        while steps < Int(elapsed * 240) {
            let error = distance - position
            integral = clamp(integral + error * dt, 60) * exp(-3 * dt)
            let acceleration = clamp(280 * error + 60 * integral - 20 * velocity, 30000)
            velocity = clamp(velocity + acceleration * dt, 1800)
            position += velocity * dt
            steps += 1
        }
        return position / distance
    }

    // Snap the last few points under the arrow tip once the rebound has
    // slowed. Waiting for subpixel integral decay would delay the actual click.
    var settled: Bool { abs(distance - position) < 2.8 && abs(velocity) < 18 }
}

private final class Rim: NSView {
    override func draw(_ dirtyRect: NSRect) {
        NSColor.clear.setFill()
        bounds.fill(using: .copy)
        let rim = NSBezierPath(roundedRect: bounds.insetBy(dx: 2, dy: 2), xRadius: 13, yRadius: 13)
        rim.lineWidth = 3
        blue.withAlphaComponent(0.84).setStroke()
        rim.stroke()
    }
}

// Only this small transparent panel moves, never the system pointer or
// the full window-sized rim. Its center is the arrow's exact hot spot.
private final class Pointer: NSView {
    var left = false
    var above = false
    private var pulse: Timer?
    private var progress: CGFloat = 1
    private(set) var feedbackUntil: Double = 0

    func reset() {
        pulse?.invalidate()
        pulse = nil
        progress = 1
        feedbackUntil = 0
        needsDisplay = true
    }

    func click() {
        reset()
        let start = CACurrentMediaTime()
        feedbackUntil = start + 0.30
        let reduced = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        progress = 0
        pulse = Timer.scheduledTimer(withTimeInterval: 1.0/60, repeats: true) { [weak self] timer in
            guard let self else { timer.invalidate(); return }
            let phase = (CACurrentMediaTime() - start) / 0.36
            if phase >= 1 { self.reset(); return }
            self.progress = reduced ? 0 : phase
            self.needsDisplay = true
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        NSColor.clear.setFill()
        bounds.fill(using: .copy)
        let p = CGPoint(x: bounds.midX, y: bounds.midY)
        if progress < 1 {
            let r = 9 + 24 * progress
            let ring = NSBezierPath(ovalIn: CGRect(x:p.x-r,y:p.y-r,width:2*r,height:2*r))
            ring.lineWidth = 3
            pink.withAlphaComponent(1-progress).setStroke()
            ring.stroke()
        }
        cursorArt?.draw(at: p, left: left, above: above)
    }
}

private class Overlay: NSPanel {
    init() {
        super.init(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
                   backing: .buffered, defer: false)
        animationBehavior = .none
        isReleasedWhenClosed = false
        isOpaque = false
        hasShadow = false
        backgroundColor = .clear
        level = .floating
        hidesOnDeactivate = false
        ignoresMouseEvents = true
        collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
    }
}

private final class ControlStrip: Overlay {
    var stop: (() -> Void)?
    private let label = NSTextField(labelWithString: "")
    private lazy var cancel = NSButton(title: "停止", target: self, action: #selector(stopNow))
    private lazy var allow = NSButton(title: "仅允许这次", target: self, action: #selector(allowOnce))
    private(set) var allowed = false

    @objc private func stopNow() { stop?() }
    @objc private func allowOnce() { allowed = true }

    override init() {
        super.init()
        ignoresMouseEvents = false
        let bar = NSView()
        contentView = bar
        bar.wantsLayer = true
        bar.layer?.backgroundColor = NSColor(srgbRed:0.08,green:0.13,blue:0.28,alpha:0.97).cgColor
        bar.layer?.cornerRadius = 18
        label.textColor = .white
        label.font = .systemFont(ofSize:13,weight:.semibold)
        label.lineBreakMode = .byTruncatingTail
        bar.addSubview(label)
        for button in [cancel, allow] {
            button.bezelStyle = .rounded
            bar.addSubview(button)
        }
    }

    func update(_ title: String, ask: Bool, box: CGRect, area: CGRect, avoiding point: CGPoint) {
        allowed = false
        label.stringValue = "✦  Umeko  ·  " + title
        let width = min(area.width, ask ? 430 : min(430, max(290, ceil(label.intrinsicContentSize.width) + 104)))
        let x = max(area.minX, min(box.midX-width/2, area.maxX-width))
        // Prefer empty space just outside the target. For maximized windows
        // use the opposite edge so the stop button never covers the action.
        let top = box.maxY + 6
        let bottom = box.minY - 50
        var y = top + 44 <= area.maxY ? top : (bottom >= area.minY ? bottom : area.maxY - 48)
        if abs(point.y-y-22) < 65 {
            y = point.y > area.midY ? area.minY + 4 : area.maxY - 48
        }
        setFrame(CGRect(x:x, y:y, width:width, height:44), display:true)
        label.frame = CGRect(x:15, y:12, width:width-(ask ? 195 : 95), height:20)
        cancel.frame = CGRect(x:width-78, y:6, width:72, height:32)
        allow.frame = CGRect(x:width-178, y:6, width:100, height:32)
        allow.isHidden = !ask
    }
}

final class Indicator {
    private let border = Overlay()
    private let cursor = Overlay()
    private let pointer = Pointer()
    private let strip = ControlStrip()
    private(set) var stopped = false
    private var position: CGPoint?
    private var target: Target?
    private var idle: Timer?
    private var lastRect = CGRect.zero
    private var hasPoint = false
    private var observers: [NSObjectProtocol] = []

    init() {
        border.contentView = Rim()
        cursor.setContentSize(CGSize(width:136, height:136))
        cursor.contentView = pointer
        strip.stop = { [weak self] in
            self?.stopped = true
            self?.end()
        }
        let changes = NSWorkspace.shared.notificationCenter
        observers.append(changes.addObserver(forName:NSWorkspace.didActivateApplicationNotification,
            object:nil, queue:.main) { [weak self] _ in
            if let self, let target = self.target, !self.foreground(target) { self.end() }
        })
        observers.append(changes.addObserver(forName:NSWorkspace.activeSpaceDidChangeNotification,
            object:nil, queue:.main) { [weak self] _ in
            if self?.target != nil { self?.end() }
        })
    }

    deinit {
        for observer in observers { NSWorkspace.shared.notificationCenter.removeObserver(observer) }
    }

    // A process can own several windows. A visible background window still
    // has bounds even when another application completely covers it.
    private func foreground(_ selected: Target) -> Bool {
        guard !selected.app.isHidden, inFront(selected),
              NSWorkspace.shared.frontmostApplication?.processIdentifier == selected.app.processIdentifier,
              attribute(selected.window,kAXMinimizedAttribute) as? Bool != true else { return false }
        let app = AXUIElementCreateApplication(selected.app.processIdentifier)
        guard let focused = attribute(app,kAXFocusedWindowAttribute) else { return false }
        return CFEqual(focused, selected.window)
    }

    func select(_ appID: String) {
        if let target, target.appID != appID { end() }
    }

    func end(showFeedback: Bool = false) {
        idle?.invalidate()
        idle = nil
        guard target != nil || position != nil || strip.isVisible else { return }
        if showFeedback { try? pump(until:pointer.feedbackUntil) }
        pointer.reset()
        for panel in [cursor, strip, border] { panel.orderOut(nil) }
        position = nil
        hasPoint = false
        target = nil
        CATransaction.flush()
    }

    func check() throws {
        if stopped { throw Failure("denied","Stopped. Reset this session.") }
    }

    // Suspend idle checks while an operation is actively revalidating its target.
    func begin() throws {
        try check()
        idle?.invalidate()
        idle = nil
        hasPoint = false
    }

    func finish(continuous: Bool) {
        guard continuous, let target, foreground(target) else { end(showFeedback:true); return }
        let deadline = CACurrentMediaTime() + 60
        idle = Timer.scheduledTimer(withTimeInterval: 0.35, repeats: true) { [weak self] timer in
            guard let self else { timer.invalidate(); return }
            guard CACurrentMediaTime() < deadline, AXIsProcessTrusted(), self.foreground(target),
                  let rect = boundsOf(target.window) else { self.end(); return }
            if rect != self.lastRect {
                do { try self.show(target, rect, point:nil, title:"正在操作", continuous:true) }
                catch { self.end() }
            }
        }
    }

    // Screen observations and background reads do not have a foreground
    // rectangle. Show the stop control only during the actual request.
    private func showStrip(on screen: NSScreen, title: String, ask: Bool) throws {
        try check()
        end()
        let area = screen.visibleFrame
        strip.update(title, ask:ask, box:area, area:area, avoiding:CGPoint(x:area.midX,y:area.minY))
        strip.orderFrontRegardless()
        if ask { try awaitConsent(until:CACurrentMediaTime() + 8) }
    }

    func showDisplay(_ display: CGDirectDisplayID, title: String) throws {
        guard let screen = NSScreen.screens.first(where: {
            ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == display
        }) else { throw Failure("unavailable","Display no longer available.") }
        try showStrip(on:screen, title:title, ask:false)
    }

    private func awaitConsent(until deadline: Double) throws {
        if !strip.allowed { try pump(until:deadline, waitForConsent:true) }
        if !strip.allowed {
            stopped = true
            throw Failure("denied","Stopped or expired. Reset the session before continuing.")
        }
    }

    private func placeStrip(_ title: String, _ ask: Bool, _ point: CGPoint) {
        guard let screen = NSScreen.screens.first(where: { $0.frame.contains(point) }) else { return }
        strip.update(title, ask:ask, box:border.frame, area:screen.visibleFrame, avoiding:point)
    }

    private func move(to p: CGPoint) {
        position = p
        if let screen = NSScreen.screens.first(where: { $0.frame.contains(p) }) {
            let left = p.x > screen.frame.maxX - 64
            let above = p.y < screen.frame.minY + 64
            if pointer.left != left || pointer.above != above {
                pointer.left = left
                pointer.above = above
                pointer.needsDisplay = true
            }
        }
        cursor.setFrameOrigin(CGPoint(x:p.x-68, y:p.y-68))
        CATransaction.flush()
    }

    // Keep Stop responsive while travelling, waiting for consent or pausing
    // for a legacy one-shot client.
    private func pump(until deadline: Double, waitForConsent: Bool = false) throws {
        repeat {
            let remaining = deadline - CACurrentMediaTime()
            if remaining <= 0 { break }
            NSApp.updateWindows()
            if let event = NSApp.nextEvent(matching:.any, until:Date(timeIntervalSinceNow:min(remaining, 1.0/60)),
                                           inMode:.default, dequeue:true) {
                NSApp.sendEvent(event)
            }
            try check()
        } while !waitForConsent || !strip.allowed
    }

    func show(_ next: Target, _ rect: CGRect, point: CGPoint?, title: String,
              ask: Bool = false, continuous: Bool) throws {
        try check()
        guard let top = NSScreen.screens.first?.frame.maxY, cursorArt != nil else {
            throw Failure("unavailable","No display or cursor")
        }
        let box = CGRect(x:rect.minX, y:top-rect.maxY, width:rect.width, height:rect.height)
        let destination = point.map { CGPoint(x:$0.x, y:top-$0.y) }
        let visible = NSScreen.screens.map { box.intersection($0.frame) }.filter { !$0.isEmpty }
        guard let area = visible.max(by: { $0.width*$0.height < $1.width*$1.height }) else {
            throw Failure("unavailable","Target is outside the display")
        }
        guard foreground(next) else {
            guard let screen = NSScreen.screens.first(where: { $0.frame.contains(CGPoint(x:area.midX,y:area.midY)) }) else {
                throw Failure("unavailable","Target display no longer available.")
            }
            let name = next.app.localizedName ?? "应用"
            try showStrip(on:screen, title:title + " · " + name, ask:ask)
            return
        }
        let rest = CGPoint(x:area.minX + min(32,area.width/2), y:area.maxY - min(58,area.height/2))
        let source = position ?? rest
        let sameWindow = target.map { same($0.window,next.window) } ?? false
        let offset = CGPoint(x: source.x + rect.minX-lastRect.minX, y:source.y - rect.minY+lastRect.minY)
        let retained = sameWindow && visible.contains(where: { $0.contains(offset) }) ? offset : rest
        let goal = destination ?? retained
        guard NSScreen.screens.contains(where: { $0.frame.contains(goal) }) else {
            throw Failure("unavailable","Target is outside the display")
        }
        lastRect = rect
        target = next
        hasPoint = point != nil
        if border.frame != box { border.setFrame(box, display:true) }
        let label = continuous && !ask ? "正在操作 · " + (next.app.localizedName ?? "应用") : title
        placeStrip(label, ask, goal)
        let travel = destination != nil || (!sameWindow && position != nil)
        if travel {
            try pump(until:pointer.feedbackUntil)
            pointer.reset()
        }
        guard target != nil else { throw Failure("foreground_changed","Window lost focus. Observe again.") }
        if position == nil { move(to: source) }
        for panel in [border, cursor, strip] where !panel.isVisible { panel.orderFrontRegardless() }
        let start = CACurrentMediaTime()
        let dx = goal.x-source.x, dy = goal.y-source.y
        var motion = Motion(hypot(dx,dy))
        if travel && motion.distance > 1 && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            // Bound very long multi-display jumps within the native request budget.
            while !motion.settled && CACurrentMediaTime()-start < 2.5 {
                guard target != nil else { throw Failure("foreground_changed","Window lost focus. Observe again.") }
                let now = CACurrentMediaTime()
                let t = motion.fraction(now-start)
                move(to:CGPoint(x:source.x + dx*t, y:source.y + dy*t))
                try pump(until:now + 1.0/60)
            }
        }
        if target != nil { move(to:goal) }
        if ask {
            try awaitConsent(until:start + 8)
        } else if !continuous || point != nil {
            try pump(until:start + (point == nil ? 0.38 : 0.55))
        }
    }

    func dispatched() {
        if hasPoint && !stopped { pointer.click() }
    }
}
