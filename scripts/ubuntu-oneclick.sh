#!/usr/bin/env bash
set -euo pipefail

echo "=================================================================="
echo "🐧 نصب و راه‌اندازی خودکار سرور اوبونتو (بدون نیاز به گیت‌هاب)"
echo "=================================================================="

SUDO=""
if [[ "${EUID:-$(id -u)}" -ne 0 ]] && command -v sudo >/dev/null 2>&1; then
  SUDO="sudo"
fi

echo "==> [1/4] نصب پیش‌نیازهای سیستم (Python 3, FFmpeg, curl)..."
$SUDO apt-get update -y
$SUDO apt-get install -y python3 python3-venv python3-pip ffmpeg curl ca-certificates openssl

WORKDIR="$HOME/telegrambot-ubuntu"
mkdir -p "$WORKDIR/logs"
cd "$WORKDIR"

echo "==> [2/4] ساخت محیط پایتون و نصب yt-dlp + FastAPI + Uvicorn..."
if [[ ! -d ".venv" ]]; then
  python3 -m venv .venv
fi
.venv/bin/pip install --upgrade pip
.venv/bin/pip install --upgrade "fastapi>=0.110.0" "uvicorn>=0.28.0" "yt-dlp>=2024.3.10"

echo "==> [3/4] ساخت فایل سرور دانلودر (python_server.py)..."
cat << 'PYEOF' > "$WORKDIR/python_server.py"
import glob
import hmac
import ipaddress
import json
import os
import shutil
import socket
import subprocess
import time
import uuid
from urllib.parse import urlparse

import uvicorn
from fastapi import Body, FastAPI, Header, HTTPException
from fastapi.responses import FileResponse

app = FastAPI(title="Telegram Bot Ubuntu Python Downloader Server", version="2.1.0")

DOWNLOAD_DIR = os.path.realpath(os.environ.get("DOWNLOAD_DIR", "/tmp/python_downloads"))
MAX_FILE_SIZE_MB = max(5, min(50, int(os.environ.get("MAX_FILE_SIZE_MB", "48"))))
FILE_TTL_SECONDS = max(60, int(os.environ.get("FILE_TTL_SECONDS", "600")))
os.makedirs(DOWNLOAD_DIR, exist_ok=True)


def get_backend_secret() -> str:
    return os.environ.get("PYTHON_BACKEND_SECRET", "").strip()


def verify_auth(authorization: str | None, x_backend_secret: str | None) -> None:
    expected = get_backend_secret()
    if not expected:
        raise HTTPException(
            status_code=503,
            detail="PYTHON_BACKEND_SECRET is not configured on the Ubuntu server.",
        )

    provided = ""
    if authorization and authorization.lower().startswith("bearer "):
        provided = authorization[7:].strip()
    elif x_backend_secret:
        provided = x_backend_secret.strip()

    if not provided or not hmac.compare_digest(provided, expected):
        raise HTTPException(status_code=401, detail="Unauthorized")


def _is_blocked_ip(ip_str: str) -> bool:
    try:
        ip = ipaddress.ip_address(ip_str)
        return (
            ip.is_private
            or ip.is_loopback
            or ip.is_link_local
            or ip.is_multicast
            or ip.is_reserved
            or ip.is_unspecified
        )
    except ValueError:
        return True


def validate_public_http_url(raw_url: str) -> str:
    cleaned = (raw_url or "").strip()
    if not cleaned or cleaned.startswith("-"):
        raise HTTPException(status_code=400, detail="Invalid URL")

    parsed = urlparse(cleaned)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise HTTPException(status_code=400, detail="Only public http/https URLs are allowed")

    host = parsed.hostname.lower().strip("[]")
    if host in ("localhost", "0.0.0.0", "::1") or host.endswith((".local", ".internal")):
        raise HTTPException(status_code=400, detail="Internal network URLs are blocked")

    try:
        if _is_blocked_ip(host):
            raise HTTPException(status_code=400, detail="Private or loopback IP addresses are blocked")
    except HTTPException:
        raise
    except Exception:
        pass

    try:
        infos = socket.getaddrinfo(host, parsed.port or (443 if parsed.scheme == "https" else 80), proto=socket.IPPROTO_TCP)
        if not infos:
            raise HTTPException(status_code=400, detail="Hostname could not be resolved")
        for info in infos:
            addr = info[4][0]
            if _is_blocked_ip(addr):
                raise HTTPException(status_code=400, detail="Target host resolves to a private network address")
    except HTTPException:
        raise
    except socket.gaierror:
        raise HTTPException(status_code=400, detail="Hostname could not be resolved")

    return cleaned


def cleanup_old_files() -> None:
    now = time.time()
    try:
        for entry in os.scandir(DOWNLOAD_DIR):
            if not entry.is_file():
                continue
            try:
                if now - entry.stat().st_mtime > FILE_TTL_SECONDS:
                    os.unlink(entry.path)
            except OSError:
                pass
    except OSError:
        pass


def get_yt_dlp_bin() -> str:
    return shutil.which("yt-dlp") or "yt-dlp"


@app.get("/health")
def health_check():
    cleanup_old_files()
    yt_dlp_version = "unavailable"
    try:
        res = subprocess.run([get_yt_dlp_bin(), "--version"], capture_output=True, text=True, timeout=5)
        if res.returncode == 0:
            yt_dlp_version = res.stdout.strip()
    except Exception:
        pass

    ffmpeg_available = shutil.which("ffmpeg") is not None
    return {
        "status": "ok",
        "service": "ubuntu-python-downloader",
        "auth_configured": bool(get_backend_secret()),
        "yt_dlp_version": yt_dlp_version,
        "ffmpeg_available": ffmpeg_available,
        "max_file_size_mb": MAX_FILE_SIZE_MB,
    }


@app.post("/download")
def download_media(
    payload: dict = Body(...),
    authorization: str | None = Header(default=None),
    x_backend_secret: str | None = Header(default=None),
):
    verify_auth(authorization, x_backend_secret)
    cleanup_old_files()

    raw_url = str(payload.get("url") or "").strip()
    quality = str(payload.get("quality") or "best").strip().lower()
    req_max_mb = payload.get("max_size_mb")
    max_mb = MAX_FILE_SIZE_MB
    if isinstance(req_max_mb, (int, float)) and 5 <= req_max_mb <= 50:
        max_mb = int(req_max_mb)

    safe_url = validate_public_http_url(raw_url)
    task_id = uuid.uuid4().hex[:12]
    output_template = os.path.join(DOWNLOAD_DIR, f"{task_id}.%(ext)s")
    max_bytes = max_mb * 1024 * 1024

    ffmpeg_ok = shutil.which("ffmpeg") is not None
    common_flags = [
        get_yt_dlp_bin(),
        "--no-playlist",
        "--no-warnings",
        "--restrict-filenames",
        "--max-filesize",
        f"{max_mb}M",
        "--write-info-json",
        "--output",
        output_template,
    ]

    if quality in ("best_audio", "standard_audio", "audio", "mp3"):
        if ffmpeg_ok:
            cmd = [
                *common_flags,
                "-f",
                "bestaudio/best",
                "--extract-audio",
                "--audio-format",
                "mp3",
                "--audio-quality",
                "320K",
                "--",
                safe_url,
            ]
        else:
            cmd = [*common_flags, "-f", "bestaudio[ext=m4a]/bestaudio/best", "--", safe_url]
    else:
        if ffmpeg_ok:
            fmt = (
                f"bestvideo[height<=1080][filesize<={max_mb - 4}M][ext=mp4]+bestaudio[ext=m4a]/"
                f"bestvideo[height<=720][filesize<={max_mb - 4}M][ext=mp4]+bestaudio[ext=m4a]/"
                f"best[filesize<={max_mb}M][ext=mp4]/best[height<=720][ext=mp4]/best"
            )
            cmd = [*common_flags, "-f", fmt, "--merge-output-format", "mp4", "--", safe_url]
        else:
            cmd = [*common_flags, "-f", "best[ext=mp4]/best", "--", safe_url]

    try:
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=120, shell=False)
        media_files = [
            f for f in glob.glob(os.path.join(DOWNLOAD_DIR, f"{task_id}.*")) if not f.endswith(".info.json")
        ]

        if result.returncode != 0 or not media_files:
            fallback_fmt = "bestaudio/best" if quality in ("best_audio", "audio", "mp3") else "best[height<=480][ext=mp4]/best[ext=mp4]/best"
            fallback_cmd = [*common_flags, "-f", fallback_fmt, "--", safe_url]
            result = subprocess.run(fallback_cmd, capture_output=True, text=True, timeout=90, shell=False)
            media_files = [
                f for f in glob.glob(os.path.join(DOWNLOAD_DIR, f"{task_id}.*")) if not f.endswith(".info.json")
            ]

        if result.returncode != 0 or not media_files:
            err_tail = (result.stderr or result.stdout or "Download failed")[-240:].strip()
            raise HTTPException(status_code=502, detail=f"yt-dlp failed: {err_tail}")

        filepath = os.path.realpath(media_files[0])
        if not filepath.startswith(DOWNLOAD_DIR + os.sep):
            raise HTTPException(status_code=500, detail="Invalid output path")

        filesize = os.path.getsize(filepath)
        if filesize > max_bytes:
            try:
                os.unlink(filepath)
            except OSError:
                pass
            raise HTTPException(status_code=413, detail=f"File exceeds {max_mb} MB Telegram limit")

        title = "Downloaded Media"
        uploader = "Unknown"
        duration = 0
        info_files = glob.glob(os.path.join(DOWNLOAD_DIR, f"{task_id}*.info.json"))
        if info_files:
            try:
                with open(info_files[0], "r", encoding="utf-8") as fh:
                    meta = json.load(fh)
                    title = str(meta.get("title") or title)[:160]
                    uploader = str(meta.get("uploader") or meta.get("channel") or uploader)[:100]
                    duration = int(meta.get("duration") or 0)
            except Exception:
                pass
            for jf in info_files:
                try:
                    os.unlink(jf)
                except OSError:
                    pass

        filename = os.path.basename(filepath)
        ext = os.path.splitext(filename)[1].lstrip(".").lower() or "mp4"

        return {
            "success": True,
            "task_id": task_id,
            "filename": filename,
            "ext": ext,
            "title": title,
            "uploader": uploader,
            "duration": duration,
            "file_size_bytes": filesize,
            "download_url": f"/files/{filename}",
        }
    except HTTPException:
        raise
    except subprocess.TimeoutExpired:
        raise HTTPException(status_code=504, detail="Download timed out")
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)[:200])


@app.get("/files/{filename}")
def get_downloaded_file(
    filename: str,
    authorization: str | None = Header(default=None),
    x_backend_secret: str | None = Header(default=None),
):
    verify_auth(authorization, x_backend_secret)
    safe_name = os.path.basename(filename)
    if not safe_name or safe_name in (".", "..") or safe_name.endswith(".info.json"):
        raise HTTPException(status_code=400, detail="Invalid filename")

    resolved = os.path.realpath(os.path.join(DOWNLOAD_DIR, safe_name))
    if not resolved.startswith(DOWNLOAD_DIR + os.sep) or not os.path.isfile(resolved):
        raise HTTPException(status_code=404, detail="File not found")

    return FileResponse(resolved, filename=safe_name)


if __name__ == "__main__":
    host = os.environ.get("PYTHON_SERVER_HOST", "0.0.0.0")
    port = int(os.environ.get("PYTHON_SERVER_PORT", os.environ.get("PORT", "8000")))
    uvicorn.run("python_server:app", host=host, port=port, reload=False)
PYEOF

echo "==> [4/4] تولید کلید امنیتی و اجرای ۲۴ ساعته در پس‌زمینه..."
if [[ ! -f "$WORKDIR/.secret" ]]; then
  openssl rand -hex 24 > "$WORKDIR/.secret"
fi
export PYTHON_BACKEND_SECRET="$(cat "$WORKDIR/.secret")"
export PYTHON_SERVER_PORT="${PYTHON_SERVER_PORT:-8000}"

if [[ -f "$WORKDIR/logs/python-supervisor.pid" ]]; then
  OLD_PID="$(cat "$WORKDIR/logs/python-supervisor.pid" 2>/dev/null || true)"
  if [[ -n "$OLD_PID" ]]; then
    kill "$OLD_PID" 2>/dev/null || true
  fi
fi
pkill -f "python_server.py" 2>/dev/null || true

nohup bash -c "
  cd '$WORKDIR'
  export PYTHON_BACKEND_SECRET='$PYTHON_BACKEND_SECRET'
  export PYTHON_SERVER_PORT='$PYTHON_SERVER_PORT'
  export PATH=\"$WORKDIR/.venv/bin:\$PATH\"
  while true; do
    .venv/bin/python python_server.py >> logs/python-server.log 2>&1 || true
    sleep 3
  done
" >/dev/null 2>&1 &
echo $! > "$WORKDIR/logs/python-supervisor.pid"

sleep 2
echo "==> تست سلامت سرور دانلودر:"
curl -fsS "http://127.0.0.1:${PYTHON_SERVER_PORT}/health" && echo "" || echo "⚠️ در حال راه‌اندازی..."

SERVER_IP="$(curl -fsSL --max-time 4 https://api.ipify.org 2>/dev/null || hostname -I 2>/dev/null | awk '{print $1}' || echo 'YOUR_SERVER_IP')"

echo ""
echo "=================================================================="
echo "✅ سرور اوبونتو با موفقیت راه‌اندازی شد و ۲۴ ساعته روشن است!"
echo "------------------------------------------------------------------"
echo "👇 این خط را کپی کنید و در تلگرام (/admin ➔ 🐧 اتصال سرور اوبونتو) بفرستید:"
echo ""
echo "http://${SERVER_IP}:${PYTHON_SERVER_PORT}|${PYTHON_BACKEND_SECRET}"
echo ""
echo "=================================================================="
