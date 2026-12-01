import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { version } from "../src/version.js";
import { ROOT } from "./helpers.js";

const scratch = (name: string) => {
  const dir = join(ROOT, "build-test", "worlds", `version-${name}-${process.pid}`);
  mkdirSync(join(dir, "a", "b"), { recursive: true });
  return dir;
};

test("version skips a package.json of another project and finds roamr's above it", () => {
  const dir = scratch("skip");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "roamr", version: "1.2.3" }));
  writeFileSync(join(dir, "a", "package.json"), JSON.stringify({ name: "other", version: "9.9.9" }));
  assert.equal(version(join(dir, "a", "b")), "1.2.3");
});

test("version throws naming the start folder when no roamr package.json is above it", () => {
  assert.throws(() => version("/"), /no roamr package\.json found at or above /);
});
