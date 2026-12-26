#pragma once

#include <X11/Xlib.h>

// Numeric ABI shared with X11_ERRORS in the serial Python adapter.
enum StatusCode : int {
    unsupported = 1,
    staleWindow = 2,
    obscured = 3,
    tooLarge = 4,
    nativeError = 5,
    staleFrame = 6,
    invalidParams = 7,
    noFocus = 8,
    dispatchFailed = 9,
};

// Xlib's default handler would terminate the entire session on a window race.
// The adapter has one request and one dedicated Display at a time.
class ErrorTrap {
    inline static int pending;
    XErrorHandler previous;

public:
    ErrorTrap() {
        pending = 0;
        previous = XSetErrorHandler([](Display*, XErrorEvent* event) {
            if (!pending) pending = event->error_code;
            return 0;
        });
    }
    ~ErrorTrap() { XSetErrorHandler(previous); }

    static bool check(Display* display, bool allowBadMatch = false) {
        XSync(display, False);
        const int code = pending;
        pending = 0;
        if (allowBadMatch && code == BadMatch) return false;
        if (code == BadWindow || code == BadDrawable) throw staleWindow;
        if (code) throw nativeError;
        return true;
    }
};
