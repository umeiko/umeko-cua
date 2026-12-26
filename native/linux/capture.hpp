#pragma once

#include <X11/Xlib.h>
#include <cstddef>

// For the adapter's dedicated X11 connection. Returns 0 and an owned PNG on
// success, otherwise a StatusCode code and no data. Release with free_png.
extern "C" int capture_png(Display* display, unsigned long window, int width, int height,
                           unsigned char** out, std::size_t* length) noexcept;
extern "C" void free_png(unsigned char* data) noexcept;
