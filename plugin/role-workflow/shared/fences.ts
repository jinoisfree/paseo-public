/**
 * Yields lines outside fenced blocks with their original offsets. Fences open only at the start of a
 * line, as in Markdown: three backticks in the middle of prose must not hide the lines after
 * them. A fence closes on a line of the same character at least as long; an unclosed fence
 * runs to the end, as it renders.
 */
export function* proseLines(text: string, mode: "display" | "protocol") {
  let fence: { char: string; size: number } | null = null;
  let offset = 0;
  for (const raw of text.split("\n")) {
    const start = offset;
    offset += raw.length + 1;
    // Protocol consumers historically match and keep the literal CR before LF.
    const line = mode === "display" && raw.endsWith("\r") && offset <= text.length ? raw.slice(0, -1) : raw;
    if (fence) {
      const close = /^[ \t]*(`{3,}|~{3,})[ \t]*\r?$/.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.size) fence = null;
      continue;
    }
    const open = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
    // A backtick fence's info string cannot contain a backtick; such a line is inline code.
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
      fence = { char: open[1][0], size: open[1].length };
      continue;
    }
    yield { line, start };
  }
}

export function stripFences(text: string): string {
  const kept: string[] = [];
  for (const { line } of proseLines(text, "protocol")) kept.push(line);
  return kept.join("\n");
}
