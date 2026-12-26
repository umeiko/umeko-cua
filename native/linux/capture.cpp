#include "capture.hpp"
#include "error.hpp"

#include <X11/Xutil.h>
#include <X11/extensions/Xcomposite.h>
#include <X11/extensions/Xfixes.h>
#include <png.h>

#include <algorithm>
#include <memory>
#include <vector>

namespace {
constexpr std::size_t maxPixels = 16 * 1024 * 1024;
// Leave room for base64 and metadata inside the 11 MiB serve result limit.
constexpr std::size_t maxPngBytes = 8 * 1024 * 1024;

XWindowAttributes attributes(Display* display, Window window, int width, int height) {
    XWindowAttributes attr{};
    const auto ok = XGetWindowAttributes(display, window, &attr);
    ErrorTrap::check(display);
    if (!ok || window == attr.root || attr.c_class != InputOutput || attr.map_state != IsViewable)
        throw unsupported;
    if (attr.width != width || attr.height != height)
        throw staleWindow;
    if (!attr.visual || attr.visual->c_class != TrueColor || attr.border_width > 32767)
        throw unsupported;
    return attr;
}

// Without a compositor the server can initialize a new backing pixmap from
// pixels belonging to an overlapping sibling, especially for background=None.
// Check the border clip in client coordinates and redirect in one transaction.
void redirectVisible(Display* display, Window window, int width, int height) {
    int event, error, major, minor;
    if (!XFixesQueryExtension(display, &event, &error) ||
        !XFixesQueryVersion(display, &major, &minor) || major < 2)
        throw unsupported;

    XRectangle client{0, 0, static_cast<unsigned short>(width), static_cast<unsigned short>(height)};
    const auto bounds = XFixesCreateRegion(display, &client, 1);
    int count = 0;
    // Only the clip test and redirect need to be atomic. Never grab during
    // image transfer, application redraw, or PNG encoding.
    XGrabServer(display);
    const auto clip = XCompositeCreateRegionFromBorderClip(display, window);
    XFixesIntersectRegion(display, clip, clip, bounds);
    auto* rects = XFixesFetchRegion(display, clip, &count);
    const bool visible = rects && count == 1 && rects->x == 0 && rects->y == 0 &&
                         rects->width == width && rects->height == height;
    if (visible) XCompositeRedirectWindow(display, window, CompositeRedirectAutomatic);
    XUngrabServer(display);
    if (rects) XFree(rects);
    XFixesDestroyRegion(display, clip);
    XFixesDestroyRegion(display, bounds);
    ErrorTrap::check(display);
    if (!visible)
        throw obscured;
}

struct Backing {
    Display* display;
    Window window;
    Pixmap pixmap = None;
    bool redirected = false;

    void acquire(int width, int height) {
        // Prefer the compositor's backing even when the window is covered.
        auto id = XCompositeNameWindowPixmap(display, window);
        if (!ErrorTrap::check(display, true)) {
            redirectVisible(display, window, width, height);
            redirected = true;
            id = XCompositeNameWindowPixmap(display, window);
            ErrorTrap::check(display);
        }
        if (!id) throw unsupported;
        pixmap = id;
    }

    ~Backing() {
        if (pixmap) XFreePixmap(display, pixmap);
        if (redirected) XCompositeUnredirectWindow(display, window, CompositeRedirectAutomatic);
        // Drain errors from cleanup if the target vanished during a failed read.
        try { ErrorTrap::check(display); } catch (StatusCode) {}
    }
};

struct DestroyImage {
    void operator()(XImage* image) const { XDestroyImage(image); }
};
using Image = std::unique_ptr<XImage, DestroyImage>;

Image readPixels(Display* display, Window window, const XWindowAttributes& attr) {
    Backing backing{display, window};
    backing.acquire(attr.width, attr.height);
    Window root;
    int x, y;
    unsigned width, height, border, depth;
    const auto ok = XGetGeometry(display, backing.pixmap, &root, &x, &y, &width, &height, &border, &depth);
    ErrorTrap::check(display);
    // Named pixmaps include the X border and can outlive a resize or unmap.
    const int offset = attr.border_width;
    if (!ok || root != attr.root || width != unsigned(attr.width + 2 * offset) ||
        height != unsigned(attr.height + 2 * offset) || depth != unsigned(attr.depth))
        throw staleWindow;
    Image pixels(XGetImage(display, backing.pixmap, offset, offset, attr.width, attr.height, AllPlanes, ZPixmap));
    ErrorTrap::check(display);
    if (!pixels) throw unsupported;
    const auto after = attributes(display, window, attr.width, attr.height);
    if (after.visual != attr.visual || after.border_width != offset)
        throw staleWindow;
    return pixels;
}

struct Channel {
    unsigned long maximum;
    int shift = 0;
    explicit Channel(unsigned long mask) : maximum(mask) {
        if (!mask) throw unsupported;
        while (!(maximum & 1)) { maximum >>= 1; ++shift; }
    }
    unsigned char value(unsigned long pixel) const {
        return static_cast<unsigned char>((((pixel >> shift) & maximum) * 255UL + maximum / 2) / maximum);
    }
};

Image capture(Display* display, Window window, int width, int height, Visual*& visual) {
    ErrorTrap::check(display);
    if (width <= 0 || height <= 0 || width > 32767 || height > 32767 ||
        std::size_t(width) * height > maxPixels)
        throw tooLarge;
    int event, error, major, minor;
    if (!XCompositeQueryExtension(display, &event, &error) ||
        !XCompositeQueryVersion(display, &major, &minor) || (major == 0 && minor < 2))
        throw unsupported;
    const auto attr = attributes(display, window, width, height);
    visual = attr.visual;
    return readPixels(display, window, attr);
}

std::unique_ptr<unsigned char[]> encode(Image pixels, const Visual& visual, std::size_t& length) {
    // XGetImage on a pixmap may return zero masks. Use the client's visual,
    // including on RGB565 and 30-bit desktops.
    const Channel red(visual.red_mask), green(visual.green_mask), blue(visual.blue_mask);
    const int width = pixels->width, height = pixels->height;
    std::vector<unsigned char> rgb(std::size_t(width) * height * 3);
    auto* out = rgb.data();
    for (int y = 0; y < height; ++y) {
        for (int x = 0; x < width; ++x) {
            const auto pixel = XGetPixel(pixels.get(), x, y);
            *out++ = red.value(pixel);
            *out++ = green.value(pixel);
            *out++ = blue.value(pixel);
        }
    }
    pixels.reset();
    png_image png{};
    png.version = PNG_IMAGE_VERSION;
    png.width = width;
    png.height = height;
    png.format = PNG_FORMAT_RGB;
    png.flags = PNG_IMAGE_FLAG_FAST;
    png_alloc_size_t size = std::min<std::size_t>(maxPngBytes, PNG_IMAGE_PNG_SIZE_MAX(png));
    auto bytes = std::make_unique<unsigned char[]>(size);
    if (!png_image_write_to_memory(&png, bytes.get(), &size, 0, rgb.data(), 0, nullptr)) {
        if (size > maxPngBytes) throw tooLarge;
        throw nativeError;
    }
    length = size;
    return bytes;
}
} // namespace

extern "C" int capture_png(Display* display, unsigned long window, int width, int height,
                           unsigned char** out, std::size_t* length) noexcept {
    if (out) *out = nullptr;
    if (length) *length = 0;
    if (!display || !window || !out || !length) return int(unsupported);
    try {
        ErrorTrap guard;
        Visual* visual = nullptr;
        auto pixels = capture(display, window, width, height, visual);
        *out = encode(std::move(pixels), *visual, *length).release();
        return 0;
    } catch (StatusCode error) {
        return int(error);
    } catch (...) {
        return int(nativeError);
    }
}

extern "C" void free_png(unsigned char* data) noexcept {
    delete[] data;
}
