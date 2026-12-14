#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
#
# agy-gemini-duplex POSIX installer (macOS / Linux).
#
# Steps:
#   0. Validate --install-dir: reject the repository root, any ancestor of the
#      repository root, and any directory inside the checkout; refuse to clear
#      a non-empty directory that carries no agy-gemini-duplex plugin markers.
#      Nothing is deleted when this check fails.
#   1. Require Node.js >= 22.0.0.
#   2. Run `npm run verify:all` in the repository root (unless --skip-verify).
#   3. Copy the runtime bundle into --install-dir, including plugin.json for
#      Antigravity local plugin discovery.
#   4. Create an executable Native Messaging launcher and manifest, then place
#      the manifest in the Chrome NativeMessagingHosts directory.
#   5. Run `agy plugin validate --strict .` when the agy CLI is available.
#   6. Print extension loading and Sidecar startup instructions.
#
# Usage:
#   bash scripts/install.sh [--extension-id <id>] [--skip-verify]
#                           [--install-dir <dir>] [--check-only]
#
set -euo pipefail

NATIVE_HOST_NAME="com.agy_gemini_duplex.inbound_host"
EXTENSION_ID=""
SKIP_VERIFY=0
CHECK_ONLY=0
INSTALL_DIR="$HOME/.gemini/config/plugins/agy-gemini-duplex"

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd -P)"

usage() {
  cat <<'EOF'
Usage: bash scripts/install.sh [options]

Options:
  --extension-id <id>   Chrome extension ID (32 chars, a-p) of the unpacked
                        extensions/inbound-approval-mv3 extension.
  --skip-verify         Skip `npm run verify:all` (not recommended).
  --install-dir <dir>   Target plugin directory.
                        Default: ~/.gemini/config/plugins/agy-gemini-duplex
  --check-only          Validate --install-dir and the state of the target
                        directory, print the verdict, and exit without
                        touching the filesystem. Exit 0 = path is allowed.
  -h, --help            Show this help.

Recommended flow:
  1. Run this installer once.
  2. Load both unpacked extensions in chrome://extensions.
  3. Copy the Inbound extension ID and re-run:
       bash scripts/install.sh --extension-id <id>
EOF
}

die() {
  printf '\n[ERROR] %s\n' "$*" >&2
  exit 1
}

note() {
  printf '    %s\n' "$*"
}

step() {
  printf '\n==> %s\n' "$*"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --extension-id)
      [[ $# -ge 2 && -n "${2:-}" ]] || die "--extension-id requires a value."
      EXTENSION_ID="$2"
      shift 2
      ;;
    --skip-verify)
      SKIP_VERIFY=1
      shift
      ;;
    --check-only)
      CHECK_ONLY=1
      shift
      ;;
    --install-dir)
      [[ $# -ge 2 && -n "${2:-}" ]] || die "--install-dir requires a value."
      INSTALL_DIR="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "Unknown option: $1 (use --help)."
      ;;
  esac
done

printf 'agy-gemini-duplex installer\n'
printf 'Repository: %s\n' "$REPO_ROOT"

# ---------------------------------------------------------------------------
# Step 0: path safety gate (runs before any side effect)
# ---------------------------------------------------------------------------
# Marker files that prove a directory belongs to a previous agy-gemini-duplex
# install. `.antigravity-plugin/plugin.json` and a plugin.json that references
# agy-gemini-duplex are validated separately because they are inspected by
# content rather than by name.
LEGACY_MARKER_FILES=(
  ".agy-gemini-duplex.installed.json"
  ".agy-gemini-duplex-install.json"
  ".installed-by-agy-gemini-duplex"
  ".agy-gemini-duplex"
)

# Prints INSTALL=/STATE=/DETAIL= lines for a safe install directory. Exits
# non-zero with a plain message on stderr when the directory must not be used.
# Path normalization, symlink resolution, boundary-exact containment checks and
# the emptiness/ownership inspection all live here so that both the pre-flight
# check and the pre-delete re-check use exactly the same rules.
inspect_target_dir() {
  INSTALL_ARG="$1" \
  REPO_ARG="$REPO_ROOT" \
  HOME_ARG="$HOME" \
  LEGACY_ARG="$(printf '%s\n' "${LEGACY_MARKER_FILES[@]}")" \
  NODE_NO_WARNINGS=1 \
  node --no-warnings --input-type=module <<'NODE'
import fs from 'node:fs';
import path from 'node:path';

const CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin';

const rawInstall = process.env.INSTALL_ARG ?? '';
const rawRepo = process.env.REPO_ARG ?? '';
const rawHome = process.env.HOME_ARG ?? '';

function stop(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

if (rawInstall.trim() === '') stop('Refusing to use an empty --install-dir.');
if (rawRepo.trim() === '') stop('Internal error: the repository root is unknown.');

// Git Bash / MSYS may hand over POSIX paths such as /e/agy/repo; map them to the
// matching Windows drive so both sides of a comparison use the same form.
function toLocalAbsolute(value) {
  let candidate = value.trim();
  if (process.platform === 'win32') {
    const msys = /^\/([a-zA-Z])(?:\/(.*))?$/.exec(candidate);
    if (msys) candidate = `${msys[1].toUpperCase()}:/${msys[2] ?? ''}`;
  }
  return path.resolve(candidate);
}

function trimTrailingSeparators(value) {
  let out = value;
  while (out.length > 1 && (out.endsWith('/') || out.endsWith('\\'))) {
    if (/^[a-zA-Z]:[\\/]$/.test(out)) break;
    out = out.slice(0, -1);
  }
  return out;
}

// Canonical form for path identity: forward slashes, no trailing separator
// (drive roots keep theirs), lower case where the filesystem is insensitive.
function comparable(value) {
  let out = trimTrailingSeparators(value).replace(/\\/g, '/');
  if (/^[a-zA-Z]:$/.test(out)) out += '/';
  return CASE_INSENSITIVE ? out.toLowerCase() : out;
}

function samePath(left, right) {
  return comparable(left) === comparable(right);
}

// True only when `candidate` sits below `ancestor` on an exact path boundary;
// '.../agy-gemini-duplex-backup' is NOT inside '.../agy-gemini-duplex'.
function isDescendant(candidate, ancestor) {
  const child = comparable(candidate);
  let parent = comparable(ancestor);
  if (!parent.endsWith('/')) parent += '/';
  return child.length > parent.length && child.startsWith(parent);
}

// Absolute path with symlinks resolved for the deepest existing ancestor, so a
// symlinked target cannot smuggle the install directory back into the checkout.
function resolveRealPath(value) {
  const absolute = toLocalAbsolute(value);
  const tail = [];
  let existing = absolute;
  for (;;) {
    try {
      fs.lstatSync(existing);
      break;
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) break;
      tail.unshift(path.basename(existing));
      existing = parent;
    }
  }
  let real = existing;
  try {
    real = fs.realpathSync.native(existing);
  } catch {
    // Keep the lexical form when the path cannot be resolved.
  }
  return tail.length > 0 ? path.join(real, ...tail) : real;
}

const installPath = resolveRealPath(rawInstall);
const repoPath = resolveRealPath(rawRepo);

const volumeRoot = path.parse(installPath).root;
if (!volumeRoot || samePath(installPath, volumeRoot)) {
  stop(`Refusing to use a filesystem root as --install-dir: '${installPath}'.`);
}

if (rawHome.trim() !== '') {
  const homePath = resolveRealPath(rawHome);
  if (samePath(installPath, homePath)) {
    stop(`Refusing to install directly into the home directory ('${homePath}'). Use a dedicated plugin directory.`);
  }
  if (isDescendant(homePath, installPath)) {
    stop(`Refusing to install into '${installPath}', which is a parent of the home directory.`);
  }
}

if (samePath(installPath, repoPath)) {
  stop(`Refusing to install into the repository root: '${installPath}'.`);
}
if (isDescendant(repoPath, installPath)) {
  stop(`Refusing to install into an ancestor of the repository root: '${installPath}' (repository root: '${repoPath}').`);
}
if (isDescendant(installPath, repoPath)) {
  stop(`Refusing to install into a directory inside the repository: '${installPath}' (repository root: '${repoPath}'). Choose a directory outside the checkout, for example ~/.gemini/config/plugins/agy-gemini-duplex.`);
}

const legacyMarkers = (process.env.LEGACY_ARG ?? '')
  .split('\n')
  .map((entry) => entry.trim())
  .filter((entry) => entry.length > 0);

function isFile(target) {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

function inspectTarget(directory) {
  let stats;
  try {
    stats = fs.statSync(directory);
  } catch {
    return { state: 'absent', detail: 'does not exist yet' };
  }
  if (!stats.isDirectory()) {
    return { state: 'not-a-directory', detail: 'existing path is not a directory' };
  }

  const entries = fs.readdirSync(directory);
  if (entries.length === 0) {
    return { state: 'empty', detail: 'existing directory is empty' };
  }

  const markers = [];
  if (isFile(path.join(directory, '.antigravity-plugin', 'plugin.json'))) {
    markers.push('.antigravity-plugin/plugin.json');
  }

  const rootManifest = path.join(directory, 'plugin.json');
  if (isFile(rootManifest)) {
    try {
      if (/agy-gemini-duplex/i.test(fs.readFileSync(rootManifest, 'utf8'))) {
        markers.push('plugin.json (references agy-gemini-duplex)');
      }
    } catch {
      // An unreadable manifest is not proof of ownership; keep looking.
    }
  }

  for (const legacy of legacyMarkers) {
    if (isFile(path.join(directory, legacy))) markers.push(legacy);
  }

  if (markers.length > 0) {
    return { state: 'owned', detail: markers.join(', ') };
  }
  return { state: 'foreign', detail: entries.slice(0, 5).join(', ') };
}

const target = inspectTarget(installPath);
if (target.state === 'not-a-directory') {
  stop(`Refusing to install into '${installPath}': a non-directory entry already exists at that path. Nothing was changed.`);
}
if (target.state === 'foreign') {
  stop(`Refusing to clear '${installPath}': the directory is not empty and does not contain an agy-gemini-duplex install (no .antigravity-plugin/plugin.json, no plugin.json referencing agy-gemini-duplex, no legacy marker file). Existing files were left untouched. Found: ${target.detail}`);
}
if (target.state !== 'absent' && target.state !== 'empty' && target.state !== 'owned') {
  stop(`Internal error: unexpected install target state '${target.state}'.`);
}

const printable = process.platform === 'win32' ? installPath.replace(/\\/g, '/') : installPath;
process.stdout.write(`INSTALL=${printable}\n`);
process.stdout.write(`STATE=${target.state}\n`);
process.stdout.write(`DETAIL=${target.detail}\n`);
NODE
}

# Resolves TARGET_INSTALL / TARGET_STATE / TARGET_DETAIL or dies.
parse_target_report() {
  TARGET_INSTALL=""
  TARGET_STATE=""
  TARGET_DETAIL=""
  local line
  while IFS= read -r line; do
    case "$line" in
      INSTALL=*) TARGET_INSTALL="${line#INSTALL=}" ;;
      STATE=*) TARGET_STATE="${line#STATE=}" ;;
      DETAIL=*) TARGET_DETAIL="${line#DETAIL=}" ;;
    esac
  done <<< "$1"
}

run_path_gate() {
  local report
  if ! report="$(inspect_target_dir "$1" 2>&1)"; then
    die "$report"
  fi
  parse_target_report "$report"
  if [[ -z "$TARGET_INSTALL" || -z "$TARGET_STATE" ]]; then
    die "Internal error: the install path inspection returned no result."
  fi
  case "$TARGET_STATE" in
    absent|empty|owned) ;;
    *) die "Internal error: unexpected install target state '$TARGET_STATE'." ;;
  esac
}

command -v node >/dev/null 2>&1 || die "Node.js was not found on PATH. Install Node.js 22 LTS or newer from https://nodejs.org/ and reopen the terminal."

run_path_gate "$INSTALL_DIR"
INSTALL_DIR="$TARGET_INSTALL"

if [[ "$CHECK_ONLY" -eq 1 ]]; then
  step "Path check only: no files were changed"
  note "Install directory : $INSTALL_DIR"
  note "Repository root   : $REPO_ROOT"
  note "Target state      : $TARGET_STATE ($TARGET_DETAIL)"
  note "Result            : install path is allowed."
  exit 0
fi

if [[ -n "$EXTENSION_ID" ]]; then
  EXTENSION_ID="${EXTENSION_ID#chrome-extension://}"
  EXTENSION_ID="${EXTENSION_ID%/}"
  if [[ ! "$EXTENSION_ID" =~ ^[a-p]{32}$ ]]; then
    die "Invalid --extension-id '$EXTENSION_ID'. Expected a 32-character Chrome extension ID (letters a-p). Copy it from chrome://extensions after loading extensions/inbound-approval-mv3 unpacked."
  fi
fi

# ---------------------------------------------------------------------------
# Step 1: Node.js >= 22
# ---------------------------------------------------------------------------
step "Step 1/6: checking Node.js >= 22.0.0"

NODE_VERSION_RAW="$(node -v 2>/dev/null || true)"
[[ -n "$NODE_VERSION_RAW" ]] || die "Failed to run 'node -v'. Repair the Node.js installation and retry."
NODE_MAJOR="${NODE_VERSION_RAW#v}"
NODE_MAJOR="${NODE_MAJOR%%.*}"
if [[ ! "$NODE_MAJOR" =~ ^[0-9]+$ ]] || (( NODE_MAJOR < 22 )); then
  die "Node.js 22.0.0 or newer is required, but found $NODE_VERSION_RAW. Install Node.js 22 LTS from https://nodejs.org/ (or nvm/fnm), reopen the terminal, and retry."
fi
note "Node.js $NODE_VERSION_RAW OK."

command -v npm >/dev/null 2>&1 || die "npm was not found on PATH. Reinstall Node.js 22 LTS (npm is bundled) and retry."

# ---------------------------------------------------------------------------
# Step 2: repository verification
# ---------------------------------------------------------------------------
step "Step 2/6: running repository verification"

if [[ "$SKIP_VERIFY" -eq 1 ]]; then
  note "Skipped because --skip-verify was supplied. Run 'npm run verify:all' manually before release."
else
  note "npm run verify:all"
  if ! ( cd "$REPO_ROOT" && npm run verify:all ); then
    die "'npm run verify:all' failed. Fix the failing tests/compliance/plugin checks, or re-run with --skip-verify only for a local emergency."
  fi
  note "verify:all passed."
fi

# ---------------------------------------------------------------------------
# Step 3: copy the plugin bundle
# ---------------------------------------------------------------------------
step "Step 3/6: copying plugin files into the install directory"

COPY_ITEMS=(
  "mcp"
  "mcp_config.json"
  "rules"
  "skills"
  "assets"
  "extensions"
  "sidecars"
  "LICENSE"
  "NOTICE"
  "LICENSES"
  "README.md"
  "INSTALL.md"
  ".antigravity-plugin"
)

for item in "${COPY_ITEMS[@]}"; do
  [[ -e "$REPO_ROOT/$item" ]] || die "Missing required bundle item '$item' at '$REPO_ROOT/$item'. Run the installer from a complete repository checkout."
done
[[ -f "$REPO_ROOT/.antigravity-plugin/plugin.json" ]] || die "Missing '.antigravity-plugin/plugin.json'; cannot create the installed plugin manifest."

[[ -n "$INSTALL_DIR" ]] || die "Refusing to use an empty --install-dir."

# Re-run the gate immediately before clearing: the directory (or its contents)
# may have changed while `npm run verify:all` was running.
run_path_gate "$INSTALL_DIR"
INSTALL_DIR="$TARGET_INSTALL"

case "$TARGET_STATE" in
  absent)
    mkdir -p "$INSTALL_DIR"
    note "Creating install directory: $INSTALL_DIR"
    ;;
  empty)
    note "Using empty install directory: $INSTALL_DIR"
    ;;
  owned)
    note "Cleaning existing install directory: $INSTALL_DIR"
    note "Detected plugin markers: $TARGET_DETAIL"
    # Plain shell loop instead of `find ... -exec rm -rf {} +`: batched exec
    # fails on hosts with a large environment block ("environment is too large
    # for exec()"), which would leave a half-cleaned install directory.
    shopt -s dotglob nullglob
    existing_entries=("$INSTALL_DIR"/*)
    shopt -u dotglob nullglob
    if (( ${#existing_entries[@]} > 0 )); then
      for entry in "${existing_entries[@]}"; do
        rm -rf -- "$entry"
      done
    fi
    ;;
esac

for item in "${COPY_ITEMS[@]}"; do
  cp -R "$REPO_ROOT/$item" "$INSTALL_DIR/"
done
cp "$REPO_ROOT/.antigravity-plugin/plugin.json" "$INSTALL_DIR/plugin.json"
note "Installed bundle: $INSTALL_DIR"
note "Installed plugin manifest (for local discovery): $INSTALL_DIR/plugin.json"

# ---------------------------------------------------------------------------
# Step 4: Native Messaging host for Inbound
# ---------------------------------------------------------------------------
step "Step 4/6: configuring the Chrome Native Messaging host"

NATIVE_HOST_DIR="$HOME/.agy-gemini-duplex/native-host"
mkdir -p "$NATIVE_HOST_DIR"
NATIVE_HOST_SCRIPT="$NATIVE_HOST_DIR/run-native-host.sh"

escaped_install="${INSTALL_DIR//\'/\'\\\'\'}"
cat > "$NATIVE_HOST_SCRIPT" <<EOF
#!/usr/bin/env bash
set -euo pipefail
exec node '$escaped_install/mcp/src/inbound/native-host.js' "\$@"
EOF
chmod 755 "$NATIVE_HOST_SCRIPT"

case "$(uname -s)" in
  Darwin)
    MANIFEST_DIR="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
    ;;
  Linux)
    MANIFEST_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/google-chrome/NativeMessagingHosts"
    ;;
  *)
    die "Unsupported OS '$(uname -s)'. This installer supports macOS and Linux; on Windows use scripts/install.ps1."
    ;;
esac

mkdir -p "$MANIFEST_DIR"
MANIFEST_PATH="$MANIFEST_DIR/$NATIVE_HOST_NAME.json"

MANIFEST_PATH="$MANIFEST_PATH" HOST_SCRIPT="$NATIVE_HOST_SCRIPT" INBOUND_EXTENSION_ID="$EXTENSION_ID" node --input-type=module <<'NODE'
import fs from 'node:fs';

const manifest = {
  name: 'com.agy_gemini_duplex.inbound_host',
  description: 'AGY Gemini Duplex Inbound Native Messaging Host',
  path: process.env.HOST_SCRIPT,
  type: 'stdio',
  allowed_origins: []
};

if (process.env.INBOUND_EXTENSION_ID) {
  manifest.allowed_origins = [`chrome-extension://${process.env.INBOUND_EXTENSION_ID}/`];
} else {
  manifest.allowed_origins = ['chrome-extension://REPLACE_WITH_INBOUND_EXTENSION_ID/'];
  manifest.__comment = 'PLACEHOLDER: load extensions/inbound-approval-mv3 unpacked in chrome://extensions, copy its 32-character ID, then re-run scripts/install.sh --extension-id <id>. Chrome rejects this placeholder origin until it is replaced.';
}

fs.writeFileSync(process.env.MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644 });
NODE
chmod 644 "$MANIFEST_PATH"

note "Native host launcher: $NATIVE_HOST_SCRIPT"
note "Native host manifest: $MANIFEST_PATH"
if [[ -n "$EXTENSION_ID" ]]; then
  note "allowed_origins: chrome-extension://$EXTENSION_ID/"
else
  printf '\n    [ACTION REQUIRED] No --extension-id supplied.\n' >&2
  printf '    1. Open chrome://extensions and enable Developer mode.\n' >&2
  printf '    2. Load unpacked: %s/extensions/inbound-approval-mv3\n' "$INSTALL_DIR" >&2
  printf '    3. Copy the extension ID and re-run:\n' >&2
  printf '       bash "%s/scripts/install.sh" --extension-id <32-char-id>\n' "$REPO_ROOT" >&2
  printf '    The current allowed_origins is a placeholder and will NOT authorize the extension.\n' >&2
fi

# ---------------------------------------------------------------------------
# Step 5: optional agy CLI validation
# ---------------------------------------------------------------------------
step "Step 5/6: validating with the Antigravity CLI (optional)"

if command -v agy >/dev/null 2>&1; then
  note "agy found at $(command -v agy)"
  note "agy plugin validate --strict ."
  if ! ( cd "$REPO_ROOT" && agy plugin validate --strict . ); then
    printf '    [WARN] agy plugin validate failed. Files are installed; fix the reported issues before enabling the plugin.\n' >&2
  fi
  note "agy plugin list"
  ( cd "$REPO_ROOT" && agy plugin list ) || printf '    [WARN] agy plugin list failed; inspect the agy CLI configuration manually.\n' >&2
else
  note "agy CLI not found on PATH."
  printf '    The plugin was installed directly to: %s\n' "$INSTALL_DIR"
  printf '    Verify/enable it in Antigravity -> Customizations (local plugin discovery reads plugin.json from the install directory).\n'
  printf '    If agy is installed later, run from the repository root:\n'
  printf '      agy plugin validate --strict .\n'
  printf '      agy plugin list\n'
fi

# ---------------------------------------------------------------------------
# Step 6: final instructions
# ---------------------------------------------------------------------------
step "Step 6/6: installation complete"

printf '\n'
printf 'Installed plugin : %s\n' "$INSTALL_DIR"
printf 'Native host      : %s\n' "$NATIVE_HOST_NAME"
printf '\n'
printf 'Load the two MV3 extensions in chrome://extensions (Developer mode -> Load unpacked):\n'
printf '  Outbound: %s/extensions/outbound-gemini-mv3\n' "$INSTALL_DIR"
printf '  Inbound : %s/extensions/inbound-approval-mv3\n' "$INSTALL_DIR"
printf '\n'
printf 'Start the Sidecar control plane from the repository checkout:\n'
printf '  cd "%s"\n' "$REPO_ROOT"
printf '  npm run sidecar\n'
printf '  Sidecar: http://127.0.0.1:8789  (health: /healthz, panel: /)\n'
printf '\n'
printf 'CDP media profile is isolated on port 9333 (flow.google.com / www.flowmusic.app).\n'
printf 'If you loaded the Inbound extension after this run, or its ID changed, re-run with --extension-id <id>.\n'
printf '\n'
