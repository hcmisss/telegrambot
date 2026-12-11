import glob
import hmac
import ipaddress
import json
import os
import re
import shutil
import socket
import subprocess
import time
import uuid
import zipfile
from urllib.parse import urlparse

import uvicorn
from fastapi import Body, FastAPI, Header, HTTPException
from fastapi.responses import FileResponse

app = FastAPI(title="Universal Social Media Downloader Python Microservice", version="3.1.0")

DOWNLOAD_DIR = os.path.realpath(os.environ.get("DOWNLOAD_DIR", "/tmp/python_downloads"))
MAX_FILE_SIZE_MB = max(5, min(500, int(os.environ.get("MAX_FILE_SIZE_MB", "250"))))
DEFAULT_TELEGRAM_SIZE_MB = max(5, min(50, int(os.environ.get("TELEGRAM_MAX_FILE_SIZE_MB", "48"))))
FILE_TTL_SECONDS = max(60, int(os.environ.get("FILE_TTL_SECONDS", "900")))
os.makedirs(DOWNLOAD_DIR, exist_ok=True)

BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

GALLERY_FIRST_HOSTS = (
    "pinterest.",
    "pin.it",
    "tumblr.com",
    "imgur.com",
    "flickr.com",
    "deviantart.com",
    "artstation.com",
    "pixiv.net",
)


def get_backend_secret() -> str:
    return os.environ.get("PYTHON_BACKEND_SECRET", "").strip()


def verify_auth(authorization: str | None, x_backend_secret: str | None) -> None:
    expected = get_backend_secret()
    if not expected:
        raise HTTPException(
            status_code=503,
            detail="PYTHON_BACKEND_SECRET is not configured on the Python downloader service.",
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
        infos = socket.getaddrinfo(
            host,
            parsed.port or (443 if parsed.scheme == "https" else 80),
            proto=socket.IPPROTO_TCP,
        )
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
            try:
                if now - entry.stat().st_mtime > FILE_TTL_SECONDS:
                    if entry.is_dir():
                        shutil.rmtree(entry.path, ignore_errors=True)
                    else:
                        os.unlink(entry.path)
            except OSError:
                pass
    except OSError:
        pass


def get_yt_dlp_bin() -> str | None:
    return shutil.which("yt-dlp")


def get_gallery_dl_bin() -> str | None:
    return shutil.which("gallery-dl")


def _extract_version(binary: str | None) -> str:
    if not binary:
        return "unavailable"
    try:
        res = subprocess.run([binary, "--version"], capture_output=True, text=True, timeout=5, shell=False)
        if res.returncode == 0:
            return (res.stdout or res.stderr).strip().splitlines()[0][:64]
    except Exception:
        pass
    return "unavailable"


def _is_gallery_preferred(url: str) -> bool:
    host = (urlparse(url).hostname or "").lower()
    return any(h in host for h in GALLERY_FIRST_HOSTS)


def _is_youtube_target(target: str) -> bool:
    low = (target or "").lower()
    return low.startswith("ytsearch") or "youtube.com" in low or "youtu.be" in low


def _is_instagram_target(target: str) -> bool:
    return "instagram.com" in (target or "").lower()


def _find_cookie_file(target: str) -> str | None:
    cwd = os.getcwd()
    if _is_youtube_target(target):
        for p in (os.path.join(cwd, "youtube_cookies.txt"), "/tmp/youtube_cookies.txt"):
            if os.path.isfile(p) and os.path.getsize(p) > 20:
                return p
    if _is_instagram_target(target):
        for p in (os.path.join(cwd, "instagram_cookies.txt"), "/tmp/instagram_cookies.txt"):
            if os.path.isfile(p) and os.path.getsize(p) > 20:
                return p
    return None


def _base_yt_dlp_flags(yt_bin: str, target: str, use_cookies: bool = True, yt_clients: str | None = None) -> list[str]:
    flags = [
        yt_bin,
        "--no-playlist",
        "--no-warnings",
        "--force-ipv4",
        "--geo-bypass",
        "--no-check-certificates",
        "--retries",
        "3",
        "--fragment-retries",
        "3",
        "--socket-timeout",
        "20",
        "--user-agent",
        BROWSER_UA,
    ]
    if _is_youtube_target(target):
        clients = yt_clients or "android,ios,tv_embedded,web"
        flags.extend(["--extractor-args", f"youtube:player_client={clients}"])
    if use_cookies:
        cookie_path = _find_cookie_file(target)
        if cookie_path:
            flags.extend(["--cookies", cookie_path])
    return flags


def _is_html_file(path: str) -> bool:
    try:
        with open(path, "rb") as fh:
            head = fh.read(256).lstrip().lower()
        return head.startswith((b"<!doctype", b"<html", b"<head", b"<script", b"<body", b"<?xml"))
    except OSError:
        return True


def _collect_task_media_files(task_id: str) -> list[str]:
    found = []
    for f in glob.glob(os.path.join(DOWNLOAD_DIR, f"{task_id}.*")):
        if f.endswith(".info.json") or f.endswith(".part") or f.endswith(".ytdl"):
            continue
        if os.path.isfile(f) and os.path.getsize(f) > 0 and not _is_html_file(f):
            found.append(f)
    return sorted(found, key=lambda p: os.path.getsize(p), reverse=True)


def _cleanup_task_artifacts(task_id: str) -> None:
    for f in glob.glob(os.path.join(DOWNLOAD_DIR, f"{task_id}*")):
        try:
            if os.path.isdir(f):
                shutil.rmtree(f, ignore_errors=True)
            else:
                os.unlink(f)
        except OSError:
            pass


@app.get("/health")
def health_check():
    cleanup_old_files()
    yt_dlp_version = _extract_version(get_yt_dlp_bin())
    gallery_dl_version = _extract_version(get_gallery_dl_bin())
    ffmpeg_available = shutil.which("ffmpeg") is not None
    return {
        "status": "ok",
        "service": "ubuntu-python-downloader",
        "auth_configured": bool(get_backend_secret()),
        "yt_dlp_version": yt_dlp_version,
        "gallery_dl_version": gallery_dl_version,
        "ffmpeg_available": ffmpeg_available,
        "max_file_size_mb": MAX_FILE_SIZE_MB,
        "telegram_max_file_size_mb": DEFAULT_TELEGRAM_SIZE_MB,
    }


@app.post("/info")
def inspect_media_info(
    payload: dict = Body(...),
    authorization: str | None = Header(default=None),
    x_backend_secret: str | None = Header(default=None),
):
    verify_auth(authorization, x_backend_secret)
    cleanup_old_files()

    raw_url = str(payload.get("url") or "").strip()
    safe_url = validate_public_http_url(raw_url)
    yt_bin = get_yt_dlp_bin()
    gdl_bin = get_gallery_dl_bin()

    if yt_bin and not _is_gallery_preferred(safe_url):
        for attempt_clients, use_cookies in (("android,ios,web", True), ("ios,tv_embedded,web", False)):
            try:
                cmd = [
                    *_base_yt_dlp_flags(yt_bin, safe_url, use_cookies=use_cookies, yt_clients=attempt_clients),
                    "--dump-single-json",
                    "--skip-download",
                    "--",
                    safe_url,
                ]
                res = subprocess.run(cmd, capture_output=True, text=True, timeout=35, shell=False)
                if res.returncode == 0 and res.stdout.strip():
                    meta = json.loads(res.stdout)
                    raw_formats = meta.get("formats") or []
                    clean_formats = []
                    for f in raw_formats:
                        if not isinstance(f, dict):
                            continue
                        fid = str(f.get("format_id") or "")
                        if not fid or not re.match(r"^[a-zA-Z0-9_+-]{1,32}$", fid):
                            continue
                        clean_formats.append({
                            "format_id": fid,
                            "ext": str(f.get("ext") or ""),
                            "height": f.get("height") if isinstance(f.get("height"), int) else None,
                            "width": f.get("width") if isinstance(f.get("width"), int) else None,
                            "vcodec": str(f.get("vcodec") or "none"),
                            "acodec": str(f.get("acodec") or "none"),
                            "filesize": f.get("filesize"),
                            "filesize_approx": f.get("filesize_approx"),
                            "tbr": f.get("tbr"),
                            "abr": f.get("abr"),
                            "format_note": str(f.get("format_note") or "")[:40],
                        })
                    return {
                        "success": True,
                        "engine": "yt-dlp",
                        "title": str(meta.get("title") or "Downloaded Media")[:200],
                        "uploader": str(meta.get("uploader") or meta.get("channel") or meta.get("extractor_key") or "Unknown")[:120],
                        "thumbnail": str(meta.get("thumbnail") or ""),
                        "duration": int(meta.get("duration") or 0),
                        "extractor": str(meta.get("extractor_key") or meta.get("extractor") or ""),
                        "is_gallery": False,
                        "gallery_count": 0,
                        "formats": clean_formats,
                    }
            except Exception:
                continue

    if gdl_bin:
        try:
            cmd = [gdl_bin, "--range", "1-20", "--dump-json", "--", safe_url]
            res = subprocess.run(cmd, capture_output=True, text=True, timeout=30, shell=False)
            if res.returncode == 0 and res.stdout.strip():
                data = json.loads(res.stdout)
                items = []
                title = "Image Gallery"
                uploader = "Gallery"
                thumb = ""
                if isinstance(data, list):
                    for entry in data:
                        if isinstance(entry, list) and len(entry) >= 2:
                            if entry[0] == 3 and isinstance(entry[1], str):
                                items.append(entry[1])
                                if not thumb:
                                    thumb = entry[1]
                            if len(entry) >= 3 and isinstance(entry[2], dict):
                                meta = entry[2]
                                if title == "Image Gallery":
                                    title = str(meta.get("title") or meta.get("description") or meta.get("post_title") or title)[:160]
                                if uploader == "Gallery":
                                    uploader = str(meta.get("username") or meta.get("author") or meta.get("blog_name") or uploader)[:100]
                if items:
                    return {
                        "success": True,
                        "engine": "gallery-dl",
                        "title": title,
                        "uploader": uploader,
                        "thumbnail": thumb,
                        "duration": 0,
                        "extractor": "gallery-dl",
                        "is_gallery": True,
                        "gallery_count": len(items),
                        "formats": [],
                    }
        except Exception:
            pass

    raise HTTPException(status_code=422, detail="Could not extract media metadata with yt-dlp or gallery-dl.")


def _download_with_gallery_dl(safe_url: str, task_id: str, max_bytes: int):
    gdl_bin = get_gallery_dl_bin()
    if not gdl_bin:
        raise HTTPException(status_code=503, detail="gallery-dl is not installed on the Python server.")

    task_dir = os.path.realpath(os.path.join(DOWNLOAD_DIR, f"gal_{task_id}"))
    if not task_dir.startswith(DOWNLOAD_DIR + os.sep):
        raise HTTPException(status_code=500, detail="Invalid gallery output directory")
    os.makedirs(task_dir, exist_ok=True)

    try:
        cmd = [
            gdl_bin,
            "--no-mtime",
            "--range",
            "1-25",
            "-D",
            task_dir,
            "--",
            safe_url,
        ]
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=120, shell=False)
        files = []
        for root, _dirs, names in os.walk(task_dir):
            for n in sorted(names):
                fp = os.path.realpath(os.path.join(root, n))
                if fp.startswith(task_dir + os.sep) and os.path.isfile(fp):
                    files.append(fp)

        if res.returncode != 0 or not files:
            err_tail = (res.stderr or res.stdout or "gallery-dl download failed")[-240:].strip()
            raise HTTPException(status_code=502, detail=f"gallery-dl failed: {err_tail}")

        if len(files) == 1:
            single = files[0]
            ext = os.path.splitext(single)[1].lstrip(".").lower() or "jpg"
            dest = os.path.realpath(os.path.join(DOWNLOAD_DIR, f"{task_id}.{ext}"))
            shutil.move(single, dest)
            filesize = os.path.getsize(dest)
            if filesize > max_bytes:
                os.unlink(dest)
                raise HTTPException(status_code=413, detail="Gallery file exceeds configured size limit")
            return {
                "success": True,
                "engine": "gallery-dl",
                "task_id": task_id,
                "filename": os.path.basename(dest),
                "ext": ext,
                "title": "Downloaded Image",
                "uploader": "Gallery",
                "duration": 0,
                "file_size_bytes": filesize,
                "download_url": f"/files/{os.path.basename(dest)}",
            }

        zip_path = os.path.realpath(os.path.join(DOWNLOAD_DIR, f"{task_id}.zip"))
        total_written = 0
        with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            for idx, fp in enumerate(files, start=1):
                sz = os.path.getsize(fp)
                if total_written + sz > max_bytes:
                    break
                ext = os.path.splitext(fp)[1].lower() or ".jpg"
                zf.write(fp, arcname=f"item_{idx:02d}{ext}")
                total_written += sz

        filesize = os.path.getsize(zip_path)
        return {
            "success": True,
            "engine": "gallery-dl",
            "task_id": task_id,
            "filename": os.path.basename(zip_path),
            "ext": "zip",
            "title": f"Gallery Album ({len(files)} items)",
            "uploader": "Gallery",
            "duration": 0,
            "file_size_bytes": filesize,
            "download_url": f"/files/{os.path.basename(zip_path)}",
        }
    finally:
        shutil.rmtree(task_dir, ignore_errors=True)


def _normalize_match_tokens(raw: str) -> list[str]:
    stop = {"the", "and", "feat", "ft", "official", "audio", "video", "lyrics", "lyric", "hd", "hq", "music", "topic", "a", "an", "of", "in", "to"}
    cleaned = re.sub(r"[^\w\s]", " ", (raw or "").lower())
    return [w for w in cleaned.split() if len(w) >= 2 and w not in stop]


def _score_yt_search_entry(
    entry: dict,
    expected_title: str,
    expected_artist: str,
    expected_duration: int,
) -> int:
    cand_title = str(entry.get("title") or "")
    cand_channel = str(entry.get("channel") or entry.get("uploader") or "")
    cand_combined = f"{cand_title} {cand_channel}".lower()
    cand_title_low = cand_title.lower()
    exp_title_low = (expected_title or "").lower()

    score = 0
    title_tokens = _normalize_match_tokens(expected_title)
    if title_tokens:
        matched = sum(1 for tok in title_tokens if tok in cand_combined)
        ratio = matched / len(title_tokens)
        if ratio == 0:
            return -1000
        if len(title_tokens) >= 2 and ratio < 0.45:
            return -500
        score += round(ratio * 60)

    first_artist = (expected_artist or "").split(",")[0]
    artist_tokens = _normalize_match_tokens(first_artist)
    if artist_tokens and "unknown" not in first_artist.lower():
        matched_a = sum(1 for tok in artist_tokens if tok in cand_combined)
        ratio_a = matched_a / len(artist_tokens)
        score += round(ratio_a * 40) if ratio_a > 0 else -30

    if cand_channel.lower().endswith("- topic") or "vevo" in cand_channel.lower() or "official audio" in cand_title_low:
        score += 12

    unwanted = ("remix", "cover", "nightcore", "slowed", "reverb", "sped up", "karaoke", "instrumental", "8d audio", "reaction", "1 hour", "10 hours", "mashup", "live at", "tutorial")
    for tag in unwanted:
        if tag in cand_title_low and tag not in exp_title_low:
            score -= 45

    cand_dur = int(entry.get("duration") or 0)
    if expected_duration >= 30 and cand_dur > 0:
        diff = abs(expected_duration - cand_dur)
        if diff <= 10:
            score += 35
        elif diff <= 25:
            score += 18
        elif diff <= 45:
            score += 0
        elif diff <= 90:
            score -= 45
        else:
            return -800

    return score


def _pick_best_ytsearch_url(
    yt_bin: str,
    clean_q: str,
    expected_title: str,
    expected_artist: str,
    expected_duration: int,
) -> str:
    if not expected_title and not expected_artist and expected_duration <= 0:
        return f"ytsearch1:{clean_q}"
    try:
        cmd = [
            yt_bin,
            "--flat-playlist",
            "--dump-single-json",
            "--no-warnings",
            "--force-ipv4",
            "--",
            f"ytsearch5:{clean_q}",
        ]
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=18, shell=False)
        if res.returncode == 0 and res.stdout.strip():
            data = json.loads(res.stdout)
            entries = data.get("entries") or []
            best_id = None
            best_score = -20
            for entry in entries:
                if not isinstance(entry, dict):
                    continue
                vid = str(entry.get("id") or "").strip()
                if not re.match(r"^[A-Za-z0-9_-]{11}$", vid):
                    continue
                sc = _score_yt_search_entry(entry, expected_title, expected_artist, expected_duration)
                if sc > best_score:
                    best_score = sc
                    best_id = vid
            if best_id and best_score >= 10:
                return f"https://www.youtube.com/watch?v={best_id}"
    except Exception:
        pass
    return f"ytsearch1:{clean_q}"


@app.post("/download")
def download_media(
    payload: dict = Body(...),
    authorization: str | None = Header(default=None),
    x_backend_secret: str | None = Header(default=None),
):
    verify_auth(authorization, x_backend_secret)
    cleanup_old_files()

    raw_url = str(payload.get("url") or "").strip()
    search_query = str(payload.get("search_query") or "").replace("\r", " ").replace("\n", " ").strip()[:140]
    expected_title = str(payload.get("expected_title") or "").strip()[:140]
    expected_artist = str(payload.get("expected_artist") or "").strip()[:120]
    try:
        expected_duration = max(0, int(payload.get("expected_duration_sec") or 0))
    except (TypeError, ValueError):
        expected_duration = 0
    quality = str(payload.get("quality") or "best").strip().lower()
    requested_engine = str(payload.get("engine") or "auto").strip().lower()
    req_max_mb = payload.get("max_size_mb")
    max_mb = DEFAULT_TELEGRAM_SIZE_MB
    if isinstance(req_max_mb, (int, float)) and 5 <= req_max_mb <= MAX_FILE_SIZE_MB:
        max_mb = int(req_max_mb)

    yt_bin = get_yt_dlp_bin()
    if search_query:
        clean_q = search_query.lstrip("-").strip()
        if len(clean_q) < 2:
            raise HTTPException(status_code=400, detail="Invalid search query")
        safe_url = _pick_best_ytsearch_url(yt_bin, clean_q, expected_title, expected_artist, expected_duration) if yt_bin else f"ytsearch1:{clean_q}"
    else:
        safe_url = validate_public_http_url(raw_url)

    task_id = uuid.uuid4().hex[:12]
    max_bytes = max_mb * 1024 * 1024

    if not search_query and (requested_engine == "gallery-dl" or quality == "gallery"):
        return _download_with_gallery_dl(safe_url, task_id, max_bytes)

    if not yt_bin:
        if not search_query and get_gallery_dl_bin():
            return _download_with_gallery_dl(safe_url, task_id, max_bytes)
        raise HTTPException(status_code=503, detail="yt-dlp is not installed on the Python server.")

    output_template = os.path.join(DOWNLOAD_DIR, f"{task_id}.%(ext)s")
    ffmpeg_ok = shutil.which("ffmpeg") is not None
    is_audio_req = quality in ("best_audio", "standard_audio", "audio", "mp3", "best_audio_m4a")

    def build_cmd(fmt_expr: str, use_cookies: bool, yt_clients: str, audio_extract: bool, target_override: str | None = None) -> list[str]:
        target_arg = target_override or safe_url
        cmd = [
            *_base_yt_dlp_flags(yt_bin, target_arg, use_cookies=use_cookies, yt_clients=yt_clients),
            "--restrict-filenames",
            "--write-info-json",
            "--output",
            output_template,
            "-f",
            fmt_expr,
        ]
        if audio_extract and ffmpeg_ok and quality != "best_audio_m4a":
            bitrate = "128K" if quality == "standard_audio" else "320K"
            cmd.extend(["--extract-audio", "--audio-format", "mp3", "--audio-quality", bitrate])
        elif not is_audio_req and ffmpeg_ok:
            cmd.extend(["--merge-output-format", "mp4"])
        cmd.extend(["--", target_arg])
        return cmd

    size_budget = max(8, max_mb - 4)
    if is_audio_req:
        primary_fmt = "bestaudio[ext=m4a]/bestaudio/best" if quality == "best_audio_m4a" else "bestaudio/best"
        fallback_fmt = "bestaudio/best"
    elif quality == "best_1080":
        primary_fmt = (
            f"bestvideo[height<=1080][filesize<={size_budget}M][ext=mp4]+bestaudio[ext=m4a]/"
            f"bestvideo[height<=720][filesize<={size_budget}M][ext=mp4]+bestaudio[ext=m4a]/"
            f"best[height<=1080][ext=mp4]/best[ext=mp4]/best"
        )
        fallback_fmt = "best[height<=720][ext=mp4]/best[height<=480][ext=mp4]/best"
    elif quality == "best_720":
        primary_fmt = (
            f"bestvideo[height<=720][filesize<={size_budget}M][ext=mp4]+bestaudio[ext=m4a]/"
            f"best[height<=720][ext=mp4]/best[ext=mp4]/best"
        )
        fallback_fmt = "best[height<=480][ext=mp4]/best[ext=mp4]/best"
    elif quality == "best_480":
        primary_fmt = "bestvideo[height<=480][ext=mp4]+bestaudio[ext=m4a]/best[height<=480][ext=mp4]/best"
        fallback_fmt = "best[height<=480]/best"
    elif quality == "best_360":
        primary_fmt = "best[height<=360][ext=mp4]/bestvideo[height<=360]+bestaudio/best"
        fallback_fmt = "best[height<=360]/best"
    elif quality == "best_240":
        primary_fmt = "best[height<=240][ext=mp4]/bestvideo[height<=240]+bestaudio/best"
        fallback_fmt = "best[height<=360]/best"
    else:
        primary_fmt = (
            f"bestvideo[height<=1080][filesize<={size_budget}M][ext=mp4]+bestaudio[ext=m4a]/"
            f"bestvideo[height<=720][filesize<={size_budget}M][ext=mp4]+bestaudio[ext=m4a]/"
            f"best[filesize<={max_mb}M][ext=mp4]/best[height<=720][ext=mp4]/best[ext=mp4]/best"
        )
        fallback_fmt = "best[height<=480][ext=mp4]/best[ext=mp4]/best"

    attempts: list[tuple[str, bool, str, bool, str | None]] = [
        (primary_fmt, True, "android,ios,tv_embedded,web", is_audio_req, None),
        (fallback_fmt, False, "ios,android,web", is_audio_req, None),
        ("best[height<=360][ext=mp4]/best" if not is_audio_req else "bestaudio/best", False, "tv_embedded,android", is_audio_req, None),
    ]
    if search_query:
        clean_sc_q = search_query.lstrip("-").strip()
        attempts.append(("bestaudio/best", False, "", True, f"scsearch1:{clean_sc_q}"))

    last_err = "Download failed"
    filepath = None

    try:
        for fmt_expr, use_cookies, yt_clients, audio_extract, target_override in attempts:
            _cleanup_task_artifacts(task_id)
            cmd = build_cmd(fmt_expr, use_cookies, yt_clients, audio_extract, target_override=target_override)
            result = subprocess.run(cmd, capture_output=True, text=True, timeout=140, shell=False)
            media_files = _collect_task_media_files(task_id)

            if result.returncode == 0 and media_files:
                candidate = os.path.realpath(media_files[0])
                if not candidate.startswith(DOWNLOAD_DIR + os.sep):
                    continue
                if os.path.getsize(candidate) <= max_bytes:
                    filepath = candidate
                    break
                last_err = f"File exceeds {max_mb} MB limit; trying lighter quality"
            else:
                last_err = (result.stderr or result.stdout or last_err)[-260:].strip()

        if not filepath:
            if not search_query and get_gallery_dl_bin():
                _cleanup_task_artifacts(task_id)
                return _download_with_gallery_dl(safe_url, task_id, max_bytes)
            _cleanup_task_artifacts(task_id)
            raise HTTPException(status_code=502, detail=f"yt-dlp failed: {last_err}")

        filesize = os.path.getsize(filepath)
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
            "engine": "yt-dlp",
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
        _cleanup_task_artifacts(task_id)
        raise HTTPException(status_code=504, detail="Download timed out")
    except Exception as exc:
        _cleanup_task_artifacts(task_id)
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
