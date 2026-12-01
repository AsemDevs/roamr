import assert from "node:assert/strict";
import fs, { linkSync, mkdirSync, symlinkSync, unlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { findSessions } from "../src/sessions.js";
import { ID1, ID2, addProfile, addSession, ctxFor, encode, makeWorld } from "./helpers.js";

test("discovery skips unsafe project roots and transcript leaves before any reads, including long-cwd probes", t => {
  const w = makeWorld();
  const privateHome = addProfile(w, "me");
  const linkedHome = addProfile(w, "linked");
  const other = addProfile(w, "second");
  const linkedProjects = addProfile(w, "projects");
  symlinkSync(join(other, "projects"), join(linkedProjects, "projects"));
  const linkedProfile = join(w.home, ".claude-entire");
  symlinkSync(other, linkedProfile);
  const blocked = new Set<string>();
  const open = fs.openSync;
  const observed = t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    assert.ok(!blocked.has(String(args[0])), "opened unsafe transcript " + args[0]);
    return open(...args);
  });
  syncBuiltinESMExports();
  try {
    for (const deep of [false, true]) {
      const cwd = deep ? join(w.cwd, "a".repeat(110), "b".repeat(115)) : w.cwd;
      const folder = deep ? encode(cwd).slice(0, 200) + "-12345678" : encode(cwd);
      mkdirSync(cwd, { recursive: true });
      const ctx = ctxFor(w, null, cwd);
      const bad = addSession(w, "me", ID1, { cwd, folder });
      unlinkSync(bad);
      const marker = join(privateHome, ".credentials.json");
      if (deep) linkSync(marker, bad);
      else symlinkSync(marker, bad);
      blocked.add(bad);
      addSession(w, "me", ID2, { cwd, folder });
      addSession(w, "second", ID1, { cwd, folder });
      const linkedDir = join(linkedHome, "projects", folder);
      mkdirSync(dirname(linkedDir), { recursive: true });
      symlinkSync(join(other, "projects", folder), linkedDir);
      blocked.add(join(linkedDir, ID1 + ".jsonl"));
      blocked.add(join(linkedProjects, "projects", folder, ID1 + ".jsonl"));
      blocked.add(join(linkedProfile, "projects", folder, ID1 + ".jsonl"));
      assert.deepEqual(findSessions(ctx, ["me", "linked", "projects", "entire"]).map(s => s.id), [ID2]);
      assert.deepEqual(findSessions(ctx, ["me", "second"]).find(s => s.id === ID1)?.copies.map(c => c.profile), ["second"]);
      assert.throws(() => findSessions(ctx, ["me", "second"], ID1), /unsafe session path/);
      assert.throws(() => findSessions(ctx, ["linked"], ID1), /unsafe session path/);
    }
  } finally {
    observed.mock.restore();
    syncBuiltinESMExports();
  }
});
