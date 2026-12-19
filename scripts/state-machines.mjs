// The Markdown tables are the source of truth for both humans and tools.
import { readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const rows = [];
for (const area of ["desktop", "gateway", "cli", "site"]) {
  const doc = `docs/state-machines/${area}.md`;
  const file = resolve(root, doc);
  const text = readFileSync(file, "utf8");
  const refs = new Map([...text.matchAll(/^\[([^\]]+)\]:\s+(\S+)/gm)].map(([, id, url]) => [id, url]));
  let section;
  let columns;
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (line.startsWith("## ")) section = line.slice(3);
    if (!line.startsWith("|")) { columns = undefined; continue; }
    const cells = line.slice(1, -1).split("|").map(cell => cell.trim());
    if (columns === undefined) {
      columns = cells[0].endsWith("與來源") ? cells.length : 0;
      continue;
    }
    if (!columns) continue;
    if (cells[0].startsWith("---")) continue;
    const location = `${doc}#L${index + 1}`;
    if (!line.endsWith("|") || cells.length !== columns || cells.some(c => !c)) throw Error(`Invalid table at ${location}`);
    const sources = [];
    const plain = cells.map(cell => cell.replace(/\[([^\]]+)\](?:\(([^)]+)\)|\[([^\]]+)\])/g, (_, label, url, ref) => {
      const href = url ?? refs.get(ref);
      if (!href) throw Error(`Missing reference at ${location}`);
      const target = resolve(dirname(file), href.split("#")[0]);
      if (!statSync(target, { throwIfNoEntry: false })?.isFile()) throw Error(`Broken source at ${location}: ${href}`);
      sources.push(relative(root, target).replaceAll("\\", "/"));
      return label;
    }));
    const [prefix, ...name] = plain[0].split(/(?: · | )/);
    const kind = { 隱: "implicit", 隱式: "implicit", 明: "explicit", 顯式: "explicit", "明＋隱": "mixed", 提示: "prompt" }[prefix];
    if (!kind || !sources.length) throw Error(`Missing classification or source at ${location}`);
    rows.push({ area, section, kind, name: name.join(" "), sources, location,
      transitions: plain.slice(1, -2).join(" → "), recovery: plain.at(-2), constraint: plain.at(-1) });
  }
  if (!rows.some(row => row.area === area)) throw Error(`No state machines in ${doc}`);
}
console.log(JSON.stringify(rows, null, 2));
