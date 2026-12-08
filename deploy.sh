#!/usr/bin/env bash
# Full AI_MSc_QIAU deploy to Cloudflare; all options are passed to scripts/deploy.mjs:
#   ./deploy.sh                      open the admin panel (web UI) - deploy, storage, password, local run, GitHub
#   ./deploy.sh --cli                terminal menu instead of the web panel
#   ./deploy.sh --storage r2         switch storage and redeploy (password and data are kept)
#   ./deploy.sh --password           change the password
#   ./deploy.sh --storage gdrive --reauth   sign in to Google Drive again
#   ./deploy.sh --github             create a GitHub repo and push
set -euo pipefail
cd "$(dirname "$0")"
if ! command -v node >/dev/null; then
  echo "Node.js is not installed (version 18 or newer is required)."
  CMD=""
  if command -v pkg >/dev/null && [ -n "${PREFIX:-}" ]; then CMD="pkg install -y nodejs"          # Termux
  elif command -v brew >/dev/null; then CMD="brew install node"                                     # macOS / Homebrew
  elif command -v apt-get >/dev/null; then CMD="sudo apt-get install -y nodejs npm"                 # Debian / Ubuntu
  elif command -v dnf >/dev/null; then CMD="sudo dnf install -y nodejs npm"                         # Fedora
  elif command -v pacman >/dev/null; then CMD="sudo pacman -S --noconfirm nodejs npm"               # Arch
  fi
  if [ -n "$CMD" ]; then
    read -r -p "Install it now with: $CMD ? [Y/n] " A
    case "${A:-Y}" in [Nn]*) echo "Install Node.js LTS from https://nodejs.org and run this again."; exit 1;; esac
    $CMD
    command -v node >/dev/null || { echo "Node.js still not found. Install it from https://nodejs.org"; exit 1; }
  else
    echo "Install the LTS version from https://nodejs.org and run this again."; exit 1
  fi
fi
cd "$(dirname "$0")"
case "${1:-}" in
  "") exec node scripts/admin.mjs ;;            # admin panel (web UI)
  --cli) exec node scripts/deploy.mjs ;;        # terminal menu
  *) exec node scripts/deploy.mjs "$@" ;;       # direct options
esac
