// Match locally. Never send the catalog, a path or a guessed query to Search.
export type InstalledApp = { name: string; id: string };

const words = (name: string) =>
  name
    .normalize("NFKC")
    .trim()
    .replace(/\.exe$/i, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}+#]+/u)
    .filter(Boolean);
const key = (s: string) => words(s).join("");

// Only equivalent, complete names. Never infer a component from a shared
// host process (for example soffice.bin can also be Calc or Impress).
const equivalents = new Map<string, Set<string>>();
for (const group of [
  ["writer", "libreofficewriter", "swriter"],
  ["notepad", "记事本", "記事本"],
  ["calculator", "计算器", "計算機"],
  ["paint", "mspaint", "画图", "小畫家"],
  ["vscode", "visualstudiocode"],
  ["chrome", "googlechrome", "谷歌浏览器"],
  ["edge", "msedge", "microsoftedge"],
  ["word", "microsoftword", "winword"],
  ["powerpoint", "microsoftpowerpoint", "powerpnt", "ppt"],
]) {
  const names = new Set(group);
  for (const name of names) equivalents.set(name, names);
}

// AppsFolder also contains shortcuts to installers, documentation and tools.
// Inspect both the displayed name and the target basename, never parent dirs.
function auxiliary(label: string) {
  const text = label
    .normalize("NFKC")
    .replace(/_/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase();
  return (
    /卸载|卸載|移除|解除安裝|故障排查模式|安全模式|疑難排解模式|帮助|幫助|说明书|說明|修复|修復|维护|維護|安装|安裝|アンインストール|ヘルプ|削除|メンテナンス|제거|도움말|복구|удалени|удалить|справка|обслуживан/u.test(
      text,
    ) ||
    /\b(?:safe mode|troubleshoot\w*|uninst\w*|unins\d*|unwise|remove|maintenance\w*|repair|setup|install\w*|help|manual|documentation|deinstall\w*|hilfe|wartung|reparatur|désinstall\w*|aide|réparer|desinstal\w*|ayuda|mantenimiento|reparar|ajuda|manutenção|disinstall\w*|guida|manutenzione)\b/u.test(
      text,
    )
  );
}
function aliases({ name, id }: InstalledApp) {
  const names = new Set([name]);
  // Packaged apps often have a localized label and a stable English identity.
  const packaged = /^([^!\\/:]+)_[a-z0-9]{13}!/i.exec(id);
  if (packaged) {
    const primary = packaged[1].split(".").at(-1)!;
    names.add(primary);
    names.add(primary.replace(/^Windows(?=[A-Z])/, ""));
  } else if (/\.exe$/i.test(id)) {
    names.add(id.split(/[\\/]/).at(-1)!);
  }
  return [...names].filter(Boolean);
}

// Bounded edit distance is used for suggestions only, never for dispatch.
function nearby(a: string, b: string) {
  if (a.length < 3 || Math.abs(a.length - b.length) > 2) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++)
      row.push(
        Math.min(
          prev[j] + 1,
          row[j - 1] + 1,
          prev[j - 1] + Number(a[i - 1] !== b[j - 1]),
        ),
      );
    prev = row;
  }
  return prev[b.length] <= (a.length >= 5 ? 2 : 1);
}

export function matchApp(query: string, apps: InstalledApp[]) {
  const normalized = query.normalize("NFKC").trim().toLowerCase();
  const q = key(normalized);
  const matches: { app: InstalledApp; score: number }[] = [];
  if (q && !/[\\/:*?"<>|\p{Cc}\p{Cf}]/u.test(query.normalize("NFKC"))) {
    for (const app of apps) {
      const labels = aliases(app);
      if (labels.some(auxiliary) || auxiliary(app.id.split(/[\\/]/).at(-1)!))
        continue;
      let score =
        app.name.normalize("NFKC").trim().toLowerCase() === normalized ? 5 : 0;
      for (const alias of labels) {
        const tokens = words(alias);
        const compact = tokens.join("");
        if (compact === q) score = Math.max(score, 4);
        else if (
          equivalents.get(q)?.has(compact) ||
          (q.length >= 2 && !/^\d+$/.test(q) && tokens.includes(q))
        )
          score = Math.max(score, 3);
        else if (q.length >= 2 && compact.includes(q))
          score = Math.max(score, 2);
        else if (!score && [compact, ...tokens].some((t) => nearby(q, t)))
          score = 1;
      }
      if (score) matches.push({ app, score });
    }
  }
  matches.sort(
    (a, b) => b.score - a.score || a.app.name.localeCompare(b.app.name),
  );
  const best = matches[0];
  // Search receives only the label. Even a unique .exe alias cannot
  // disambiguate two shortcuts with the same display name.
  const tied =
    best &&
    (matches[1]?.score === best.score ||
      apps.some(
        (app) => app !== best.app && key(app.name) === key(best.app.name),
      ));
  // Weak substrings (e.g. Word in WordPad) and typos need clarification.
  if (best && !tied && best.score >= 3)
    return { match: best.app, status: "matched" as const };
  const candidates = [...new Set(matches.map((m) => m.app.name))].slice(0, 8);
  return {
    status: !best ? "not_found" : tied ? "ambiguous" : "suggestions",
    candidates,
    opened: false,
    hint: best
      ? "Nothing opened. Ask the user to choose. Calling openApp on candidates launches them."
      : "No installed app matched. Check its Start menu name. No input sent.",
  };
}
