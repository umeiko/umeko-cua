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
  // A numbered item belongs to its original snapshot. Never resolve a saved
  // label object via the same number on a different screen.
  const origins = new WeakMap();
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
    if (!items.length) throw new Error(description + " not found" +
      (description === "app" && uia ? ". getApp only selects a running app with a visible window. Use the exact ID from listApps after launching; the window owner can differ from the launcher." : ""));
    if (items.length !== 1) throw new Error("Ambiguous " + description + ": " + items.length + " matches");
    return items[0];
  }

  function pixelTools(send,state,name) {
    const controls = uia && name === "win";
    async function observe(method, params) {
      state.frame = state.labels = undefined;
      if (controls && method === "readScreen") state.snapshot = undefined;
      const result = await send(method, params);
      state.frame = result.frameId;
      if (method === "readScreen") {
        if (controls) {
          const {snapshotId, labels} = result;
          state.snapshot = snapshotId;
          state.labels = labels.map(label => {
            origins.set(label, {state,snapshotId,id:label.id});
            // Keep a private copy. Guest edits to returned labels must not
            // change the meaning of a subsequent click(number) or clickText.
            return {number:label.number,id:label.id,text:label.text,snapshotId};
          });
        } else state.labels = result.labels;
      }
      return result;
    }

    const readScreen = options => {
      if (!controls || options === undefined) return observe("readScreen");
      if (!options || typeof options !== "object" || Array.isArray(options))
        throw new TypeError("Use win.readScreen({region:{x,y,width,height},scale:2})");
      const {labels,scale,region,...other} = options;
      if (scale !== undefined && (!Number.isInteger(scale) || scale < 1 || scale > 4))
        throw new TypeError("Use an integer scale from 1 to 4");
      if (Object.keys(other).length) {
        if (region !== undefined) throw new TypeError("Specify region only once");
        return observe("readScreen", {region:other,scale});
      }
      return observe("readScreen", {region,scale});
    };
    const screenshot = options => {
      if (options === undefined) return observe("screenshot");
      if (!uia) throw new Error("Region capture requires Windows");
      if (controls && options?.labels === true) return readScreen(options);
      const region = options?.region ?? options;
      return observe("screenshot", {region});
    };

    function clickElement(value) {
      const origin = origins.get(value);
      if (origin && origin.state !== state) throw new Error("This control belongs to another window");
      let id = origin?.id ?? value?.id ?? value;
      const number = typeof value === "number" ? value :
        (typeof value === "string" && /^[1-9][0-9]{0,2}$/.test(value)) ? Number(value) :
        (!origin && value?.id === undefined ? value?.number : undefined);
      if (number !== undefined) {
        if (!state.labels) throw new Error("Read win.readScreen() before clicking a numbered control");
        id = unique(state.labels.filter(item => item.number === number), "numbered control").id;
      }
      const snapshotId = origin?.snapshotId ?? state.labels?.find(l => l.id === id)?.snapshotId ?? state.snapshot;
      if (typeof id !== "string" || !id) throw new TypeError("Use a control ID or a number from win.readScreen()");
      if (!snapshotId) throw new Error("Read win.tree() or win.readScreen() before clicking a control ID");
      return send("clickElement", {snapshotId,elementId:id});
    }

    function clickText(text) {
      if (!state.labels) throw new Error("Read " + name + ".readScreen() first, then use an exact visible label");
      const clean = s => s.replace(/\s+/g, "");
      if (typeof text !== "string" || !clean(text)) throw new TypeError("Expected a non-empty label");
      const label = unique(state.labels.filter(item => clean(item.text) === clean(text)), "screen label");
      return controls ? clickElement(label.id) : pointer("click", label.point);
    }

    function pointer(method, point, delta) {
      if (!uia && !state.frame) throw new Error("Take " + name + ".screenshot()" +
        (controls || vision ? " or " + name + ".readScreen()" : "") + " before using coordinates");
      const frameId = uia && point?.raw === true ? undefined : state.frame;
      if (!Array.isArray(point) && point && typeof point === "object") point = [point.x, point.y];
      if (!Array.isArray(point) || point.length !== 2 || !point.every(Number.isInteger))
        throw new TypeError("Expected [x, y] in integer " + (name === "win" ? "window" : "display") + " pixels, not fractions or desktop coordinates");
      state.labels = undefined;
      return send(method, { x: point[0], y: point[1], frameId, delta });
    }

    return {
      ...(vision || controls ? { readScreen, clickText } : {}),
      ...(controls ? { zoom: (region, scale=2) => {
        if (!region) throw new TypeError("Use win.zoom({x,y,width,height},scale)");
        // Labels and native pixel checks use integral scale factors. Pick the
        // next supported level for a fractional zoom request. The returned
        // dimensions and scale describe the actual image used for input.
        return readScreen({region,scale: Number.isFinite(scale) && scale >= 1 ? Math.ceil(scale) : scale});
      } } : {}),
      screenshot, getScreenshot: screenshot,
      ...(uia && name === "screen" ? {
        taskbar: async () => (await observe("screenshot", {taskbar:true})).buttons,
      } : {}),
      click: async (point, options) => {
        const byControl = controls && (typeof point === "number" || typeof point === "string" ||
          (point && typeof point === "object" && ("id" in point || "number" in point)));
        const result = byControl ? await clickElement(point) : await pointer("click", point);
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

  function keyArgs(key, modifiers) {
    if (uia && typeof key === "string") {
      const chord = key.split("+");
      if (!modifiers?.length && chord.length>1 && chord.every(Boolean)) {
        key = chord.pop();
        modifiers = chord;
      }
      if (/^(left|right|up|down)$/i.test(key)) key = "Arrow" + key;
      const aliases = {return:"Enter",esc:"Escape",del:"Delete",pgup:"PageUp",pgdn:"PageDown"};
      const alias = key.toLowerCase();
      if (Object.hasOwn(aliases,alias)) key = aliases[alias];
    }
    return {key,modifiers};
  }

  function windowHandle(appId, info, state) {
    const windowId = info.id;
    const send = (method, params) => {
      if (uia && method !== "tree") state.labels = undefined;
      return call(method, { ...params, appId, windowId });
    };
    const pixel = pixels ? pixelTools(send,state,"win") : {};

    async function tree() {
      const result = await send("tree");
      state.snapshot = result.snapshotId;
      if (uia) {
        // Keep the structured tree and its metadata on the wire. Common JS
        // array queries can run directly on this local observation too.
        for (const e of result.elements) {
          origins.set(e, {state,snapshotId:state.snapshot,id:e.id});
          defineProperty(e,"text",{get:()=>e.name});
        }
        for (const key of ["find","filter","map","some"])
          defineProperty(result,key,{value: fn => result.elements[key](fn)});
      }
      return result;
    }

    function action(method, snapshotId, elementId, value) {
      if (!snapshotId) throw new Error("Read win.tree()" + (uia ? " or win.readScreen()" : "") + " before acting on an element ID");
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
        const item = { ...e, invoke, click: invoke,
          ...(uia ? {
            choose: value => action("choose", snapshotId, e.id, value),
            toggle: () => action("toggle", snapshotId, e.id),
            select: () => action("select", snapshotId, e.id)
          } : {}),
          setValue: value => action("setValue", snapshotId, e.id, value) };
        if (uia) {
          origins.set(item,{state,snapshotId,id:e.id});
          item.click = options => pixel.click(item,options);
        }
        return item;
      });
    }

    // A UI change invalidates element IDs. Resolve each field again by its
    // exact accessible name, including for verification after the change.
    async function field(role, name) {
      if (typeof name !== "string" || !name.trim()) throw new TypeError("Use a non-empty control name");
      const matches = await findAll({name,role});
      const item = unique(matches, role + " " + name);
      if (!item.enabled || item.password) throw new Error("Disabled or protected: " + name);
      return item;
    }
    async function fill(fields) {
      if (!fields || typeof fields !== "object" || Array.isArray(fields))
        throw new TypeError("Use win.fill({fieldName: text})");
      const entries = Object.entries(fields);
      if (!entries.length || entries.length > 16 ||
          entries.some(([k,v]) => !k.trim() || typeof v !== "string"))
        throw new TypeError("Use 1–16 exact Edit names and string values");
      const updated = [];
      for (const [name,value] of entries) {
        try {
          let item = await field("Edit",name);
          if (item.value !== value || item.valueTruncated) {
            await item.setValue(value);
            item = await field("Edit",name);
          }
          if (item.value !== undefined && !item.valueTruncated && item.value !== value)
            throw new Error("Field value differs after writing");
          updated.push({name,verified:item.value === value && !item.valueTruncated});
        } catch (e) {
          throw new Error("Stopped at " + name + ". Verify prior fields before continuing. " + e.message);
        }
      }
      return updated;
    }
    async function setChecked(name, checked) {
      if (typeof checked !== "boolean") throw new TypeError("Use true or false");
      let item = await field("CheckBox",name);
      const expected = checked ? "on" : "off";
      if (item.toggleState === expected) return expected;
      if (item.toggleState !== "on" && item.toggleState !== "off")
        throw new Error("Check box state is unclear. Inspect before acting.");
      await item.toggle();
      item = await field("CheckBox",name);
      if (item.toggleState !== expected) throw new Error("Check box change not confirmed. Verify before retrying.");
      return item.toggleState;
    }
    async function choose(name, value) {
      const item = await field("ComboBox",name);
      if (item.value !== value || item.valueTruncated) await item.choose(value);
      const current = await field("ComboBox",name);
      if (current.value !== undefined && current.value !== value)
        throw new Error("Selection did not match. Inspect the drop-down before continuing.");
      return {value:current.value, verified:current.value === value};
    }
    return {
      ...info, tree, getAccessibilityTree: tree, findAll,
      find: async query => unique(await findAll(query), "element"),
      ...(uia ? {
        fill, setChecked, choose,
        toggle: id => action("toggle", state.snapshot, id),
        select: id => action("select", state.snapshot, id)
      } : {}),
      invoke: id => action("invoke", state.snapshot, id),
      setValue: (id, value) => action("setValue", state.snapshot, id, value),
      ...(mac || (displays && pixels) ? { focus: () => send("focus") } : {}),
      ...pixel,
      ...(uia ? { getZoom: pixel.zoom } : {}),
      typeText: text => send("typeText", { text }),
      ...(platform !== "linux" ? {
        pressKey: (key, modifiers) => send("pressKey", keyArgs(key, modifiers))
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
  const displayStates = new Map();
  async function getDisplay(id) {
    const items = await listDisplays();
    const item = unique(items.filter(d => id === undefined ? d.primary : d.id === id), "display");
    const displayId = item.id;
    for (const key of displayStates.keys())
      if (!items.some(d => d.id === key)) displayStates.delete(key);
    if (!displayStates.has(displayId)) displayStates.set(displayId,{});
    const send = (method, params) => call(routes[method],{...params,displayId});
    const state = displayStates.get(displayId);
    function keyInput(method, args) {
      if (!uia && !state.frame) throw new Error("Inspect screen.screenshot() before keyboard input");
      return send(method, uia ? args : {...args,frameId: state.frame});
    }
    return { ...item, ...pixelTools(send,state,"screen"),
      ...(!mac ? {
        typeText: text => keyInput("typeText",{text}),
        pressKey: (key,modifiers) => keyInput("pressKey",keyArgs(key,modifiers))
      } : {})
    };
  }

  const wait = ms => call("wait", { ms });
  const listApps = () => call("listApps", {});
  function resolveRunning(apps,idOrName) {
    return apps.find(a => a.id === idOrName) ??
      unique(apps.filter(a => a.name === idOrName), "app");
  }
  async function getApp(idOrName) {
    const info = uia && displays ? await call("runningApp", {name:idOrName}) :
      resolveRunning(await listApps(),idOrName);
    const appId = info.id;
    let windows = [];
    async function getWindows() {
      let items = await call("getWindows", { appId });
      if (uia && info.officeComponent) {
        const suffix = "libreoffice " + info.officeComponent;
        items = items.filter(w => w.title.trim().toLowerCase().endsWith(" " + suffix));
        if (!items.length) throw new Error("No matching " + suffix + " document window. Check the requested component.");
      }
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
    async function getWindow(id = info.windowId) {
      // The host can issue new opaque IDs each time windows are enumerated.
      if (id === undefined) return unique(await getWindows(), "window");
      const known = windows.find(w => w.id === id);
      return known ?? unique((await getWindows()).filter(w => w.id === id), "window");
    }
    return { ...info, getWindows, getWindow };
  }

  const getWindow = async name => (await getApp(name)).getWindow();
  const getWindows = async name => {
    if (typeof name !== "string" || !name.trim())
      throw new Error("Choose an app with cua.listApps(), then use cua.getWindows(appName) or app.getWindows().");
    return (await getApp(name)).getWindows();
  };
  const openApp = async name => {
    const result = await call("openApp", {name:typeof name === "string" ? name : name?.name});
    if (!result.opened) return result;
    // Preserve a compact printable result, but also let callers continue on
    // this app as they would after getApp. Resolve a live window only on use.
    const {appId,windowId,...summary} = result;
    const live = () => getApp(appId);
    return { ...summary,
      getWindows: async () => (await live()).getWindows(),
      getWindow: async (id = windowId) => (await live()).getWindow(id) };
  };
  defineProperty(root, "cua", { value: Object.freeze({ listApps, getApp, getWindow, wait, ...(uia ? {getWindows} : {}), ...(uia && displays ? {openApp} : {}), ...(pixels && displays ? {listDisplays, getDisplay} : {}) }) });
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
