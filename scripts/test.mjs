// Runs the compiled test suite serially. On Windows, files built on POSIX fixtures are skipped with their reason.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const POSIX_WORLD = "uses makeWorld: sh fake clients, a ':'-separated PATH, HOME and '/' paths";

/** Test files that cannot run on Windows, with the reason printed when they are skipped. */
const WINDOWS_SKIP = {
  "agent-term.test.js": POSIX_WORLD,
  "bare-commands.test.js": POSIX_WORLD,
  "claude-instructions.test.js": POSIX_WORLD,
  "carry-boundaries.test.js": `${POSIX_WORLD}; carry is not supported on Windows`,
  "carry.test.js": `${POSIX_WORLD}; carry is not supported on Windows`,
  "claude-version.test.js": POSIX_WORLD,
  "custom-path-scan.test.js": `${POSIX_WORLD}; the scan reports nothing on Windows`,
  "excluded-profiles.test.js": POSIX_WORLD,
  "init-short.test.js": `${POSIX_WORLD}; covers shell rc aliases`,
  "init.test.js": `${POSIX_WORLD}; Claude enrollment options are not supported on Windows`,
  "onboard-claude.test.js": `${POSIX_WORLD}; checks sh launchers and symlinks`,
  "onboard-codex.test.js": `${POSIX_WORLD}; checks sh launchers and symlinks`,
  "onboard-review.test.js": POSIX_WORLD,
  "onboard.test.js": `${POSIX_WORLD}; checks sh launchers`,
  "profile-discovery.test.js": `${POSIX_WORLD}; links between folders need symlink rights`,
  "profile-routing.test.js": POSIX_WORLD,
  "read.test.js": `${POSIX_WORLD}; status is not supported on Windows`,
  "session-discovery.test.js": `${POSIX_WORLD}; session discovery is not supported on Windows`,
  "switch.test.js": `${POSIX_WORLD}; switch is not supported on Windows`,
  "undo-onboarding.test.js": `${POSIX_WORLD}; checks sh launchers and symlinks`,
  "windows-refusal.test.js": `${POSIX_WORLD}; simulates win32 on macOS and Linux`,
};

const dir = join("build-test", "test");
const all = readdirSync(dir).filter(name => name.endsWith(".test.js")).sort();
const skipped = process.platform === "win32" ? all.filter(name => Object.hasOwn(WINDOWS_SKIP, name)) : [];
for (const name of skipped) console.log(`skipped on Windows: ${name}: ${WINDOWS_SKIP[name]}`);
const files = all.filter(name => !skipped.includes(name)).map(name => join(dir, name));
const result = spawnSync(process.execPath, ["--test", "--test-concurrency=1", ...files], { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
