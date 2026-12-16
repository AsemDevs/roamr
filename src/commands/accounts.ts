import type { Ctx } from "../context.js";
import { line, paint, printJson } from "../output.js";
import { findProfileFolders } from "../discovery.js";
import { claudeAdapter } from "../onboard-claude.js";
import { codexAdapter } from "../onboard-codex.js";
import { ME, shortPath } from "../paths.js";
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

interface Discovered {
  agent: string;
  name: string;
  folder: string;
  /** The command that brings the profile under roamr, or null when there is none. */
  adopt: string | null;
  /** The profile this folder is a link to, when it is not a profile of its own. */
  linkOf: string | null;
}

/** Profile folders on disk that roamr does not manage; reads folder names only. */
function discoveredProfiles(ctx: Ctx, managed: ReadonlyMap<string, ReadonlySet<string>>, included: readonly string[]): Discovered[] {
  const out: Discovered[] = [];
  for (const [agent, adapter] of [["claude", claudeAdapter], ["codex", codexAdapter]] as const) {
    const known = managed.get(agent) ?? new Set<string>();
    const { found } = findProfileFolders(ctx.home, agent, name => adapter.validateName(name));
    for (const { name, dir, linkOf } of found) {
      if (known.has(name)) continue;
      let adopt: string | null = null;
      if (linkOf === null) {
        if (name !== ME) adopt = agent === "claude" ? `roamr init ${name}` : `roamr init ${name} --codex`;
        else if (agent === "claude" && ctx.platform !== "win32") adopt = includeCommand(included, ME);
      }
      out.push({ agent, name, folder: dir, adopt, linkOf });
    }
  }
  return out.sort((a, b) => a.agent.localeCompare(b.agent) || a.name.localeCompare(b.name));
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
  const managed = new Map<string, Set<string>>([
    ["claude", new Set([...accounts.filter(a => a.agent === "claude").map(a => a.name), ...(legacy?.excluded ?? [])])],
    ["codex", new Set(accounts.filter(a => a.agent === "codex").map(a => a.name))],
  ]);
  const discovered = discoveredProfiles(ctx, managed, legacy?.included ?? []);
  if (ctx.mode === "json") printJson(ctx, { accounts, discovered });
  else {
    if (!accounts.length) line(ctx, "No configured accounts. Run roamr init to add one.");
    else printAccounts(ctx, accounts, legacy);
    if (discovered.length) printDiscovered(ctx, discovered);
  }
  return 0;
}

function printDiscovered(ctx: Ctx, discovered: readonly Discovered[]): void {
  line(ctx, "");
  line(ctx, paint(ctx, "bold", "Found on disk, not managed by roamr"));
  const rows = discovered.map(d => [d.agent, d.name, shortPath(ctx, d.folder),
    d.linkOf !== null ? `link to ${d.linkOf}; adopt ${d.linkOf} instead` : d.adopt ?? "not adoptable yet"]);
  const widths = [0, 1, 2].map(i => Math.max(...rows.map(row => row[i]?.length ?? 0)));
  for (const row of rows) line(ctx, row.map((cell, i) => i < 3 ? cell.padEnd(widths[i] ?? 0) : cell).join("  ").trimEnd());
}

function printAccounts(ctx: Ctx, accounts: readonly Account[], legacy: ReturnType<typeof loadList>): void {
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
