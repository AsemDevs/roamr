#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

const { CODEX_HOME: home, HOME, FAKE_CODEX_CALLS: log } = process.env;
const args = process.argv.slice(2);
if (log) fs.appendFileSync(log, JSON.stringify({ args, home, cwd: process.cwd() }) + "\n");
if (args.includes("--version")) {
  console.log("codex-cli " + (process.env.FAKE_CODEX_VERSION || "0.162.1"));
} else if (!home || !HOME || !home.startsWith(HOME + path.sep)) {
  throw new Error("refusing to open a non-fixture Codex home");
} else if (args.includes("app-server")) {
  const account = path.join(home, "test-account");
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method } = JSON.parse(line);
    if (method === "initialized") return;
    if (method === "initialize" && process.env.FAKE_CODEX_INIT_LOG) fs.appendFileSync(process.env.FAKE_CODEX_INIT_LOG, line + "\n");
    const results = {
      initialize: { codexHome: home },
      "config/read": { config: { cli_auth_credentials_store: "file" } },
      "configRequirements/read": { requirements: process.env.FAKE_CODEX_STORE ? { cliAuthCredentialsStore: process.env.FAKE_CODEX_STORE } : null },
      "account/read": { account: fs.existsSync(account) ? { type: "chatgpt", email: fs.readFileSync(account, "utf8").trim() } : null },
    };
    console.log(JSON.stringify({ id, result: results[method] }));
  });
} else if (args.includes("login")) {
  if (process.env.FAKE_CODEX_LOGIN_EXIT) process.exit(Number(process.env.FAKE_CODEX_LOGIN_EXIT));
  fs.writeFileSync(path.join(home, "test-account"), "work@example.com");
}
