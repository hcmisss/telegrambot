#!/usr/bin/env bash
set -euo pipefail

# Lightweight 24/7 health watchdog for Ubuntu VPS / containers.
# Checks both Python downloader (:8000) and Telegram Bot + Web UI (:3000)
# and restarts ONLY whichever service is unresponsive.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

mkdir -p logs

if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi

PYTHON_SERVER_PORT="${PYTHON_SERVER_PORT:-8000}"
BOT_PORT="${PORT:-3000}"
WATCHDOG_LOG="logs/watchdog.log"

if [[ -f "$WATCHDOG_LOG" ]] && [[ $(wc -c < "$WATCHDOG_LOG" 2>/dev/null || echo 0) -gt 2097152 ]]; then
  tail -n 300 "$WATCHDOG_LOG" > "${WATCHDOG_LOG}.tmp" && mv "${WATCHDOG_LOG}.tmp" "$WATCHDOG_LOG"
fi

if ! curl -fsS --max-time 4 "http://127.0.0.1:${PYTHON_SERVER_PORT}/health" >/dev/null 2>&1; then
  echo "[$(date -Is)] Watchdog: Python downloader :${PYTHON_SERVER_PORT} unreachable — restarting..." >> "$WATCHDOG_LOG"
  bash "$ROOT_DIR/scripts/ubuntu-start.sh" --restart-python >> "$WATCHDOG_LOG" 2>&1 || true
fi

if [[ -n "${TELEGRAM_BOT_TOKEN:-}" && "${TELEGRAM_BOT_TOKEN}" != "YOUR_TELEGRAM_BOT_TOKEN" ]]; then
  if ! curl -fsS --max-time 4 "http://127.0.0.1:${BOT_PORT}/health" >/dev/null 2>&1; then
    echo "[$(date -Is)] Watchdog: Bot/Web :${BOT_PORT} unreachable — restarting..." >> "$WATCHDOG_LOG"
    bash "$ROOT_DIR/scripts/ubuntu-start.sh" --restart-bot >> "$WATCHDOG_LOG" 2>&1 || true
  fi
fi
