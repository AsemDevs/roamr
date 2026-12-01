import { assertSupportedPlatform, errorMessage } from "../context.js";
import type { AuthStatus } from "../claude.js";
import { authStatus, planLabel } from "../claude.js";
import type { Ctx } from "../context.js";
import { ago, bytes, line, mark, paint, printJson } from "../output.js";
import { profileDir } from "../paths.js";
import type { LoadedList } from "../profiles.js";
import { requireList } from "../profiles.js";
import type { Session } from "../sessions.js";
import { findSessions, sessionTitle } from "../sessions.js";

export interface StatusData {
  list: LoadedList;
  accounts: Array<{ name: string; dir: string; auth: AuthStatus | null; error: string | null }>;
  sessions: Array<Session & { title: string | null }>;
}

export async function gatherStatus(ctx: Ctx): Promise<StatusData> {
  const list = requireList(ctx);
  const accounts = await Promise.all(
    list.included.map(async (name) => {
      const dir = profileDir(ctx, name);
      try {
        return { name, dir, auth: await authStatus(ctx, name), error: null };
      } catch (e) {
        return { name, dir, auth: null, error: errorMessage(e) };
      }
    }),
  );
  const sessions = findSessions(ctx, list.included).map((s) => ({ ...s, title: sessionTitle(s.newest) }));
  return { list, accounts, sessions };
}

export function printStatus(ctx: Ctx, data: StatusData, limit = 20): void {
  line(ctx, paint(ctx, "bold", "Accounts"));
  const width = Math.max(...data.accounts.map((a) => a.name.length));
  for (const a of data.accounts) {
    const level = a.auth?.loggedIn === true ? "ok" : "fail";
    const detail = a.auth === null ? (a.error ?? "") : a.auth.loggedIn ? `${a.auth.email ?? "?"}  ${planLabel(a.auth)}` : "signed out";
    line(ctx, `  ${mark(ctx, level)} ${a.name.padEnd(width)}  ${detail}  ${paint(ctx, "dim", a.dir)}`);
  }
  if (data.list.excluded.length > 0) line(ctx, paint(ctx, "dim", `  excluded, never checked: ${data.list.excluded.join(", ")}`));
  line(ctx);
  line(ctx, `${paint(ctx, "bold", "Sessions")} in ${ctx.cwd}`);
  if (data.sessions.length === 0) {
    line(ctx, "  none in your opted-in profiles");
    return;
  }
  for (const s of data.sessions.slice(0, limit)) {
    const where = s.copies.map((c) => (c === s.newest ? `${c.profile}*` : c.profile)).join(", ") + (s.diverged ? " (diverged)" : "");
    const title = (s.title ?? "(untitled)").slice(0, 48);
    line(ctx, `  ${s.id.slice(0, 8)}  ${title.padEnd(48)}  ${ago(ctx.now() - s.newest.mtimeMs).padEnd(12)}  ${bytes(s.newest.size).padStart(8)}  ${where}`);
  }
  if (data.sessions.length > limit) line(ctx, paint(ctx, "dim", `  … ${data.sessions.length - limit} older`));
  line(ctx, paint(ctx, "dim", "  * newest copy"));
}

export function statusJson(ctx: Ctx, data: StatusData): unknown {
  return {
    cwd: ctx.cwd,
    accounts: data.accounts,
    excluded: data.list.excluded,
    sessions: data.sessions.map((s) => ({
      id: s.id,
      title: s.title,
      newest: s.newest.profile,
      diverged: s.diverged,
      lastActive: new Date(s.newest.mtimeMs).toISOString(),
      copies: s.copies.map((c) => ({ profile: c.profile, file: c.file, size: c.size, lastActive: new Date(c.mtimeMs).toISOString() })),
    })),
  };
}

export async function status(ctx: Ctx): Promise<number> {
  assertSupportedPlatform(ctx, "status");
  const data = await gatherStatus(ctx);
  if (ctx.mode === "json") printJson(ctx, statusJson(ctx, data));
  else printStatus(ctx, data);
  return data.accounts.some((a) => a.auth?.loggedIn !== true) ? 1 : 0;
}
