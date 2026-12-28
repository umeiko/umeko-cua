import { test } from "node:test";
import assert from "node:assert/strict";
import { matchApp } from "../dist/app-match.js";

const app = (name, id = name) => ({ name, id });
const writer = app("LibreOffice Writer", "LibreOffice.Writer");
test("unique Writer query returns the original registered app", () => {
  const apps = [
    writer,
    app("LibreOffice Calc"),
    app("LibreOffice Writer Help"),
  ];
  for (const query of [
    "writer",
    " WriTer.EXE ",
    "ｗｒｉｔｅｒ",
    "swriter",
    "Libre Office – Writer",
  ])
    assert.equal(matchApp(query, apps).match, writer);
  assert.equal(
    matchApp("writer", [app("soffice", "C:\\Office\\soffice.bin")]).status,
    "not_found",
  );
});
test("packaged, localized and running app aliases", () => {
  for (const [query, target] of [
    ["notepad.exe", app("记事本")],
    ["記事本", app("Notepad")],
    ["计算器", app("Calculator")],
    ["Photos", app("照片", "Microsoft.WindowsPhotos_8wekyb3d8bbwe!App")],
    ["edge", app("msedge", "C:\\Apps\\msedge.exe")],
    ["VScode", app("Visual Studio Code")],
    ["ppt", app("PowerPoint")],
    ["foo", app("本地应用", "C:\\Tools\\foo.exe")],
    ["soffice.bin", app("soffice.bin", "C:\\Office\\soffice.bin")],
  ])
    assert.equal(matchApp(query, [target]).match, target, query);
});
test("titles, spelling suggestions and ambiguous components do not dispatch", () => {
  for (const [query, target] of [
    ["wrtier", writer],
    ["writ", writer],
    ["word", app("WordPad")],
    ["notepad", app("Notepad++")],
  ]) {
    const result = matchApp(query, [target]);
    assert.equal(result.status, "suggestions");
    assert.deepEqual(result.candidates, [target.name]);
    assert.equal(result.opened, false);
  }
  for (const apps of [
    [writer, app("Other Writer")],
    [writer, app(writer.name, "new-id")],
  ]) {
    assert.equal(matchApp("writer", apps).status, "ambiguous");
  }
});
test("auxiliary shortcuts cannot win even as the only match", () => {
  for (const label of [
    "Uninstall Writer",
    "卸载 Writer",
    "Writer 幫助",
    "Writer Maintenance",
    "Writer (故障排查模式)",
    "Writer Safe Mode",
    "Writer Help",
    "Repair Writer",
    "Writer ヘルプ",
    "Désinstaller Writer",
    "Writer Hilfe",
    "Writer Ayuda",
    "Удалить Writer",
  ]) {
    assert.equal(matchApp("writer", [app(label)]).status, "not_found", label);
    assert.equal(matchApp(label, [app(label)]).status, "not_found", label);
  }
  assert.equal(
    matchApp("writer", [app("Writer", "C:\\Office\\unins000.exe")]).status,
    "not_found",
  );
});
test("paths, URLs and control characters never become app names", () => {
  for (const query of [
    "C:\\writer.exe",
    "https://writer",
    "ｗｒｉｔｅｒ／",
    "wr\u200biter",
    "writer\n",
  ])
    assert.equal(matchApp(query, [writer]).status, "not_found");
});

test("a unique executable alias cannot disambiguate duplicate search labels", () => {
  assert.equal(
    matchApp("alpha.exe", [
      app("Writer", "alpha.exe"),
      app("Writer", "beta.exe"),
    ]).status,
    "ambiguous",
  );
  assert.equal(
    matchApp("writer", [app("Writer_Uninstall")]).status,
    "not_found",
  );
});
