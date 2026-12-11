#!/usr/bin/env bash
set -euo pipefail

# One-command Standalone Ubuntu Setup Script for Telegram-boy Bot (4 vCPU / 8 GB RAM / 10 GB Disk)
# Works on Ubuntu 20.04 / 22.04 / 24.04 (including containers without systemd, root or sudo user)
#
# Usage:
#   bash scripts/ubuntu-setup.sh                # Installs Python + yt-dlp + ffmpeg + Node.js 22 (full 24/7 standalone bot)
#   bash scripts/ubuntu-setup.sh --backend-only # Installs only Python + yt-dlp + ffmpeg downloader server
#
# Optional non-interactive env vars:
#   TELEGRAM_BOT_TOKEN="..." SUPER_ADMIN_ID="..." bash scripts/ubuntu-setup.sh

BACKEND_ONLY=false
if [[ "${1:-}" == "--backend-only" ]]; then
  BACKEND_ONLY=true
fi

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

INPUT_BOT_TOKEN="${TELEGRAM_BOT_TOKEN:-}"
INPUT_SUPER_ADMIN="${SUPER_ADMIN_ID:-}"

SUDO=""
if [[ "$(id -u)" -ne 0 ]] && command -v sudo >/dev/null 2>&1; then
  SUDO="sudo"
fi

set_env_var() {
  local key="$1"
  local val="$2"
  local file=".env"
  python3 - "$file" "$key" "$val" <<'PY'
import sys, pathlib
p = pathlib.Path(sys.argv[1])
key, val = sys.argv[2], sys.argv[3]
escaped = val.replace("\\", "\\\\").replace('"', '\\"')
line_out = f'{key}="{escaped}"'
lines = p.read_text(encoding="utf-8").splitlines() if p.exists() else []
found = False
for i, line in enumerate(lines):
    if line.startswith(f"{key}="):
        lines[i] = line_out
        found = True
        break
if not found:
    lines.append(line_out)
p.write_text("\n".join(lines) + "\n", encoding="utf-8")
PY
}

get_env_var() {
  local key="$1"
  python3 - ".env" "$key" <<'PY'
import sys, pathlib
p = pathlib.Path(sys.argv[1])
key = sys.argv[2]
if not p.exists():
    sys.exit(0)
for line in p.read_text(encoding="utf-8").splitlines():
    if line.startswith(f"{key}="):
        raw = line.split("=", 1)[1].strip()
        if len(raw) >= 2 and raw[0] == raw[-1] and raw[0] in ('"', "'"):
            raw = raw[1:-1]
        print(raw)
        break
PY
}

echo "==> [1/4] Installing Ubuntu prerequisites (ffmpeg, python3, curl, git, openssl)..."
export DEBIAN_FRONTEND=noninteractive
$SUDO apt-get update -y
$SUDO apt-get install -y --no-install-recommends \
  ca-certificates curl git ffmpeg python3 python3-venv python3-pip openssl

echo "==> [2/4] Setting up isolated Python virtual environment (.venv) with latest yt-dlp, gallery-dl & FastAPI..."
if [[ ! -d .venv ]]; then
  python3 -m venv .venv
fi
.venv/bin/pip install --upgrade pip
.venv/bin/pip install -r requirements.txt
.venv/bin/pip install --upgrade yt-dlp gallery-dl

if [[ "$BACKEND_ONLY" == "false" ]]; then
  echo "==> [3/4] Checking Node.js 22+ & installing bot dependencies..."
  NODE_MAJOR=0
  if command -v node >/dev/null 2>&1; then
    NODE_MAJOR="$(node -v | sed -E 's/^v([0-9]+).*/\1/' || echo 0)"
  fi
  if [[ "$NODE_MAJOR" -lt 22 ]]; then
    # Note: NodeSource's nodejs package bundles npm; never apt-get install npm separately
    curl -fsSL https://deb.nodesource.com/setup_22.x | $SUDO -E bash -
    $SUDO apt-get install -y nodejs
  fi
  if ! command -v npm >/dev/null 2>&1; then
    echo "❌ npm was not found even though node is installed. Reinstalling NodeSource Node.js 22..."
    curl -fsSL https://deb.nodesource.com/setup_22.x | $SUDO -E bash -
    $SUDO apt-get install -y --reinstall nodejs
  fi
  echo "   Node: $(node -v) | npm: $(npm -v)"
  if [[ -f package-lock.json ]]; then
    npm ci --no-audit --no-fund || npm install --no-audit --no-fund
  else
    npm install --no-audit --no-fund
  fi
else
  echo "==> [3/4] Skipping Node.js installation (--backend-only mode)."
fi

echo "==> [4/4] Configuring standalone Ubuntu .env..."
if [[ ! -f .env ]]; then
  cp .env.example .env
fi

EXISTING_SECRET="$(get_env_var PYTHON_BACKEND_SECRET)"
if [[ -z "$EXISTING_SECRET" ]]; then
  RAND_SECRET="$(.venv/bin/python -c 'import secrets; print(secrets.token_hex(24))')"
  set_env_var "PYTHON_BACKEND_SECRET" "$RAND_SECRET"
  echo "   Generated secure PYTHON_BACKEND_SECRET."
fi

set_env_var "BOT_MODE" "polling"
set_env_var "FORCE_POLLING" "true"
set_env_var "FORCE_LOCAL_PYTHON_BACKEND" "true"
set_env_var "PYTHON_BACKEND_URL" "http://127.0.0.1:8000"
set_env_var "DISABLE_BOT_POLLING" "false"

if [[ -n "$INPUT_BOT_TOKEN" ]]; then
  set_env_var "TELEGRAM_BOT_TOKEN" "$INPUT_BOT_TOKEN"
fi
if [[ -n "$INPUT_SUPER_ADMIN" ]]; then
  set_env_var "SUPER_ADMIN_ID" "$INPUT_SUPER_ADMIN"
fi

if [[ "$BACKEND_ONLY" == "false" ]]; then
  CUR_TOKEN="$(get_env_var TELEGRAM_BOT_TOKEN)"
  if [[ -z "$CUR_TOKEN" || "$CUR_TOKEN" == "YOUR_TELEGRAM_BOT_TOKEN" ]]; then
    if [[ -t 0 ]]; then
      echo ""
      read -r -p "🔑 Enter TELEGRAM_BOT_TOKEN (from @BotFather): " PROMPT_TOKEN
      if [[ -n "${PROMPT_TOKEN:-}" ]]; then
        set_env_var "TELEGRAM_BOT_TOKEN" "$PROMPT_TOKEN"
      fi
    fi
  fi

  CUR_ADMIN="$(get_env_var SUPER_ADMIN_ID)"
  if [[ -z "$CUR_ADMIN" || "$CUR_ADMIN" == "YOUR_TELEGRAM_USER_ID" ]]; then
    if [[ -t 0 ]]; then
      read -r -p "👤 Enter SUPER_ADMIN_ID (numeric Telegram ID, optional): " PROMPT_ADMIN
      if [[ -n "${PROMPT_ADMIN:-}" ]]; then
        set_env_var "SUPER_ADMIN_ID" "$PROMPT_ADMIN"
      fi
    fi
  fi
fi

chmod +x scripts/ubuntu-setup.sh scripts/ubuntu-start.sh scripts/ubuntu-watchdog.sh scripts/ubuntu-update.sh 2>/dev/null || true

echo ""
echo "✅ Ubuntu standalone setup complete!"
if [[ "$BACKEND_ONLY" == "true" ]]; then
  echo "   Start backend 24/7: bash scripts/ubuntu-start.sh --backend-only"
else
  echo "   Start full bot + Python downloader 24/7:"
  echo "     bash scripts/ubuntu-start.sh"
fi
