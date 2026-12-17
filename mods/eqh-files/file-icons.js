// Picks a file's or folder's icon from Better Icons, the way VS Code's Material Icon Theme does.
// Mods cannot import code from another mod, so this small lookup stays beside the file browser.
// The icon assets and the name-to-icon table remain owned by Better Icons.
import { appHome, readTextFile, watchFolder } from "herdr";

const PACK = "mods/better-icons";
let table = null;
const POLL_MS = 10000;
const RULE_PARTS = 2;

export async function loadFileIcons(reread = false) {
  if (!table || reread) table = await readTable();
  return table;
}

export function followFileIcons(view, cx) {
  view.fileIcons ??= null;
  const show = async (cx, reread) => {
    const next = await loadFileIcons(reread);
    if (next === view.fileIcons) return;
    view.fileIcons = next;
    cx.notify();
  };
  cx.spawn(async (cx) => {
    await show(cx, false);
    for (;;) {
      try {
        await watchFolder(`${appHome()}/${PACK}`);
      } catch {
        await new Promise((done) => cx.timer.after(POLL_MS, done));
      }
      await show(cx, true);
    }
  });
}

async function readTable() {
  try {
    const text = await readTextFile(`${appHome()}/${PACK}/icons.json`);
    const read = text ? JSON.parse(text) : null;
    return read?.file && read?.folder && read?.fileNames && read?.folderNames && read?.fileExtensions ? read : null;
  } catch {
    return null;
  }
}

export function isLight(background) {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})([0-9a-f]{2})?$/i.exec(background ?? "")?.[1];
  if (!hex) return false;
  const [r, g, b] = hex.length === 3 ? [...hex].map((c) => parseInt(c + c, 16)) : [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return 0.299 * r + 0.587 * g + 0.114 * b > 128;
}

export function fileIcon(table, path, { dir = false, open = false, light = false } = {}) {
  if (!table) return null;
  const parts = path.toLowerCase().replace(/\\/g, "/").split("/").filter(Boolean);
  const name = parts.at(-1) ?? "";
  const find = (kind, key) => (light && table.light?.[kind]?.[key]) || table[kind]?.[key];
  const names = dir ? "folderNames" : "fileNames";
  let icon;
  for (let i = Math.max(0, parts.length - RULE_PARTS); i < parts.length - 1 && !icon; i++)
    icon = find(names, parts.slice(i).join("/"));
  icon ??= find(names, name);
  for (let dot = name.indexOf("."); !dir && !icon && dot !== -1; dot = name.indexOf(".", dot + 1))
    icon = find("fileExtensions", name.slice(dot + 1));
  icon ??= dir ? table.folder : table.file;
  if (dir && open) icon = table.open?.[icon] ?? icon;
  return `${PACK}/icons/${icon}.svg`;
}
