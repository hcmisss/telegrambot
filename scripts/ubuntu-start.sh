#!/usr/bin/env bash
set -euo pipefail

# 24/7 Standalone Ubuntu Supervisor (works inside containers without systemd & survives SSH exit)
# Usage:
#   bash scripts/ubuntu-start.sh                  # Starts Python downloader (:8000) + Bot & Web UI (:3000) 24/7
#   bash scripts/ubuntu-start.sh --backend-only   # Starts only Python downloader server (:8000)
#   bash scripts/ubuntu-start.sh --restart-python # Restarts only Python downloader server (:8000)
#   bash scripts/ubuntu-start.sh --restart-bot    # Restarts only Bot & Web UI (:3000)
#   bash scripts/ubuntu-start.sh --status         # Shows live PIDs and /health status of both services
#   bash scripts/ubuntu-start.sh --logs           # Shows recent logs of both services
#   bash scripts/ubuntu-start.sh --stop           # Stops all background processes cleanly

MODE="${1:-full}"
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
PID_LOCK_FILE="${PID_LOCK_FILE:-/tmp/telegram-boy.lock}"

is_pid_alive() {
  local pidfile="$1"
  if [[ -f "$pidfile" ]]; then
    local pid
    pid="$(cat "$pidfile" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      echo "$pid"
      return 0
    fi
  fi
  return 1
}

stop_proc() {
  local pidfile="$1"
  if [[ -f "$pidfile" ]]; then
    local pid
    pid="$(cat "$pidfile" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      kill -- "-$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true
    fi
    rm -f "$pidfile"
  fi
}

cleanup_stale_bot_lock() {
  if [[ -f "$PID_LOCK_FILE" ]]; then
    local lock_pid
    lock_pid="$(cat "$PID_LOCK_FILE" 2>/dev/null || true)"
    if [[ -z "$lock_pid" ]] || ! kill -0 "$lock_pid" 2>/dev/null; then
      rm -f "$PID_LOCK_FILE"
    fi
  fi
}

wait_for_health() {
  local url="$1"
  local attempts="${2:-12}"
  local out=""
  for ((i = 1; i <= attempts; i++)); do
    if out="$(curl -fsS --max-time 2 "$url" 2>/dev/null)"; then
      echo "$out"
      return 0
    fi
    sleep 1
  done
  return 1
}

install_watchdog_cron() {
  if ! command -v crontab >/dev/null 2>&1; then
    return 0
  fi
  local cron_cmd="* * * * * /bin/bash $ROOT_DIR/scripts/ubuntu-watchdog.sh >/dev/null 2>&1 # telegram-boy-watchdog"
  local current_cron
  current_cron="$(crontab -l 2>/dev/null || true)"
  if ! grep -Fq "telegram-boy-watchdog" <<< "$current_cron"; then
    (
      printf '%s\n' "$current_cron" | grep -v "telegram-boy-watchdog" || true
      printf '%s\n' "$cron_cmd"
    ) | sed '/^[[:space:]]*$/d' | crontab - 2>/dev/null || true
  fi
}

if [[ "$MODE" == "--status" ]]; then
  echo "================ Ubuntu 24/7 Bot Status ================"
  if py_pid="$(is_pid_alive logs/python-supervisor.pid)"; then
    echo "🟢 Python Supervisor: RUNNING (PID $py_pid)"
  else
    echo "🔴 Python Supervisor: STOPPED"
  fi
  echo -n "   /health (:${PYTHON_SERVER_PORT}): "
  curl -fsS --max-time 3 "http://127.0.0.1:${PYTHON_SERVER_PORT}/health" && echo "" || echo "❌ UNREACHABLE"

  if bot_pid="$(is_pid_alive logs/bot-supervisor.pid)"; then
    echo "🟢 Telegram Bot Supervisor: RUNNING (PID $bot_pid)"
  else
    echo "🔴 Telegram Bot Supervisor: STOPPED"
  fi
  echo -n "   /health (:${BOT_PORT}): "
  curl -fsS --max-time 3 "http://127.0.0.1:${BOT_PORT}/health" && echo "" || echo "❌ UNREACHABLE"

  echo -n "   /api/downloader/engines: "
  curl -fsS --max-time 3 "http://127.0.0.1:${BOT_PORT}/api/downloader/engines" && echo "" || echo "❌ UNREACHABLE"
  echo "========================================================"
  exit 0
fi

if [[ "$MODE" == "--logs" ]]; then
  echo "=== [Python Downloader Log: logs/python-server.log] ==="
  tail -n 35 logs/python-server.log 2>/dev/null || echo "(no python log yet)"
  echo ""
  echo "=== [Telegram Bot Log: logs/telegram-bot.log] ==="
  tail -n 35 logs/telegram-bot.log 2>/dev/null || echo "(no telegram bot log yet)"
  echo ""
  echo "=== [Watchdog Log: logs/watchdog.log] ==="
  tail -n 15 logs/watchdog.log 2>/dev/null || echo "(no watchdog events yet)"
  exit 0
fi

if [[ "$MODE" == "--stop" ]]; then
  stop_proc logs/python-supervisor.pid
  stop_proc logs/bot-supervisor.pid
  pkill -f "python_server.py" 2>/dev/null || true
  pkill -f "src/index.ts" 2>/dev/null || true
  sleep 1
  cleanup_stale_bot_lock
  echo "✅ Stopped all Ubuntu bot & Python downloader processes."
  exit 0
fi

if [[ ! -x ".venv/bin/python" ]]; then
  echo "❌ .venv not found. Run setup first: bash scripts/ubuntu-setup.sh"
  exit 1
fi

if [[ -z "${PYTHON_BACKEND_SECRET:-}" ]]; then
  echo "❌ PYTHON_BACKEND_SECRET is empty in .env. Run: bash scripts/ubuntu-setup.sh"
  exit 1
fi

export PATH="$ROOT_DIR/.venv/bin:$ROOT_DIR/node_modules/.bin:$PATH"
export PYTHON_SERVER_PORT="$PYTHON_SERVER_PORT"
export PYTHON_BACKEND_URL="http://127.0.0.1:${PYTHON_SERVER_PORT}"
export FORCE_LOCAL_PYTHON_BACKEND="true"
export BOT_MODE="polling"
export FORCE_POLLING="true"
export DISABLE_BOT_POLLING="false"
export MAX_WEB_FILE_SIZE_MB="${MAX_WEB_FILE_SIZE_MB:-250}"

# Detach helper: prefers setsid so processes completely ignore SSH disconnect / SIGHUP / SIGPIPE
launch_detached() {
  local script_body="$1"
  local pidfile="$2"
  if command -v setsid >/dev/null 2>&1; then
    setsid bash -c "$script_body" </dev/null >/dev/null 2>&1 &
  else
    nohup bash -c "$script_body" </dev/null >/dev/null 2>&1 &
  fi
  local pid=$!
  echo "$pid" > "$pidfile"
  disown "$pid" 2>/dev/null || true
}

start_python_supervisor() {
  stop_proc logs/python-supervisor.pid
  pkill -f "python_server.py" 2>/dev/null || true
  sleep 1

  launch_detached '
    trap "" HUP PIPE
    while true; do
      if [[ -f logs/python-server.log ]] && [[ $(wc -c < logs/python-server.log 2>/dev/null || echo 0) -gt 10485760 ]]; then
        tail -n 500 logs/python-server.log > logs/python-server.log.tmp && mv logs/python-server.log.tmp logs/python-server.log
      fi
      echo "[$(date -Is)] Starting python_server.py..." >> logs/python-server.log
      .venv/bin/python python_server.py >> logs/python-server.log 2>&1 || true
      echo "[$(date -Is)] python_server.py exited; restarting in 3s..." >> logs/python-server.log
      sleep 3
    done
  ' logs/python-supervisor.pid

  echo "==> Checking Python Downloader Server (127.0.0.1:${PYTHON_SERVER_PORT})..."
  if py_health="$(wait_for_health "http://127.0.0.1:${PYTHON_SERVER_PORT}/health" 12)"; then
    echo "🟢 $py_health"
  else
    echo "⚠️ Python server still starting... check logs/python-server.log"
  fi
}

start_bot_supervisor() {
  if [[ -z "${TELEGRAM_BOT_TOKEN:-}" || "${TELEGRAM_BOT_TOKEN}" == "YOUR_TELEGRAM_BOT_TOKEN" ]]; then
    echo ""
    echo "⚠️ TELEGRAM_BOT_TOKEN is not set in .env yet — only the Python downloader server was started."
    echo "   Set it with:"
    echo "     TELEGRAM_BOT_TOKEN=\"YOUR_REAL_TOKEN\" bash scripts/ubuntu-setup.sh && bash scripts/ubuntu-start.sh"
    return 0
  fi

  stop_proc logs/bot-supervisor.pid
  pkill -f "src/index.ts" 2>/dev/null || true
  sleep 1
  cleanup_stale_bot_lock

  local tsx_cmd="./node_modules/.bin/tsx"
  if [[ ! -x "$tsx_cmd" ]]; then
    tsx_cmd="npx tsx"
  fi

  launch_detached "
    trap '' HUP PIPE
    while true; do
      if [[ -f logs/telegram-bot.log ]] && [[ \$(wc -c < logs/telegram-bot.log 2>/dev/null || echo 0) -gt 10485760 ]]; then
        tail -n 500 logs/telegram-bot.log > logs/telegram-bot.log.tmp && mv logs/telegram-bot.log.tmp logs/telegram-bot.log
      fi
      rm -f \"$PID_LOCK_FILE\" 2>/dev/null || true
      echo \"[\$(date -Is)] Starting standalone Telegram Bot + Web UI (Long-Polling)...\" >> logs/telegram-bot.log
      $tsx_cmd src/index.ts >> logs/telegram-bot.log 2>&1 || true
      echo \"[\$(date -Is)] Telegram Bot exited; restarting in 4s...\" >> logs/telegram-bot.log
      sleep 4
    done
  " logs/bot-supervisor.pid

  echo "==> Checking Standalone Telegram Bot & Web UI (127.0.0.1:${BOT_PORT})..."
  if bot_health="$(wait_for_health "http://127.0.0.1:${BOT_PORT}/health" 15)"; then
    echo "🟢 $bot_health"
  else
    echo "⚠️ Telegram Bot still starting... run: bash scripts/ubuntu-start.sh --logs"
  fi
}

if [[ "$MODE" == "--restart-python" ]]; then
  start_python_supervisor
  exit 0
fi

if [[ "$MODE" == "--restart-bot" ]]; then
  start_bot_supervisor
  exit 0
fi

# Full start (or --backend-only)
start_python_supervisor
if [[ "$MODE" != "--backend-only" ]]; then
  start_bot_supervisor
fi

install_watchdog_cron

echo ""
echo "=================================================================="
echo "✅ ربات تلگرام، وب‌سایت دانلودر و موتور پایتون ۲۴ ساعته روشن شدند!"
echo "   • بدون هیچ وابستگی به AI Studio و مقاوم در برابر بسته شدن SSH"
echo "   • اتصال محلی yt-dlp + gallery-dl + ffmpeg: http://127.0.0.1:${PYTHON_SERVER_PORT}"
echo "   • وب‌سایت و API دانلودر:                   http://127.0.0.1:${BOT_PORT}"
echo "   • بررسی وضعیت زنده: bash scripts/ubuntu-start.sh --status"
echo "   • مشاهده لاگ‌ها:     bash scripts/ubuntu-start.sh --logs"
echo "   • توقف کامل:         bash scripts/ubuntu-start.sh --stop"
echo "=================================================================="
