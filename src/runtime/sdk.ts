// Evaluated entirely in QuickJS. The only host functions remain private to this closure.
// The host must still treat all method names, identifiers and parameters as untrusted.
export const installSdk = String.raw`
(request, emit, platform, displays) => {
  "use strict";
  const { stringify, parse } = JSON;
  const { defineProperty } = Object;
  const root = globalThis;
  const uia = platform === "win32";
  const vision = platform === "darwin";
  const mac = vision || platform === "mac-ax";
  // Share the last tokens (never image bytes) across repeated getApp calls.
  const observed = new Map();
  const pixels = vision || uia || platform === "x11";

  function inspect(...values) {
    const json = stringify(values);
    if (json.length > 16 * 1024 * 1024) throw new Error("inspect output too large");
    emit(json);
  }

  async function call(method, params) {
    const json = stringify(params);
    if (json.length > 128 * 1024) throw new Error("CUA request too large");
    return parse(await request(method, json));
  }

  function unique(items, description) {
    if (!items.length) throw new Error(description + " not found");
    if (items.length !== 1) throw new Error("Ambiguous " + description + ": " + items.length + " matches");
    return items[0];
  }

  function pixelTools(send,state,name) {
    async function observe(method, params) {
      state.frame = state.labels = undefined;
      const result = await send(method, params);
      state.frame = result.frameId;
      if (method === "readScreen") state.labels = result.labels;
      return result;
    }

    const screenshot = options => {
      if (options === undefined) return observe("screenshot");
      if (!uia || name !== "win") throw new Error("Window region capture requires Windows");
      const region = options?.region ?? options;
      return observe("screenshot", {region});
    };
    const readScreen = () => observe("readScreen");

    function clickText(text) {
      if (!state.labels) throw new Error("Read " + name + ".readScreen() first, then use an exact visible label");
      const clean = s => s.replace(/\s+/g, "");
      if (typeof text !== "string" || !clean(text)) throw new TypeError("Expected a non-empty label");
      const label = unique(state.labels.filter(item => clean(item.text) === clean(text)), "screen label");
      return pointer("click", label.point);
    }

    function pointer(method, point, delta) {
      if (!state.frame) throw new Error("Take " + name + ".screenshot() or " + name + ".readScreen() before using coordinates");
      if (!Array.isArray(point) && point && typeof point === "object") point = [point.x, point.y];
      if (!Array.isArray(point) || point.length !== 2 || !point.every(Number.isInteger))
        throw new TypeError("Use win.invoke(id) for a control ID. Expected [x, y] in integer " + (name === "win" ? "window" : "display") + " image pixels, not fractions or desktop coordinates");
      const frameId = state.frame;
      state.labels = undefined;
      return send(method, { x: point[0], y: point[1], frameId, delta });
    }

    return {
      ...(vision ? { readScreen, clickText } : {}),
      screenshot, getScreenshot: screenshot,
      click: async (point, options) => {
        const result = await pointer("click", point);
        if (options?.thenCapture !== true && point?.thenCapture !== true) return result;
        // The input has already been dispatched. Never encourage replay on a failed capture.
        try {
          await call("wait", {ms:180});
          return await screenshot();
        } catch (e) {
          throw new Error("Click dispatched. Inspect again, do not click again. " + e.message);
        }
      },
      scroll: (point, delta) => pointer("scroll", point, delta)
    };
  }

  function windowHandle(appId, info, state) {
    const windowId = info.id;
    const send = (method, params) => call(method, { ...params, appId, windowId });

    async function tree() {
      const result = await send("tree");
      state.snapshot = result.snapshotId;
      return result;
    }

    function action(method, snapshotId, elementId, value) {
      if (!snapshotId) throw new Error("Read win.tree() before acting on an element ID");
      return send(method, { snapshotId, elementId, value });
    }

    async function findAll(query) {
      if (!query || typeof query !== "object" ||
          (query.name === undefined && query.role === undefined) ||
          Object.keys(query).some(k => k !== "name" && k !== "role") ||
          Object.values(query).some(v => typeof v !== "string")) {
        throw new TypeError("Specify an exact name and/or role");
      }
      const { name, role } = query;
      const { snapshotId, elements } = await tree();
      return elements.filter(e => (name === undefined || e.name === name) &&
          (role === undefined || e.role === role)).map(e => {
        // Always act against the originating snapshot, even after another tree() call.
        const invoke = () => action("invoke", snapshotId, e.id);
        return { ...e, invoke, click: invoke,
          ...(uia ? {
            toggle: () => action("toggle", snapshotId, e.id),
            select: () => action("select", snapshotId, e.id)
          } : {}),
          setValue: value => action("setValue", snapshotId, e.id, value) };
      });
    }

    return {
      ...info, tree, getAccessibilityTree: tree, findAll,
      find: async query => unique(await findAll(query), "element"),
      ...(uia ? {
        toggle: id => action("toggle", state.snapshot, id),
        select: id => action("select", state.snapshot, id)
      } : {}),
      invoke: id => action("invoke", state.snapshot, id),
      setValue: (id, value) => action("setValue", state.snapshot, id, value),
      ...(mac || (displays && pixels) ? { focus: () => send("focus") } : {}),
      ...(pixels ? pixelTools(send,state,"win") : {}),
      typeText: text => send("typeText", { text }),
      ...(platform !== "linux" ? {
        pressKey: (key, modifiers) => send("pressKey", { key, modifiers })
      } : {})
    };
  }

  // Display metadata describes the tool's actual wire size. No pixels are
  // required to answer a dimensions-only question.
  const listDisplays = async () => (await call("listDisplays",{})).map(item => ({
    ...item, screenshotSize: { width: item.width, height: item.height }
  }));
  const routes = { screenshot:"displayScreenshot", readScreen:"displayReadScreen",
    click:"displayClick", scroll:"displayScroll", typeText:"displayTypeText", pressKey:"displayPressKey" };
  let lastDisplay;
  async function getDisplay(id) {
    const items = await listDisplays();
    const item = unique(items.filter(d => id === undefined ? d.primary : d.id === id), "display");
    const displayId = item.id;
    if (lastDisplay?.id !== displayId) lastDisplay = {id:displayId};
    const send = (method, params) => call(routes[method],{...params,displayId});
    const state = lastDisplay;
    function keyInput(method, args) {
      if (!state.frame) throw new Error("Inspect screen.screenshot() before keyboard input");
      return send(method, {...args,frameId: state.frame});
    }
    return { ...item, ...pixelTools(send,state,"screen"),
      ...(!mac ? {
        typeText: text => keyInput("typeText",{text}),
        pressKey: (key,modifiers) => keyInput("pressKey",{key,modifiers})
      } : {})
    };
  }

  const wait = ms => call("wait", { ms });
  const listApps = () => call("listApps", {});
  async function getApp(idOrName) {
    const apps = await listApps();
    const info = apps.find(a => a.id === idOrName) ??
      unique(apps.filter(a => a.name === idOrName), "app");
    const appId = info.id;
    let windows = [];
    async function getWindows() {
      const items = await call("getWindows", { appId });
      const previous = observed.get(appId);
      const next = new Map();
      windows = items.map(item => {
        const state = previous?.get(item.id) ?? {};
        next.set(item.id, state);
        return windowHandle(appId, item, state);
      });
      if (mac || uia) {
        observed.delete(appId);
        if (observed.size >= 16) observed.delete(observed.keys().next().value);
        observed.set(appId, next);
      }
      return windows.slice();
    }
    async function getWindow(id) {
      // The host can issue new opaque IDs each time windows are enumerated.
      if (id === undefined) return unique(await getWindows(), "window");
      const known = windows.find(w => w.id === id);
      return known ?? unique((await getWindows()).filter(w => w.id === id), "window");
    }
    return { ...info, getWindows, getWindow };
  }

  const getWindow = async name => (await getApp(name)).getWindow();
  defineProperty(root, "cua", { value: Object.freeze({ listApps, getApp, getWindow, wait, ...(pixels && displays ? {listDisplays, getDisplay} : {}) }) });
  defineProperty(root, "inspect", { value: inspect });
  // Alias for models that emit PNGs via image(shot) or image(dataUrl).
  // Accept in-memory PNGs only, never paths or network URLs.
  defineProperty(root, "image", { configurable: true, value: value => {
    const prefix = "data:image/png;base64,";
    const shot = typeof value === "string" && value.startsWith(prefix)
      ? { mimeType: "image/png", data:value.slice(prefix.length) } : value;
    if (shot?.mimeType !== "image/png" || typeof shot.data !== "string" ||
        !shot.data.startsWith("iVBORw0KGgo") || !/^[A-Za-z0-9+/]+={0,2}$/.test(shot.data))
      throw new TypeError("Use image(await win.screenshot()) or a PNG data URL");
    inspect(shot);
  }});
  // Keep common JS diagnostics in the same bounded tool result. Never write
  // to the host's stdout, which carries the line-delimited transport.
  defineProperty(root, "console", { value: Object.freeze({
    log: inspect, info: inspect, warn: inspect, error: inspect, debug: inspect
  }) });
  return (name, get, set) => defineProperty(root, name, { get, set, configurable: true });
}
`;
