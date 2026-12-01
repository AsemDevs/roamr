import { lastRun, previewUndo, undoLastRun, withSetupLock } from "../changes.js";
import type { Ctx } from "../context.js";
import { RoamrError } from "../context.js";
import type { Level } from "../output.js";
import { line, mark, paint, printJson } from "../output.js";

const LEVEL = { undone: "ok", skipped: "info", kept: "warn", refused: "fail" } as const satisfies Record<string, Level>;

export async function undo(ctx: Ctx, yes: boolean): Promise<number> {
  const run = lastRun(ctx);
  if (run === null) throw new RoamrError("nothing to undo: no roamr init run on record");
  const steps = run.journal.steps.filter((s) => s.state === "done" || s.state === "pending").reverse();
  const preview = previewUndo(run.journal);
  const journalSetup = run.journal.setup;
  // The journal keeps its original `runtime` key on disk; output says `agent`.
  const setup = journalSetup && (({ runtime, ...rest }) => ({ agent: runtime, ...rest }))(journalSetup);
  const human = ctx.mode !== "json";
  if (human) {
    line(ctx, paint(ctx, "bold", `roamr undo: ${run.journal.command} run of ${run.journal.createdAt}`));
    line(ctx, setup ? `  Agent: ${setup.agent} · Profile: ${setup.profile}` : "  Claude Code enrollment");
    for (const s of preview) line(ctx, `  ${s.action} ${s.path}${s.why ? ` (${s.why})` : ""}`);
  }
  if (!yes) {
    const ok = ctx.prompt !== null && (await ctx.prompt.confirm("Undo these changes?", true));
    if (!ok) {
      if (ctx.mode === "json") printJson(ctx, { applied: false, run: run.dir, setup, steps, preview });
      else line(ctx, ctx.prompt === null ? "Nothing changed. Rerun with --yes to undo." : "Nothing changed.");
      return 0;
    }
  }
  const result = await withSetupLock(ctx, () => undoLastRun(ctx, run.dir));
  const refused = result.outcomes.some((o) => o.outcome === "refused");
  if (ctx.mode === "json") {
    printJson(ctx, { applied: true, run: result.dir, setup, outcomes: result.outcomes });
  } else {
    for (const o of result.outcomes) {
      line(ctx, `  ${mark(ctx, LEVEL[o.outcome])} ${o.outcome.padEnd(8)} ${o.path}${o.why === undefined ? "" : ` (${o.why})`}`);
    }
    line(ctx, refused ? "Some steps were refused; fix them by hand or rerun roamr undo after restoring the file." : "Undone.");
  }
  return refused ? 1 : 0;
}
