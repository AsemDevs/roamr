import type { Ctx } from "../context.js";
import { line, paint, printJson } from "../output.js";
import { ME } from "../paths.js";
import { loadList } from "../profiles.js";
import { onboardingCommand } from "../shell.js";
import { enrolledAgentProfiles } from "./onboard.js";

interface Account {
  agent: string;
  name: string;
  command: string | null;
  desktop: string | null;
  excluded: boolean;
}

/** The `roamr init --profiles` command that adds a profile to the current list. */
export function includeCommand(included: readonly string[], name: string): string {
  return `roamr init --profiles ${[...included, name].join(",")}`;
}

/** Lists configured accounts without querying provider login state. */
export function accountsList(ctx: Ctx): number {
  const legacy = loadList(ctx);
  const accounts: Account[] = enrolledAgentProfiles(ctx)
    .map(p => ({ ...p, excluded: p.agent === "claude" && (legacy?.excluded.includes(p.name) ?? false) }));
  const recordedClaude = new Set(accounts.filter(p => p.agent === "claude").map(p => p.name));
  for (const name of legacy?.included ?? []) {
    if (recordedClaude.has(name)) continue;
    let command = null;
    if (name === ME) command = "claude";
    else if (onboardingCommand(ctx, "claude", name).alias) command = "claude-" + name;
    accounts.push({ agent: "claude", name, command, desktop: null, excluded: false });
  }
  accounts.sort((a, b) => a.agent.localeCompare(b.agent) || a.name.localeCompare(b.name));
  if (ctx.mode === "json") printJson(ctx, { accounts });
  else if (!accounts.length) line(ctx, "No configured accounts. Run roamr init to add one.");
  else {
    const anyExcluded = accounts.some(a => a.excluded);
    const header = ["Agent", "Profile", "CLI", "Desktop launcher", ...(anyExcluded ? ["Note"] : [])];
    const table = [header,
      ...accounts.map(a => [a.agent, a.name, a.command ?? "—", a.desktop ?? "—", ...(anyExcluded ? [a.excluded ? "excluded" : "—"] : [])])];
    const widths = header.map((_, i) => Math.max(...table.map(row => row[i]?.length ?? 0)));
    for (const [index, row] of table.entries()) {
      const text = row.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join("  ").trimEnd();
      line(ctx, index === 0 ? paint(ctx, "bold", text) : text);
    }
    for (const a of accounts.filter(a => a.excluded)) {
      line(ctx, paint(ctx, "dim", `${a.name} is excluded, so switch, carry and --from skip it. Add it with: ${includeCommand(legacy?.included ?? [], a.name)}`));
    }
  }
  return 0;
}
