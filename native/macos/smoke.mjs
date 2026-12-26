// Read-only unless the explicit test fixture is started separately by the user.
import assert from "node:assert/strict";
import { Native } from "../../dist/native.js";
const native = new Native();
const signal = AbortSignal.timeout(12_000);
try {
  const apps = await native.request("listApps", {}, signal);
  assert.ok(Array.isArray(apps));
  if (!process.argv[2]) {
    console.log(
      "PASS enumeration protocol. Pass an exact fixture name to exercise Accessibility.",
    );
  } else {
    const matches = apps.filter((app) => app.name === process.argv[2]);
    assert.equal(
      matches.length,
      1,
      "One running app must match the given name",
    );
    const appId = matches[0].id;
    const windows = await native.request("getWindows", { appId }, signal);
    assert.equal(windows.length, 1, "Use an isolated app with one test window");
    const target = { appId, windowId: windows[0].id };
    const first = await native.request("tree", target, signal);
    assert.ok(first.elements.length > 0);
    const next = await native.request("tree", target, signal);
    assert.notEqual(first.snapshotId, next.snapshotId);
    assert.ok(next.elements.length > 0);
    console.log(
      "PASS accessibility tree and snapshot rotation",
      next.elements.length,
    );
  }
} finally {
  native.close();
}
