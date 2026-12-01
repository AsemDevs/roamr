import type { Ctx } from "./context.js";

const codes = {
  bold: [1, 22],
  dim: [2, 22],
  red: [31, 39],
  green: [32, 39],
  yellow: [33, 39],
  cyan: [36, 39],
} as const;

export type Style = keyof typeof codes;

export function paint(ctx: Ctx, style: Style, text: string): string {
  if (!ctx.color) return text;
  const [open, close] = codes[style];
  return `\x1b[${open}m${text}\x1b[${close}m`;
}

export function line(ctx: Ctx, text = ""): void {
  ctx.stdout.write(`${text}\n`);
}

export function warnLine(ctx: Ctx, text: string): void {
  ctx.stderr.write(`roamr: ${text}\n`);
}

export function printJson(ctx: Ctx, value: unknown): void {
  ctx.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

/** Aligned `key  value` rows; plain mode keeps the same grammar without color. */
export function rows(ctx: Ctx, pairs: Array<[string, string]>, indent = "  "): void {
  const width = Math.max(0, ...pairs.map(([k]) => k.length));
  for (const [k, v] of pairs) line(ctx, `${indent}${paint(ctx, "dim", k.padEnd(width))}  ${v}`);
}

export type Level = "ok" | "warn" | "fail" | "info";

export function mark(ctx: Ctx, level: Level): string {
  if (ctx.mode !== "rich") return level.toUpperCase().padEnd(4);
  switch (level) {
    case "ok":
      return paint(ctx, "green", "✓");
    case "warn":
      return paint(ctx, "yellow", "!");
    case "fail":
      return paint(ctx, "red", "✗");
    case "info":
      return paint(ctx, "dim", "·");
  }
}

/** "5 min ago", "3 h ago", "4 days ago". */
export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** "1 prompt", "3 prompts". */
export function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}
