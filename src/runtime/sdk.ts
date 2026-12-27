// Evaluated entirely in QuickJS. The only host functions remain private to this closure.
// The host must still treat all method names, identifiers and parameters as untrusted.
export const installSdk = String.raw`
(request, emit) => {
  "use strict";
  const { stringify, parse } = JSON;
  const { defineProperty } = Object;
  const root = globalThis;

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

  function windowHandle(appId, info) {
    const windowId = info.id;
    const send = (method, params) => call(method, { ...params, appId, windowId });
    let currentSnapshot, currentFrame, screenLabels;

    async function tree() {
      const result = await send("tree");
      currentSnapshot = result.snapshotId;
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
          toggle: () => action("toggle", snapshotId, e.id),
          select: () => action("select", snapshotId, e.id),
          setValue: value => action("setValue", snapshotId, e.id, value) };
      });
    }

    async function observe(method) {
      currentFrame = screenLabels = undefined;
      const result = await send(method);
      currentFrame = result.frameId;
      if (method === "readScreen") screenLabels = result.labels;
      return result;
    }

    const screenshot = () => observe("screenshot");
    const readScreen = () => observe("readScreen");

    function clickText(text) {
      if (!screenLabels) throw new Error("Read win.readScreen() first, then use an exact visible label");
      const clean = s => s.replace(/\s+/g, "");
      if (typeof text !== "string" || !clean(text)) throw new TypeError("Expected a non-empty label");
      const label = unique(screenLabels.filter(item => clean(item.text) === clean(text)), "screen label");
      return pointer("click", label.point);
    }

    function pointer(method, point, delta) {
      if (!currentFrame) throw new Error("Take win.screenshot() or win.readScreen() before using coordinates");
      if (!Array.isArray(point) && point && typeof point === "object") point = [point.x, point.y];
      if (!Array.isArray(point) || point.length !== 2 || !point.every(Number.isInteger))
        throw new TypeError("Expected [x, y] in integer window image pixels, not fractions or desktop coordinates");
      const frameId = currentFrame;
      screenLabels = undefined;
      return send(method, { x: point[0], y: point[1], frameId, delta });
    }

    return {
      ...info, tree, getAccessibilityTree: tree, findAll,
      find: async query => unique(await findAll(query), "element"),
      toggle: id => action("toggle", currentSnapshot, id),
      select: id => action("select", currentSnapshot, id),
      invoke: id => action("invoke", currentSnapshot, id),
      setValue: (id, value) => action("setValue", currentSnapshot, id, value),
      screenshot, getScreenshot: screenshot, readScreen, clickText,
      click: point => pointer("click", point),
      scroll: (point, delta) => pointer("scroll", point, delta),
      typeText: text => send("typeText", { text }),
      pressKey: (key, modifiers) => send("pressKey", { key, modifiers })
    };
  }

  const listApps = () => call("listApps", {});
  async function getApp(idOrName) {
    const apps = await listApps();
    const info = apps.find(a => a.id === idOrName) ??
      unique(apps.filter(a => a.name === idOrName), "app");
    const appId = info.id;
    let windows = [];
    async function getWindows() {
      const items = await call("getWindows", { appId });
      windows = items.map(item => windowHandle(appId, item));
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
  defineProperty(root, "cua", { value: Object.freeze({ listApps, getApp, getWindow }) });
  defineProperty(root, "inspect", { value: inspect });
  return (name, get, set) => defineProperty(root, name, { get, set, configurable: true });
}
`;
