#!/usr/bin/env bash
set -euo pipefail

# One-command zero-config Ubuntu server updater.
# Safely pulls latest GitHub code WITHOUT touching .env, data/, backups/, .venv/, or cookies.
# Updates yt-dlp, gallery-dl, Node dependencies, and restarts both 24/7 services cleanly.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "==> [1/5] Pulling latest code from GitHub (preserving .env, data/, .venv/, cookies)..."
BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo main)"
if git remote get-url origin >/dev/null 2>&1; then
  git fetch origin "$BRANCH"
  git reset --hard "origin/$BRANCH"
else
  echo "⚠️ No git remote 'origin' configured — skipping git pull."
fi

echo "==> [2/5] Updating Python virtual environment (yt-dlp, gallery-dl, FastAPI)..."
if [[ ! -x ".venv/bin/python" ]]; then
  python3 -m venv .venv
fi
.venv/bin/pip install --upgrade pip >/dev/null
.venv/bin/pip install -r requirements.txt
.venv/bin/pip install --upgrade yt-dlp gallery-dl

echo "==> [3/5] Installing/updating Node.js packages..."
npm install --no-audit --no-fund

echo "==> [4/5] Ensuring scripts are executable & restarting 24/7 services..."
chmod +x scripts/ubuntu-setup.sh scripts/ubuntu-start.sh scripts/ubuntu-watchdog.sh scripts/ubuntu-update.sh 2>/dev/null || true
bash scripts/ubuntu-start.sh

echo "==> [5/5] Verifying live server health & downloader engines..."
bash scripts/ubuntu-start.sh --status

echo ""
echo "✅ بروزرسانی کامل سرور با موفقیت انجام شد و هر دو سرویس ۲۴ ساعته فعال هستند!"
