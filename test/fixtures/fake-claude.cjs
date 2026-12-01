// Stands in for Claude Code in tests: never reads or writes a real profile.
const fs = require("node:fs");
const path = require("node:path");

const env = process.env;
const args = process.argv.slice(2);
const configDir = env.CLAUDE_CONFIG_DIR || path.join(env.HOME, ".claude");

function log(file, entry) {
  if (file) fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
}

log(env.FAKE_CLAUDE_CALLS, { args, configDir, configDirSet: env.CLAUDE_CONFIG_DIR !== undefined, cwd: process.cwd() });

if (args[0] === "--version") {
  process.stdout.write(`${env.FAKE_CLAUDE_VERSION ?? "2.1.314"} (Claude Code)\n`);
  process.exit(0);
}

const authFile = path.join(configDir, "fake-auth.json");

if (args[0] === "auth" && args[1] === "status") {
  if (env.FAKE_CLAUDE_AUTH_STATUS !== undefined) {
    process.stdout.write(`${env.FAKE_CLAUDE_AUTH_STATUS}\n`);
    process.exit(0);
  }
  if (!fs.existsSync(authFile)) {
    process.stdout.write(`${JSON.stringify({ loggedIn: false, authMethod: "none", apiProvider: "firstParty" })}\n`);
    process.exit(1);
  }
  const auth = JSON.parse(fs.readFileSync(authFile, "utf8"));
  const out = {
    loggedIn: true,
    authMethod: "claude.ai",
    apiProvider: "firstParty",
    configDirectory: configDir,
    projectsDirectory: path.join(configDir, "projects"),
    ...auth,
  };
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  process.exit(Number(env.FAKE_STATUS_EXIT || 0));
}

if (args[0] === "auth" && args[1] === "login") {
  if (env.FAKE_LOGIN_WAIT) {
    while (fs.existsSync(env.FAKE_LOGIN_WAIT)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  if (env.FAKE_LOGIN_EXIT) process.exit(Number(env.FAKE_LOGIN_EXIT));
  const flag = args.indexOf("--email");
  const email = env.FAKE_LOGIN_EMAIL || (flag >= 0 ? args[flag + 1] : "new@example.com");
  fs.writeFileSync(authFile, JSON.stringify({ email, subscriptionType: "pro" }));
  process.exit(0);
}

log(env.FAKE_CLAUDE_LOG, { args, configDir: env.CLAUDE_CONFIG_DIR ?? null });
if (env.FAKE_SESSION_WAIT) {
  const record = path.join(configDir, "sessions", process.pid + ".json");
  fs.writeFileSync(record, JSON.stringify({ sessionId: args[1] }));
  while (fs.existsSync(env.FAKE_SESSION_WAIT)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  fs.unlinkSync(record);
}
if (env.FAKE_CLAUDE_SIGNAL) process.kill(process.pid, env.FAKE_CLAUDE_SIGNAL);
process.exit(Number(env.FAKE_CLAUDE_EXIT || 0));
