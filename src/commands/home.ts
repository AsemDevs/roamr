import { join } from "node:path";
import { findOnPath } from "../claude.js";
import { switchAccount } from "./switch.js";
import { assertSupportedPlatform, type Ctx } from "../context.js";
import { line, paint, printJson } from "../output.js";
import { loadList } from "../profiles.js";
import { enrolledAgentProfiles, onboard } from "./onboard.js";
import { gatherStatus, printStatus, statusJson } from "./status.js";

const DEFAULT_INIT = { yes: false, dryRun: false, profiles: null, newProfile: null, share: null, aliases: true, completions: true, shortAlias: null };

/** `roamr` alone: onboarding until set up, then accounts, sessions and a picker. */
export async function home(ctx: Ctx): Promise<number> {
  assertSupportedPlatform(ctx, "without a command");
  const claude = findOnPath(ctx.env, "claude") ?? findOnPath({ PATH: join(ctx.home, ".local", "bin") }, "claude");
  if (loadList(ctx) === null || claude === null) {
    const profiles = enrolledAgentProfiles(ctx);
    if (!profiles.length) return onboard(ctx, DEFAULT_INIT);
    if (ctx.mode === "json") printJson(ctx, { profiles: profiles.map(({ agent, name, command }) => ({ agent, name, command })) });
    else {
      line(ctx, "Configured profiles:");
      for (const profile of profiles) line(ctx, `  ${profile.command}`);
      line(ctx, "Run a profile command from your project, or run roamr init to configure another.");
    }
    return 0;
  }
  if (ctx.prompt && ctx.mode !== "json") return switchAccount(ctx);
  const data = await gatherStatus(ctx);
  if (ctx.mode === "json") {
    printJson(ctx, statusJson(ctx, data));
    return 0;
  }
  printStatus(ctx, data, 10);
  line(ctx);
  line(ctx, paint(ctx, "dim", "Switch accounts with: roamr <account> [session-id]"));
  return 0;
}
