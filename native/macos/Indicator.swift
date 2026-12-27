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

    func draw(at point: CGPoint) {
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
        portrait.draw(in: CGRect(x: x + 7, y: top - 64, width: 56, height: 56))
        arrow.draw(in: CGRect(x: x, y: top - 26, width: 26, height: 26))
    }
}

final class Ribbon: NSView {
    var point: CGPoint?
    var progress: CGFloat = 0
    override func draw(_ dirtyRect: NSRect) {
        NSColor.clear.setFill()
        bounds.fill(using: .copy)
        let rim = NSBezierPath(roundedRect: bounds.insetBy(dx: 67, dy: 67), xRadius: 13, yRadius: 13)
        rim.lineWidth = 3
        blue.withAlphaComponent(0.74 + progress * 0.25).setStroke()
        rim.stroke()
        guard let p = point else { return }
        let r = 10 + 31 * progress
        let ring = NSBezierPath(ovalIn: CGRect(x:p.x-r,y:p.y-r,width:2*r,height:2*r))
        ring.lineWidth = 3
        pink.withAlphaComponent(1-progress).setStroke()
        ring.stroke()
        if let icon = cursorArt {
            icon.draw(at: p)
        } else {
            NSColor.black.setFill()
            NSBezierPath(ovalIn:CGRect(x:p.x-3,y:p.y-3,width:6,height:6)).fill()
        }
    }
}

private final class ControlStrip: NSPanel {
    var allowed = false
    var cancelled = false
    @objc func stopNow() { cancelled = true }
    @objc func allowOnce() { allowed = true }
}

final class Indicator {
    private(set) var stopped = false
    func show(_ rect: CGRect, point: CGPoint?, title: String, ask: Bool = false,
              duration: Double = 0.55) throws {
        guard !stopped else { throw Failure("denied", "Stopped. Reset the session.") }
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        guard let top = NSScreen.screens.first?.frame.maxY else { throw Failure("unavailable","No display") }
        let box = CGRect(x:rect.minX, y:top-rect.maxY,width:rect.width,height:rect.height)
        let cursor = point.map { CGPoint(x:$0.x,y:top-$0.y) }
        guard let screen = NSScreen.screens.first(where:{ $0.frame.contains(cursor ?? CGPoint(x:box.midX,y:box.midY)) })
        else { throw Failure("unavailable","Target is outside the display") }
        let canvas = box.insetBy(dx:-65,dy:-65)
        let decoration = NSPanel(contentRect:canvas,styleMask:[.borderless,.nonactivatingPanel],backing:.buffered,defer:false)
        let ribbon = Ribbon(frame:CGRect(origin:.zero,size:canvas.size))
        ribbon.point = cursor.map { CGPoint(x:$0.x-canvas.minX,y:$0.y-canvas.minY) }
        decoration.contentView = ribbon
        decoration.ignoresMouseEvents = true
        let area = screen.visibleFrame
        let width: CGFloat = ask ? 430 : 290
        let x = max(area.minX,min(box.midX-width/2,area.maxX-width))
        var y = min(area.maxY-48,max(area.minY,box.maxY-48))
        if let p = cursor, abs(p.y-y-22)<55 { y = area.minY+8 }
        let strip = ControlStrip(contentRect:CGRect(x:x,y:y,width:width,height:44),
                                 styleMask:[.borderless,.nonactivatingPanel],backing:.buffered,defer:false)
        let bar = NSView(frame:CGRect(x:0,y:0,width:width,height:44))
        strip.contentView = bar
        bar.wantsLayer = true
        bar.layer?.backgroundColor = NSColor(srgbRed:0.08,green:0.13,blue:0.28,alpha:0.97).cgColor
        bar.layer?.cornerRadius = 18
        let label = NSTextField(labelWithString:"✦  Umeko  ·  "+title)
        label.frame = CGRect(x:15,y:12,width:width-(ask ? 187 : 95),height:20)
        label.textColor = .white
        label.font = .systemFont(ofSize:13,weight:.semibold)
        bar.addSubview(label)
        func button(_ name:String,_ offset:CGFloat,_ action:Selector) {
            let item = NSButton(title:name,target:strip,action:action)
            item.frame = CGRect(x:width-offset,y:6,width:offset == 78 ? 72 : 100,height:32)
            item.bezelStyle = .rounded
            bar.addSubview(item)
        }
        button("停止",78,#selector(ControlStrip.stopNow))
        if ask { button("仅允许这次",178,#selector(ControlStrip.allowOnce)) }
        for panel in [decoration,strip] {
            panel.animationBehavior = .none
            panel.isReleasedWhenClosed = false
            panel.isOpaque = false
            panel.backgroundColor = .clear
            panel.level = .floating
            panel.hidesOnDeactivate = false
            panel.collectionBehavior = [.canJoinAllSpaces,.fullScreenAuxiliary]
            panel.orderFrontRegardless()
        }
        defer {
            strip.close()
            decoration.close()
            // The main thread may block on stdin indefinitely after this
            // request. Commit the removals before returning to the caller.
            CATransaction.flush()
        }
        guard cursorArt != nil || point == nil else { throw Failure("unavailable","Cursor unavailable") }
        let start = ProcessInfo.processInfo.systemUptime
        let seconds = ask ? 8 : duration
        repeat {
            let elapsed = ProcessInfo.processInfo.systemUptime-start
            if elapsed >= seconds { break }
            ribbon.progress = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? 0.3 :
                CGFloat((elapsed/0.7).truncatingRemainder(dividingBy:1))
            ribbon.needsDisplay = true
            app.updateWindows()
            if let event = app.nextEvent(matching:.any,until:Date(timeIntervalSinceNow:0.025),inMode:.default,dequeue:true) {
                app.sendEvent(event)
            }
        } while !strip.allowed && !strip.cancelled
        if strip.cancelled || (ask && !strip.allowed) {
            stopped = true
            throw Failure("denied","Stopped or expired. Reset the session before continuing.")
        }
    }
}
