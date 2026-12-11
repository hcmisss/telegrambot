# Universal Social Media Downloader & Telegram Bot — Deployment Guide

This project runs a **single unified backend** shared by both the **Bilingual Web Interface (Persian RTL / English LTR)** and the **Telegram Bot**:

- **TypeScript / Express Server (`src/index.ts`, port `3000`)**: Serves the responsive Web UI (`/`), unified REST endpoints (`/api/downloader/*`), SQLite job/history persistence (`data/bot_state.db`), and the Telegram Bot (`src/bot/telegramBot.ts`).
- **Python FastAPI Microservice (`python_server.py`, port `8000`)**: Executes `yt-dlp`, `gallery-dl`, and `FFmpeg` safely (`shell=False`, DNS-checked SSRF blocking, timeouts, file-size limits, and automatic temporary file cleanup).

> Note: Long-running video/audio downloads and FFmpeg processing require a Linux VPS or Docker host rather than short-lived free serverless functions.

---

## Option 1: Docker Compose (Recommended — Node.js 24 LTS + Python 3 + FFmpeg)

1. Copy `.env.example` to `.env` and fill in your values (never commit `.env`):
   - `TELEGRAM_BOT_TOKEN` (from `@BotFather`)
   - `SUPER_ADMIN_ID` (numeric Telegram user ID)
   - `PYTHON_BACKEND_SECRET` (any long random string, e.g. `openssl rand -hex 24`)
   - Optional: `APP_URL` (your public `https://domain.com` so the Telegram bot can provide secure `/api/downloader/file/:id` links when a file exceeds Telegram's 50 MB Bot API upload cap)
2. Start both services:
   ```bash
   docker compose up -d --build
   ```
3. Optional Redis profile (if scaling external job queues):
   ```bash
   docker compose --profile queue up -d --build
   ```
4. Verify health:
   ```bash
   curl http://127.0.0.1:3000/health
   curl http://127.0.0.1:3000/api/downloader/engines
   ```

---

## Option 2: Ubuntu / Linux VPS Standalone 24/7 Setup (No Docker Required)

Compatible with Ubuntu 20.04 / 22.04 / 24.04 (including containers without `systemd`):

```bash
TELEGRAM_BOT_TOKEN="YOUR_BOT_TOKEN" SUPER_ADMIN_ID="YOUR_NUMERIC_ID" bash scripts/ubuntu-setup.sh
bash scripts/ubuntu-start.sh
```

Useful management commands:
```bash
bash scripts/ubuntu-start.sh --status   # Live PIDs + :8000 and :3000 health
bash scripts/ubuntu-start.sh --logs     # Recent Python & Bot logs
bash scripts/ubuntu-start.sh --stop     # Cleanly stop both supervisors
```

---

## Unified REST API Endpoints

- `GET /` — Bilingual Web Downloader interface (returns JSON health when requested without `Accept: text/html`)
- `GET /health` — Service health & uptime status
- `GET /api/downloader/engines` — Live availability of `yt-dlp`, `gallery-dl`, `FFmpeg`, and built-in HTTP fallback
- `POST /api/downloader/info` — Analyze public URL (`{ "url": "..." }`) -> returns metadata, thumbnail, duration, platform, formats
- `POST /api/downloader/download` — Enqueue background download (`{ "url": "...", "formatType": "video|audio|gallery", "qualityId": "best_1080" }`)
- `GET /api/downloader/status/:id` — Live progress (`queued` / `downloading` / `processing` / `completed` / `failed`)
- `GET /api/downloader/file/:id` — Secure temporary file download (automatically expires and cleans up after `WEB_FILE_TTL_MS`)
- `GET /api/downloader/history` & `DELETE /api/downloader/history` — SQLite download history
