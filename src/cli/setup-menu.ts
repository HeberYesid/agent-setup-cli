import { createStyle } from "./presentation.js";
import type { Screen } from "./wizard.js";
export interface Row {
  label: string;
  detail?: string;
  json?: string;
  group?: string;
  incompatible?: boolean;
  shortcut?: string;
}
export const clean = (s: string) => s.replace(/[\p{Cc}\p{Cf}]/gu, " ");
const fit = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
export async function menu(
  screen: Screen,
  style: ReturnType<typeof createStyle>,
  heading: string,
  rows: Row[],
  initial?: boolean[],
  hint = "",
  back?: (selected: number[]) => void,
  step = 0,
  returnOnLeft = false,
) {
  const multi = initial !== undefined,
    selected = new Set<number>();
  initial?.forEach((v, i) => {
    if (v) selected.add(i);
  });
  const groups = [...new Set(rows.map((r) => r.group).filter((g): g is string => !!g))];
  const catalog = groups.length > 0;
  let group = 0,
    cursor = 0,
    compatible = rows.some((r) => !r.incompatible),
    query = "",
    typing = false,
    help = false,
    details = false,
    raw = false,
    offset = 0,
    max = 0,
    empty = false;
  const list = () =>
    rows
      .map((_, i) => i)
      .filter((i) => {
        const r = rows[i]!;
        return (
          !catalog ||
          ((!compatible || !r.incompatible || selected.has(i)) &&
            (query ? r.label.toLowerCase().includes(query) : r.group === groups[group]))
        );
      });
  const count = (g: string) => rows.filter((r, i) => r.group === g && (!compatible || !r.incompatible || selected.has(i))).length;
  const chosen = (g: string) => [...selected].filter((i) => rows[i]?.group === g).length;
  await screen.menu(
    (height, columns) => {
      const width = Math.max(6, columns - 3);
      const ids = list(),
        focus = rows[ids[cursor] ?? -1],
        wide = catalog && width >= 64 && height >= 12;
      const lines: string[] = [];
      const rail = (text: string) => style.cyan("│  ") + text;
      const end = (text: string) => style.cyan("└  ") + fit(text, width);
      if (step && height >= 10)
        lines.push(
          style.cyan("┌  ") +
            (width >= 46
              ? ["Project", "Agents", "Setup", "Review"]
                  .map((name, i) => (i + 1 === step ? style.cyan(name) : i < step ? style.green("✓ " + name) : style.dim(name)))
                  .join(style.dim("  ›  "))
              : style.dim("Step " + step + "/4")),
        );
      const badge = multi ? "  ·  " + selected.size + " selected" : "";
      lines.push(style.cyan("◆  ") + style.bold(fit(clean(heading), Math.max(5, width - badge.length))) + style.cyan(badge));
      const wrap = (s: string) => {
        let rest = clean(s);
        const parts: string[] = [];
        while (rest.length > width) {
          const space = rest.lastIndexOf(" ", width);
          const at = space > width / 2 ? space : width;
          parts.push(rest.slice(0, at));
          rest = rest.slice(at).trimStart();
        }
        return [...parts, rest];
      };
      if (help || details) {
        const body = help
          ? [
              "↑↓  Move",
              "Enter  Continue",
              "Esc  Close panel or cancel setup",
              ...(back ? ["←  Back"] : []),
              ...(multi ? ["Space  Toggle", "A  Toggle visible items"] : []),
              ...(catalog ? ["Tab  Next category", "F  Compatible / all", "/  Search across categories", "Backspace  Reset search"] : []),
              "D  Details",
              ...(focus?.json ? ["J  JSON preview"] : []),
            ]
          : [focus?.label ?? "", ...(raw ? (focus?.json ?? "") : (focus?.detail ?? "")).split("\n"), ...hint.split("\n")];
        const chunks = body.flatMap(wrap),
          size = Math.max(1, height - lines.length - 1);
        max = Math.max(0, chunks.length - size);
        offset = Math.min(offset, max);
        return [
          ...lines,
          ...chunks.slice(offset, offset + size).map(rail),
          end("↑↓ Scroll  " + (help ? "?" : "D") + " Back" + (details && focus?.json ? (raw ? "  J Summary" : "  J JSON") : "")),
        ];
      }
      const notes = (empty ? ["Space to select · Esc to cancel"] : hint.split("\n").filter(Boolean)).flatMap(wrap);
      const limit = Math.max(0, height - lines.length - (catalog ? 3 : 2)),
        overflow = notes.length > limit;
      if (overflow && limit) notes.splice(limit - 1, Infinity, "D  Read full details");
      for (const note of notes.slice(0, limit)) lines.push(rail(empty ? style.yellow(note) : note));
      if (catalog)
        lines.push(
          rail(
            style.dim(
              fit(
                (typing || query
                  ? "/ " + query + (typing ? "_" : "")
                  : wide
                    ? "Category               " + groups[group]
                    : groups[group] + "  " + chosen(groups[group]!) + "/" + count(groups[group]!)) +
                  (compatible ? " · Compatible" : " · All"),
                width,
              ),
            ),
          ),
        );
      const room = Math.max(1, height - lines.length - (focus?.detail ? 2 : 1)),
        start = Math.max(0, Math.min(cursor - Math.floor(room / 2), ids.length - room));
      const visible = ids.slice(start, start + room);
      for (let k = 0; k < Math.min(room, Math.max(1, visible.length, wide ? groups.length : 0)); k++) {
        let side = "";
        if (wide) {
          const g = groups[k],
            current = group === k && !query;
          const label = g ? (current ? "● " : "  ") + g.padEnd(11) + (chosen(g) + "/" + count(g)).padEnd(8) : " ".repeat(21);
          side = (current ? style.cyan(label) : label) + style.dim("│ ");
        }
        const i = visible[k];
        if (i === undefined) {
          lines.push(rail(side + (!ids.length && !k ? (query ? "No matches · Esc Clear" : "No matches · F Show all") : "")));
          continue;
        }
        const item = rows[i]!,
          active = start + k === cursor;
        const label = fit(
          (active ? "❯ " : "  ") + (multi ? (selected.has(i) ? "■ " : "□ ") : "") + (item.incompatible ? "! " : "") + clean(item.label),
          Math.max(5, width - (wide ? 23 : 0)),
        );
        lines.push(
          rail(
            side +
              (active
                ? style.cyan(style.bold(label))
                : item.incompatible
                  ? style.yellow(label)
                  : selected.has(i)
                    ? style.green(label)
                    : label),
          ),
        );
      }
      if (focus?.detail && height > lines.length + 1) {
        const first = focus.detail.split("\n")[0]!;
        if (!hint.includes(first)) lines.push(rail(style.dim(fit(clean(first), width))));
      }
      const detailsKey = focus?.detail?.includes("\n") || focus?.json || overflow ? "  D Details" : "";
      const keys = typing
        ? "↑↓ Results  Esc Clear"
        : width < 48
          ? (multi ? "Space  " : "↑↓  ") + "Enter  " + (catalog ? "Tab / " : "") + (back ? "← " : "") + "? Help"
          : (multi ? "Space Select" : "↑↓ Move") +
            (catalog ? "  Tab Group  / Find" : "") +
            (returnOnLeft ? "  Enter Back" : "  Enter Next") +
            (back ? "  ← Back" : "") +
            "  ? Help";
      return [...lines, end(keys + detailsKey)];
    },
    (key) => {
      const ids = list(),
        index = ids[cursor];
      empty = false;
      if (help || details) {
        if (key === "j" && details && rows[index ?? -1]?.json) {
          raw = !raw;
          offset = 0;
          return false;
        }
        if (["escape", "left", "d", "?", "return"].includes(key)) {
          help = details = raw = false;
          offset = 0;
        } else offset = Math.min(max, Math.max(0, offset + (key === "down" ? 1 : key === "up" ? -1 : 0)));
        return false;
      }
      if (key === "escape") {
        if (!typing && !query) throw Error("Cancelled");
        query = "";
        typing = false;
        cursor = 0;
        return false;
      }
      if (typing && (key === "up" || key === "down")) {
        typing = false;
        cursor = key === "up" ? Math.max(0, ids.length - 1) : 0;
        return false;
      }
      if (typing) {
        if (key === "return") typing = false;
        else if (key === "backspace") query = query.slice(0, -1);
        else if (key === "space") query += " ";
        else if (key.length === 1) query += key.toLowerCase();
        cursor = 0;
        return false;
      }
      const shortcut = rows.findIndex((r) => r.shortcut === key);
      if (shortcut >= 0) {
        selected.add(shortcut);
        return true;
      }
      if (key === "?") {
        help = true;
        return false;
      }
      if (key === "d" && index !== undefined) {
        details = true;
        return false;
      }
      if (key === "left" && returnOnLeft) return true;
      if (key === "left" && back) {
        back([...selected]);
        return false;
      }
      if (catalog && key === "/") {
        typing = true;
        query = "";
        cursor = 0;
        return false;
      }
      if (catalog && (key === "tab" || key === "f" || key === "backspace")) {
        if (key === "tab") group = (group + 1) % groups.length;
        if (key === "f") compatible = !compatible;
        query = "";
        cursor = 0;
        return false;
      }
      if (key === "return" && multi) {
        empty = !selected.size;
        return !empty;
      }
      if (index === undefined) return false;
      if (key === "up" || key === "down") cursor = (cursor + (key === "up" ? -1 : 1) + ids.length) % ids.length;
      if (multi && (key === "space" || key === "a")) {
        const targets = key === "a" ? ids : [index],
          remove = targets.every((i) => selected.has(i));
        for (const i of targets)
          if (remove) selected.delete(i);
          else selected.add(i);
        cursor = Math.min(cursor, Math.max(0, list().length - 1));
      }
      if (key !== "return") return false;
      selected.add(index);
      return true;
    },
  );
  return [...selected].sort((a, b) => a - b);
}
