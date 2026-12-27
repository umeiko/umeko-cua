// Window-local X11 transport followed by the separately granted display API.
#include "capture.hpp"
#include "error.hpp"
#include <X11/Xatom.h>
#include <X11/extensions/XRes.h>

#include <dlfcn.h>
#include <X11/keysym.h>
#include <unistd.h>

#include <chrono>
#include <memory>
#include <string>
#include <vector>

namespace {
struct Target {
    unsigned long xid;
    int width, height;
    int ax, ay, aw, ah; // AT-SPI screen bounds in toolkit units
};

using DisplayPtr = std::unique_ptr<Display, decltype(&XCloseDisplay)>;
// XRes uses the server-side connection identity, not a client's self-reported
// _NET_WM_PID. Reject remote clients and servers without local PID evidence.
bool owned(Display* d, Window w, int pid) {
    XResClientIdSpec spec{w, XRES_CLIENT_ID_PID_MASK};
    long count = 0;
    XResClientIdValue* ids = nullptr;
    XResQueryClientIds(d, 1, &spec, &count, &ids);
    bool match = ids && count == 1 && XResGetClientPid(ids) == pid;
    if (ids) XResClientIdsDestroy(count, ids);
    return match;
}

struct Property {
    std::unique_ptr<unsigned char, decltype(&XFree)> data{nullptr, XFree};
    unsigned long size = 0;
    int format = 0;

    Property(Display* d, Window w, const char* name, Atom type) {
        Atom actual;
        unsigned long remaining;
        unsigned char* bytes = nullptr;
        int rc = XGetWindowProperty(d, w, XInternAtom(d, name, False), 0, 4096,
                                    False, type, &actual, &format, &size, &remaining, &bytes);
        data.reset(bytes);
        if (rc != Success || !bytes || actual != type || remaining) size = 0;
    }
};

std::vector<Window> clients(Display* d) {
    const auto root = DefaultRootWindow(d);
    Property prop(d, root, "_NET_CLIENT_LIST", XA_WINDOW);
    if (prop.size && prop.format == 32) {
        auto* ids = reinterpret_cast<Window*>(prop.data.get());
        return {ids, ids + prop.size};
    }
    // No EWMH manager, e.g. bare Xvfb. Only inspect direct root children.
    Window ignored, parent, *children = nullptr;
    unsigned count = 0;
    auto ok = XQueryTree(d, root, &ignored, &parent, &children, &count);
    std::unique_ptr<Window, decltype(&XFree)> guard(children, XFree);
    if (!ok || !count || count > 4096) throw unsupported;
    return {children, children + count};
}

Target resolve(Display* d, int pid, const char* title) {
    int major, minor;
    if (!XResQueryVersion(d, &major, &minor) || (major < 1 || (major == 1 && minor < 2))) throw unsupported;
    Target result{};
    const Atom utf8 = XInternAtom(d, "UTF8_STRING", False);
    for (Window w : clients(d)) {
        if (!owned(d, w, pid)) continue;
        Property prop(d, w, "_NET_WM_NAME", utf8);
        if (prop.format != 8 || !prop.size ||
            std::string(reinterpret_cast<char*>(prop.data.get()), prop.size) != title) continue;
        XWindowAttributes attr{};
        if (!XGetWindowAttributes(d, w, &attr) || attr.override_redirect || attr.c_class != InputOutput)
            throw unsupported;
        if (result.xid || attr.map_state != IsViewable) throw unsupported;
        result = {w, attr.width, attr.height, 0, 0, 0, 0};
    }
    if (!result.xid) throw unsupported;
    return result;
}

// GTK reports decorated bounds and Qt reports client bounds. Require a
// consistent screen rectangle at one scale, allowing logical-pixel rounding.
bool matchesBounds(Display* d, const Target& client, const Target& a) {
    int x, y;
    Window ignored;
    if (!XTranslateCoordinates(d, client.xid, DefaultRootWindow(d), 0, 0, &x, &y, &ignored))
        return false;
    auto matches = [&](int left, int top, int width, int height) {
        if (a.aw <= 0 || a.ah <= 0) return false;
        for (int quarters = 2; quarters <= 32; ++quarters) {
            auto same = [quarters](int logical, int actual) {
                return std::abs(4LL * actual - 1LL * quarters * logical) <= quarters;
            };
            if (same(a.ax, left) && same(a.ay, top) && same(a.aw, width) && same(a.ah, height))
                return true;
        }
        return false;
    };
    if (matches(x, y, client.width, client.height)) return true;
    Property extents(d, client.xid, "_NET_FRAME_EXTENTS", XA_CARDINAL);
    if (extents.size != 4 || extents.format != 32) return false;
    auto* e = reinterpret_cast<unsigned long*>(extents.data.get());
    for (int i = 0; i < 4; ++i) if (e[i] > 4096) return false;
    return matches(x - int(e[0]), y - int(e[2]), client.width + int(e[0] + e[1]),
                   client.height + int(e[2] + e[3]));
}

struct ServerGuard {
    Display* d;
    explicit ServerGuard(Display* d) : d(d) { XGrabServer(d); }
    ~ServerGuard() { XUngrabServer(d); XFlush(d); }
};

void send(Display* d, XEvent& event) {
    // NoEventMask routes solely to the resource owner, never to global listeners.
    if (!XSendEvent(d, event.xany.window, False, NoEventMask, &event)) throw dispatchFailed;
}

void mouse(Display* d, int pid, Target t, int x, int y, int delta) {
    if (x < 0 || x >= t.width || y < 0 || y >= t.height || x > 32767 || y > 32767 ||
        delta < -12000 || delta > 12000) throw invalidParams;
    XEvent event{};
    auto& b = event.xbutton;
    b.root = DefaultRootWindow(d);
    b.same_screen = True;
    b.window = t.xid;
    b.x = x;
    b.y = y;
    Window child;
    if (!XTranslateCoordinates(d, t.xid, b.root, x, y, &b.x_root, &b.y_root, &child))
        throw staleWindow;
    // Hit-test only inside the authorized client. Do not consult desktop z-order.
    for (int depth = 0; ; ++depth) {
        if (!XTranslateCoordinates(d, b.root, b.window, b.x_root, b.y_root, &b.x, &b.y, &child))
            throw staleWindow;
        if (!child) break;
        if (depth >= 24 || !owned(d, child, pid)) throw unsupported;
        b.window = child;
    }
    // GTK routes button events through its virtual child windows only after
    // a crossing. These are messages to this client, not pointer movement.
    XEvent enter{};
    auto& c = enter.xcrossing;
    c.type = EnterNotify;
    c.root = b.root;
    c.window = b.window;
    c.same_screen = True;
    c.x = b.x;
    c.y = b.y;
    c.x_root = b.x_root;
    c.y_root = b.y_root;
    c.time = b.time = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now().time_since_epoch()).count();
    c.mode = NotifyNormal;
    c.detail = NotifyNonlinear;
    send(d, enter);
    b.button = !delta ? Button1 : (delta > 0 ? Button4 : Button5);
    const int ticks = !delta ? 1 : (std::abs(delta) + 119) / 120;
    for (int i = 0; i < ticks; ++i) {
        b.type = ButtonPress;
        b.state = 0;
        send(d, event);
        b.type = ButtonRelease;
        b.state = Button1Mask << (b.button - 1);
        send(d, event);
    }
    c.type = LeaveNotify;
    send(d, enter);
}

Window focusedChild(Display* d, int pid, Window target) {
    Window focus;
    int revert;
    XGetInputFocus(d, &focus, &revert);
    Window w = focus;
    for (int depth = 0; w != target; ++depth) {
        if (!w || w == PointerRoot || w == DefaultRootWindow(d) || depth >= 24 || !owned(d, w, pid))
            throw noFocus;
        Window root, parent, *children = nullptr;
        unsigned count = 0;
        auto ok = XQueryTree(d, w, &root, &parent, &children, &count);
        if (children) XFree(children);
        if (!ok) throw noFocus;
        w = parent;
    }
    return focus;
}

void key(Display* d, Window focus, const char* name, int modifiers) {
    auto code = XKeysymToKeycode(d, XStringToKeysym(name));
    if (!code || (modifiers & ~(ShiftMask | ControlMask | Mod1Mask))) throw unsupported;
    XEvent event{};
    auto& k = event.xkey;
    k.type = KeyPress;
    k.window = focus;
    k.root = DefaultRootWindow(d);
    k.same_screen = True;
    k.state = modifiers;
    k.keycode = code;
    send(d, event);
    k.type = KeyRelease;
    send(d, event);
}
} // namespace

// A fresh display per request keeps protocol resets independent. For pointer
// actions the caller supplies the exact XID and size from the consumed frame.
extern "C" int cua_x11(int pid, const char* title, Target* frame, const char* keyName,
                       int x, int y, int delta, int requireFocus,
                       unsigned char** png, size_t* length) noexcept {
    try {
        if (!frame || pid <= 0 || !title || !*title) return unsupported;
        ErrorTrap trap;
        DisplayPtr display(XOpenDisplay(nullptr), XCloseDisplay);
        auto* d = display.get();
        if (!d) return unsupported;
        auto target = resolve(d, pid, title);
        ErrorTrap::check(d);
        if (png) {
            if (!matchesBounds(d, target, *frame)) return unsupported;
            int status = capture_png(d, target.xid, target.width, target.height, png, length);
            if (status) return status;
            auto after = resolve(d, pid, title);
            ErrorTrap::check(d);
            if (target.xid != after.xid || target.width != after.width || target.height != after.height)
                return staleWindow;
            frame->xid = target.xid;
            frame->width = target.width;
            frame->height = target.height;
        } else {
            if (!keyName && (target.xid != frame->xid || target.width != frame->width ||
                             target.height != frame->height)) return staleFrame;
            // Only guard the final owner/geometry check and directed sends.
            ServerGuard guard(d);
            XWindowAttributes attr{};
            if (!owned(d, target.xid, pid) || !XGetWindowAttributes(d, target.xid, &attr) ||
                attr.map_state != IsViewable) return staleWindow;
            if (attr.width != target.width || attr.height != target.height) return staleFrame;
            if (!matchesBounds(d, target, *frame)) return unsupported;
            Window focus = None;
            if (keyName || requireFocus) focus = focusedChild(d, pid, target.xid);
            if (keyName) key(d, focus, keyName, x);
            else mouse(d, pid, target, x, y, delta);
            ErrorTrap::check(d);
        }
        return 0;
    } catch (StatusCode error) {
        return int(error);
    } catch (...) {
        return nativeError;
    }
}

// Separate from the directed transport above. Only the Desktop display
// adapter can call these after checking its grant and consuming a frame.
extern "C" int cua_client(int pid, const char *title, Target *out) noexcept {
    try {
        ErrorTrap trap;
        DisplayPtr display(XOpenDisplay(nullptr), XCloseDisplay);
        auto *d = display.get();
        if (!d || !out || pid <= 0 || !title || !*title) return unsupported;
        auto t = resolve(d, pid, title);
        Window child;
        if (!XTranslateCoordinates(d, t.xid, DefaultRootWindow(d), 0, 0, &t.ax, &t.ay, &child))
            return staleWindow;
        ErrorTrap::check(d);
        *out = t;
        return 0;
    } catch (StatusCode e) {
        return int(e);
    } catch (...) {
        return nativeError;
    }
}

namespace {
struct XTest {
    using Event = int (*)(Display *, unsigned int, Bool, unsigned long);
    using Motion = int (*)(Display *, int, int, int, unsigned long);
    void *handle = dlopen("libXtst.so.6", RTLD_NOW | RTLD_LOCAL);
    Event key = handle ? reinterpret_cast<Event>(dlsym(handle, "XTestFakeKeyEvent")) : nullptr;
    Event button = handle ? reinterpret_cast<Event>(dlsym(handle, "XTestFakeButtonEvent")) : nullptr;
    Motion move = handle ? reinterpret_cast<Motion>(dlsym(handle, "XTestFakeMotionEvent")) : nullptr;
    ~XTest() {
        if (handle) dlclose(handle);
    }
};
} // namespace

// XTest is never loaded for the window transport. Keep the server grab to
// the final hit/focus check and the balanced input sequence, never animation.
extern "C" int cua_desktop_event(Window active, Window expectedFocus, Window expectedClient, int x, int y,
                                 int delta, const char *keyName, int modifiers) noexcept {
    try {
        ErrorTrap trap;
        XTest xt;
        DisplayPtr display(XOpenDisplay(nullptr), XCloseDisplay);
        Display *d = display.get();
        int op, event, error;
        if (!d || !xt.key || !xt.button || !xt.move || !XQueryExtension(d, "XTEST", &op, &event, &error))
            return unsupported;
        auto root = DefaultRootWindow(d);
        std::vector<KeyCode> codes;
        if (keyName) {
            if (!active || !expectedFocus || (modifiers & ~(ShiftMask | ControlMask | Mod1Mask)))
                return noFocus;
            if (modifiers & ShiftMask) codes.push_back(XKeysymToKeycode(d, XK_Shift_L));
            if (modifiers & ControlMask) codes.push_back(XKeysymToKeycode(d, XK_Control_L));
            if (modifiers & Mod1Mask) codes.push_back(XKeysymToKeycode(d, XK_Alt_L));
            codes.push_back(XKeysymToKeycode(d, XStringToKeysym(keyName)));
            for (auto code : codes)
                if (!code) return unsupported;
        }
        // Let the toolkit process EnterNotify before the press, then verify
        // the hit again. Never hold the server grab across the settling delay.
        for (int pass = keyName ? 1 : 0; pass < 2; ++pass) {
            if (pass && !keyName) usleep(45000);
            ServerGuard guard(d);
            Property front(d, root, "_NET_ACTIVE_WINDOW", XA_WINDOW);
            if (front.size != 1 || front.format != 32 ||
                *reinterpret_cast<Window *>(front.data.get()) != active)
                return noFocus;
            Window focus, ignored, child;
            int rx, ry, cx, cy, revert;
            unsigned mask;
            XGetInputFocus(d, &focus, &revert);
            if (focus != expectedFocus ||
                !XQueryPointer(d, root, &ignored, &child, &rx, &ry, &cx, &cy, &mask) ||
                (mask &
                 (ShiftMask | ControlMask | Mod1Mask | Mod4Mask | Button1Mask | Button2Mask | Button3Mask)))
                return noFocus;
            if (keyName) {
                bool sent = true;
                for (auto code : codes) sent &= !!xt.key(d, code, True, 0);
                for (auto it = codes.rbegin(); it != codes.rend(); ++it) sent &= !!xt.key(d, *it, False, 0);
                if (!sent) return dispatchFailed;
            } else {
                if (!expectedClient || x < 0 || y < 0 || delta < -12000 || delta > 12000)
                    return invalidParams;
                // Descend the visible WM frame. A covered client or one of our own
                // stop/indicator windows must never be substituted for the target.
                Window hit = root;
                for (int i = 0; i < 24 && hit != expectedClient; ++i) {
                    if (!XTranslateCoordinates(d, root, hit, x, y, &cx, &cy, &child) || child == None)
                        return obscured;
                    hit = child;
                }
                if (hit != expectedClient || owned(d, hit, getpid())) return staleFrame;
                if (!pass) {
                    if (!xt.move(d, DefaultScreen(d), x, y, 0)) return dispatchFailed;
                    ErrorTrap::check(d);
                    continue;
                }
                if (rx != x || ry != y) return staleFrame;
                const int button = delta == 0 ? 1 : delta > 0 ? 4 : 5;
                const int count = delta == 0 ? 1 : (std::abs(delta) + 119) / 120;
                for (int i = 0; i < count; ++i) {
                    if (!xt.button(d, button, True, 0) || !xt.button(d, button, False, 0))
                        return dispatchFailed;
                }
            }
            ErrorTrap::check(d);
        }
        return 0;
    } catch (StatusCode e) {
        return int(e);
    } catch (...) {
        return nativeError;
    }
}

extern "C" unsigned long cua_focus() noexcept {
    DisplayPtr display(XOpenDisplay(nullptr), XCloseDisplay);
    Window focus = None;
    int revert;
    if (display) XGetInputFocus(display.get(), &focus, &revert);
    return focus;
}
