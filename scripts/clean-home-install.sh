#!/bin/sh
# Installs roamr into a throwaway HOME and npm prefix and runs the quick start.
# Fails when doctor reports any failure or does not find roamr on PATH.
# Usage: scripts/clean-home-install.sh [SPEC]
# SPEC is an npm install spec: a tarball path, "roamr", or "github:AsemDevs/roamr".
# Without SPEC the script packs the current checkout and installs that tarball.
set -eu

# Start from an empty environment so shell variables such as ANTHROPIC_BASE_URL
# or CLAUDECODE cannot change the result.
if [ -z "${ROAMR_CLEAN_ENV:-}" ]; then
  exec env -i ROAMR_CLEAN_ENV=1 PATH="$PATH" TMPDIR="${TMPDIR:-/tmp}" "$0" "$@"
fi

here=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/roamr-clean.XXXXXX")
trap 'rm -rf "$work"' EXIT
trap 'exit 130' INT TERM

export HOME="$work/home"
export npm_config_prefix="$work/prefix"
export npm_config_cache="$work/cache"
export npm_config_userconfig="$work/npmrc"
export XDG_CONFIG_HOME="$HOME/.config"
mkdir -p "$HOME" "$work/stub" "$work/proj" "$work/nodebin"

# A stand-in for the native client so the check needs no login or network.
cat > "$work/stub/claude" <<'STUB'
#!/bin/sh
[ "$1" = "--version" ] && echo "2.1.314 (Claude Code)"
exit 0
STUB
chmod +x "$work/stub/claude"

# Only `node` is exposed to roamr: the bin folder of the Node running this
# script may hold a global roamr that doctor would find first.
node_dir=$(dirname "$(command -v node)")
ln -s "$(command -v node)" "$work/nodebin/node"
base_path="$work/stub:$work/nodebin:/usr/bin:/bin"
export PATH="$npm_config_prefix/bin:$base_path"

# npm needs the folder that holds it; roamr must not see that folder.
with_npm() { env PATH="$node_dir:$PATH" "$@"; }

start=$(date +%s)
spec=${1:-}
if [ -z "$spec" ]; then
  (cd "$here" && with_npm npm pack --silent --pack-destination "$work" >/dev/null)
  spec=$(ls "$work"/roamr-*.tgz)
fi

step() { printf '\n$ %s\n' "$*"; "$@"; }

# Runs `roamr doctor --json` and fails unless it parses, reports no `fail`,
# and every `path` check has level $2 (ok or warn). Doctor exits 1 on a
# failure, so its status is ignored here and the JSON is what is judged.
doctor_gate() {
  label=$1 want=$2
  out="$work/doctor-$3.json"
  printf '\n$ roamr doctor --json   # %s: path must be %s\n' "$label" "$want"
  printf 'roamr on PATH:\n'
  old_ifs=$IFS IFS=:
  for dir in $PATH; do [ -x "$dir/roamr" ] && printf '  %s/roamr\n' "$dir"; done
  IFS=$old_ifs
  roamr doctor --json > "$out" 2> "$out.err" || :
  node -e '
    const fs = require("fs");
    const [file, want, label] = process.argv.slice(1);
    const stop = (msg) => { console.error(`doctor gate (${label}): ${msg}`); process.exit(1); };
    const raw = fs.readFileSync(file, "utf8");
    if (raw.trim() === "") stop(`no output; stderr: ${fs.readFileSync(file + ".err", "utf8").trim()}`);
    let report;
    try { report = JSON.parse(raw); } catch (e) { stop(`output is not JSON (${e.message}): ${raw.slice(0, 200)}`); }
    if (!Array.isArray(report.checks)) stop("JSON has no checks array");
    for (const c of report.checks) console.log(`  ${c.level.padEnd(5)} ${c.area.padEnd(8)} ${c.message}${c.fix ? `\n        fix: ${c.fix}` : ""}`);
    const failed = report.checks.filter((c) => c.level === "fail");
    if (failed.length > 0) stop(`failed checks: ${failed.map((c) => `${c.area}: ${c.message}`).join("; ")}`);
    const paths = report.checks.filter((c) => c.area === "path");
    if (paths.length === 0) stop("no path check in the report");
    const off = paths.filter((c) => c.level !== want);
    if (off.length > 0) stop(`path check is not ${want}: ${off.map((c) => `${c.level}: ${c.message}`).join("; ")}`);
  ' "$out" "$want" "$label"
}

# Reads doctor's suggested `ln -s TARGET ~/LINK` from the path check.
suggested_link() {
  node -e '
    const report = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const fix = (report.checks.find((c) => c.area === "path") ?? {}).fix ?? "";
    const m = /^ln -s (\S+) ~\/(\S+)/.exec(fix);
    if (m === null) { console.error(`path check has no ln -s fix under ~/: ${JSON.stringify(fix)}`); process.exit(1); }
    console.log(`${m[1]} ${m[2]}`);
  ' "$1"
}

step with_npm npm install -g --no-audit --no-fund "$spec"
cd "$work/proj"
step roamr --version
step roamr --help
step roamr init testprofile --claude --dry-run
# The only check allowed to be `warn` here is "roamr is not set up": nothing was initialised.
doctor_gate "global prefix" ok default

# Version-manager layout: roamr only in a per-version bin, as under nvm.
node_ver=$(node -p process.versions.node)
nvm_prefix="$HOME/.nvm/versions/node/v$node_ver"
step with_npm env npm_config_prefix="$nvm_prefix" npm install -g --no-audit --no-fund "$spec"
export PATH="$nvm_prefix/bin:$base_path"
step roamr --version
doctor_gate "nvm layout, before link" warn nvm-before

link=$(suggested_link "$work/doctor-nvm-before.json")
mkdir -p "$HOME/.local/bin"
step ln -s "${link%% *}" "$HOME/${link#* }"
export PATH="$nvm_prefix/bin:$HOME/.local/bin:$base_path"
doctor_gate "nvm layout, after link" ok nvm-after

printf '\nclean-HOME install ok in %ss\n' "$(( $(date +%s) - start ))"
