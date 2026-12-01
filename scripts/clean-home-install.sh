#!/bin/sh
# Installs roamr into a throwaway HOME and npm prefix and runs the quick start.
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
mkdir -p "$HOME" "$work/stub" "$work/proj"

# A stand-in for the native client so the check needs no login or network.
cat > "$work/stub/claude" <<'STUB'
#!/bin/sh
[ "$1" = "--version" ] && echo "2.1.314 (Claude Code)"
exit 0
STUB
chmod +x "$work/stub/claude"
export PATH="$npm_config_prefix/bin:$work/stub:$(dirname "$(command -v node)"):/usr/bin:/bin"

start=$(date +%s)
spec=${1:-}
if [ -z "$spec" ]; then
  (cd "$here" && npm pack --silent --pack-destination "$work" >/dev/null)
  spec=$(ls "$work"/roamr-*.tgz)
fi

step() { printf '\n$ %s\n' "$*"; "$@"; }

step npm install -g --no-audit --no-fund "$spec"
cd "$work/proj"
step roamr --version
step roamr --help
step roamr init testprofile --claude --dry-run
step roamr doctor || true

printf '\nclean-HOME install ok in %ss\n' "$(( $(date +%s) - start ))"
