"""
YT Clip Downloader - native messaging host.

Chrome/Edge start this process when the extension connects. Messages are
length-prefixed JSON over stdin/stdout (Chrome native messaging protocol).
All real work is done by yt-dlp + ffmpeg.

Extension -> host
  {"type": "ping"}
  {"type": "download", "jobId", "url", "mode": "mp3" | "video" | "video+mp3",
   "site": "youtube" | "instagram" | "twitter" | "other",
   "cookies": [chrome.cookies.Cookie, ...] (optional; Instagram / X login),
   "start": float|null, "end": float|null,
   "audioQuality": "320"|"192"|"128", "videoQuality": "best"|"1080"|"720"|"480"|"360"}
  {"type": "cancel", "jobId"}
  {"type": "reveal", "path"}           show a file in Explorer / Finder
  {"type": "openFolder"}               open the download folder

Host -> extension
  {"type": "pong", ...status}
  {"type": "progress", "jobId", "stage", "percent", "speed", "eta", "text"}
  {"type": "done", "jobId", "files": [...]}
  {"type": "error", "jobId", "message"}
  {"type": "cancelled", "jobId"}
"""

import gc
import glob
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import threading
import time
import traceback
from pathlib import Path

import tempfile

HOST_VERSION = "1.2.0"
HERE = Path(__file__).resolve().parent
LOG_FILE = HERE / "host.log"
CONFIG_FILE = HERE / "config.json"

# --- stdio setup -------------------------------------------------------------
# Native messaging needs a binary, untranslated stdout. Anything else that
# writes to stdout (yt-dlp, ffmpeg banners, stray prints) would corrupt the
# stream, so keep the real handle private and point sys.stdout at stderr.
if sys.platform == "win32":
    import msvcrt
    msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
    msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)

_IN = sys.stdin.buffer
_OUT = sys.stdout.buffer
sys.stdout = sys.stderr
_send_lock = threading.Lock()


def log(*parts):
    try:
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(time.strftime("%Y-%m-%d %H:%M:%S ") + " ".join(str(p) for p in parts) + "\n")
    except OSError:
        pass


def send(msg):
    data = json.dumps(msg).encode("utf-8")
    with _send_lock:
        _OUT.write(struct.pack("<I", len(data)))
        _OUT.write(data)
        _OUT.flush()


def read_message():
    raw_len = _IN.read(4)
    if len(raw_len) < 4:
        return None
    (length,) = struct.unpack("<I", raw_len)
    data = _IN.read(length)
    return json.loads(data.decode("utf-8"))


# --- config / tools ----------------------------------------------------------
def load_config():
    cfg = {}
    if CONFIG_FILE.exists():
        try:
            cfg = json.loads(CONFIG_FILE.read_text(encoding="utf-8-sig"))  # PowerShell 5 writes a BOM
        except (OSError, ValueError):
            log("could not read config.json")
    return cfg


CONFIG = load_config()


def tool_path(name):
    """Find ffmpeg/node: config.json first (installer records them), then PATH."""
    configured = CONFIG.get(name)
    if configured and Path(configured).exists():
        return configured
    return shutil.which(name)


SITE_FOLDERS = {"youtube": "YouTube Downloads", "instagram": "Instagram Downloads",
                "twitter": "Twitter Downloads"}


def download_dir(site="youtube"):
    d = (os.environ.get("YT_CLIP_DOWNLOAD_DIR") or CONFIG.get("downloadDir")
         or str(Path.home() / "Downloads" / SITE_FOLDERS.get(site, "Video Downloads")))
    Path(d).mkdir(parents=True, exist_ok=True)
    return d


def write_cookie_file(cookies):
    """Write Chrome cookies (chrome.cookies.getAll objects) as a Netscape
    cookies.txt for yt-dlp. Returns the temp file path, or None."""
    if not cookies:
        return None
    lines = ["# Netscape HTTP Cookie File"]
    for c in cookies:
        domain = c.get("domain") or ""
        if not domain or not c.get("name"):
            continue
        include_sub = "TRUE" if domain.startswith(".") else "FALSE"
        secure = "TRUE" if c.get("secure") else "FALSE"
        expires = int(c.get("expirationDate") or 0)
        lines.append("\t".join([domain, include_sub, c.get("path") or "/", secure, str(expires),
                                c["name"], c.get("value") or ""]))
    fd, path = tempfile.mkstemp(prefix="dl-cookies-", suffix=".txt")
    with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(lines) + "\n")
    return path


def status():
    info = {
        "type": "pong",
        "version": HOST_VERSION,
        "ffmpeg": bool(tool_path("ffmpeg")),
        "node": bool(tool_path("node")),
        "downloadDir": download_dir(),
    }
    try:
        import yt_dlp  # noqa: F401
        from yt_dlp.version import __version__
        info["ytdlp"] = __version__
    except Exception:  # pragma: no cover - reported to the UI
        info["ytdlp"] = None
    return info


# --- helpers -----------------------------------------------------------------
def fmt_time(seconds):
    seconds = int(round(seconds))
    h, rem = divmod(seconds, 3600)
    m, s = divmod(rem, 60)
    return f"{h}h{m:02d}m{s:02d}s" if h else f"{m}m{s:02d}s"


class Cancelled(Exception):
    pass


class NoAudio(Exception):
    pass


class YdlLogger:
    """Route yt-dlp's console output to our log file, never stdout."""

    def __init__(self, job_id):
        self.job_id = job_id
        self.last_error = None

    def debug(self, msg):
        if not msg.startswith("[debug]"):
            log(self.job_id, msg)

    info = debug

    def warning(self, msg):
        log(self.job_id, "WARN", msg)

    def error(self, msg):
        self.last_error = msg
        log(self.job_id, "ERROR", msg)


# --- jobs --------------------------------------------------------------------
_jobs = {}  # jobId -> {"cancel": threading.Event, "proc": Popen|None}


def run_job(msg):
    job_id = msg["jobId"]
    state = _jobs[job_id]
    cancel = state["cancel"]

    try:
        import yt_dlp
        from yt_dlp.utils import download_range_func
    except ImportError:
        send({"type": "error", "jobId": job_id,
              "message": "yt-dlp is not installed. Run: python -m pip install -U \"yt-dlp[default]\""})
        return

    ffmpeg = tool_path("ffmpeg")
    if not ffmpeg:
        send({"type": "error", "jobId": job_id,
              "message": "ffmpeg was not found. Install it (winget install Gyan.FFmpeg) and re-run install.ps1."})
        return

    url = msg["url"]
    site = msg.get("site") or "youtube"
    mode = msg.get("mode", "mp3")
    start = msg.get("start")
    end = msg.get("end")
    audio_q = str(msg.get("audioQuality") or "192")
    video_q = str(msg.get("videoQuality") or "best")
    is_clip = start is not None and end is not None and end > start

    out_dir = download_dir(site)
    suffix = f" [{fmt_time(start)}-{fmt_time(end)}]" if is_clip else ""
    # Instagram titles are just "Video by <user>" and X titles are the post's
    # text, so add the video id to keep names unique. The suffix is plain text inside a template: escape '%'.
    name = "%(title).150B"
    if site != "youtube":
        name = "%(title).120B [%(id)s]"
    name += suffix.replace("%", "%%")
    outtmpl = os.path.join(out_dir, name + ".%(ext)s")

    partial_files = set()
    sent_title = []

    def progress_hook(d):
        title = (d.get("info_dict") or {}).get("title")
        if title and not sent_title:
            sent_title.append(title)
            send({"type": "progress", "jobId": job_id, "stage": "downloading", "percent": None, "title": title})
        for key in ("tmpfilename", "filename"):
            if d.get(key):
                partial_files.add(d[key])
        if cancel.is_set():
            raise Cancelled()
        if d["status"] == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate")
            done = d.get("downloaded_bytes") or 0
            percent = (done / total * 100) if total else None
            def clean(s):
                s = (s or "").strip()
                return None if not s or "Unknown" in s else s
            send({"type": "progress", "jobId": job_id, "stage": "downloading",
                  "percent": percent,
                  "speed": clean(d.get("_speed_str")),
                  "eta": clean(d.get("_eta_str"))})
        elif d["status"] == "finished":
            send({"type": "progress", "jobId": job_id, "stage": "processing", "percent": None})

    def pp_hook(d):
        if cancel.is_set():
            raise Cancelled()
        if d["status"] == "started":
            names = {
                "FFmpegExtractAudio": "converting",
                "FFmpegMerger": "merging",
                "FFmpegVideoConvertor": "converting",
            }
            stage = names.get(d.get("postprocessor"), "processing")
            send({"type": "progress", "jobId": job_id, "stage": stage, "percent": None})

    # yt-dlp needs a JavaScript runtime to solve YouTube's player challenges.
    js_runtimes = {"deno": {"path": tool_path("deno")}}
    node = tool_path("node")
    if node:
        js_runtimes["node"] = {"path": node}

    logger = YdlLogger(job_id)
    opts = {
        "outtmpl": outtmpl,
        "noplaylist": True,
        "quiet": True,
        "no_warnings": False,
        "noprogress": True,
        "logger": logger,
        "progress_hooks": [progress_hook],
        "postprocessor_hooks": [pp_hook],
        "ffmpeg_location": ffmpeg,
        "js_runtimes": js_runtimes,
        "overwrites": True,
        "windowsfilenames": True,
    }

    if mode == "mp3":
        # Fetch the whole audio track (a few MB) and cut it while encoding to
        # MP3. Cutting during the download copies the stream, which can only
        # start at the audio's seek points and may start seconds early.
        opts["format"] = "bestaudio/best"
        opts["outtmpl"] = os.path.join(out_dir, name + ".source.%(ext)s")
    else:
        if is_clip:
            opts["download_ranges"] = download_range_func(None, [(float(start), float(end))])
        if video_q == "best":
            fmt = "bv*[ext=mp4]+ba[ext=m4a]/bv*+ba/b"
        else:
            h = int(video_q)
            fmt = (f"bv*[height<={h}][ext=mp4]+ba[ext=m4a]/"
                   f"bv*[height<={h}]+ba/b[height<={h}]/b")
        opts["format"] = fmt
        opts["merge_output_format"] = "mp4"
        if is_clip:
            # Re-encode around the cut points so the clip starts exactly where
            # the user chose instead of at the previous keyframe.
            opts["force_keyframes_at_cuts"] = True

    send({"type": "progress", "jobId": job_id, "stage": "starting", "percent": None})
    cookies = msg.get("cookies") or []
    log(job_id, "start", json.dumps({k: v for k, v in msg.items() if k != "cookies"}), f"cookies={len(cookies)}")
    cookie_file = write_cookie_file(cookies)
    # Public X posts work without a login, so only use the account's cookies
    # when X refuses (age-restricted or protected posts).
    logins = [None, cookie_file] if site == "twitter" and cookie_file else [cookie_file]
    if site == "twitter":
        # A post can also link to a video on another site. If that one fails,
        # keep the post's own videos instead of failing the whole download.
        opts["ignoreerrors"] = True

    def fetch(login):
        """Download the link; returns [(file path, info), ...]."""
        attempt = {**opts, "cookiefile": login} if login else opts
        with yt_dlp.YoutubeDL(attempt) as ydl:
            info = ydl.extract_info(url, download=True) or {}
        if cancel.is_set():
            raise Cancelled()
        # A post with several videos comes back as a playlist of entries.
        entries = [e for e in (info.get("entries") or []) if e] or [info]
        return [(r.get("filepath"), e) for e in entries for r in (e.get("requested_downloads") or []) if r.get("filepath")]

    was_cancelled = False
    try:
        downloads = []
        for login in logins:
            downloads = fetch(login)
            if downloads:
                break
        if not downloads:
            if site == "instagram":
                raise RuntimeError("No video found in this post. If it is private, log in to Instagram in this browser and try again.")
            raise RuntimeError(logger.last_error or "Download finished but no file was produced.")
        files = [f for f, _ in downloads]
        info = downloads[0][1]

        def to_mp3(src, dst, cut):
            send({"type": "progress", "jobId": job_id, "stage": "converting", "percent": None})
            bitrate = {"320": "320k", "192": "192k", "128": "128k"}.get(audio_q, "192k")
            cmd = [ffmpeg, "-hide_banner", "-loglevel", "error", "-y"]
            if cut:
                cmd += ["-ss", f"{float(start):.3f}"]
            cmd += ["-i", src]
            if cut:
                cmd += ["-t", f"{float(end) - float(start):.3f}"]
            cmd += ["-vn", "-c:a", "libmp3lame", "-b:a", bitrate,
                    "-metadata", f"title={info.get('title') or ''}",
                    "-metadata", f"artist={info.get('artist') or info.get('uploader') or ''}",
                    dst]
            flags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
            proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                    stderr=subprocess.PIPE, creationflags=flags)
            state["proc"] = proc
            _, err = proc.communicate()
            state["proc"] = None
            if cancel.is_set():
                raise Cancelled()
            if proc.returncode != 0:
                text = err.decode("utf-8", "replace")
                try:
                    os.remove(dst)
                except OSError:
                    pass
                if "does not contain any stream" in text:
                    raise NoAudio()
                raise RuntimeError("ffmpeg could not make the MP3: " + err.decode("utf-8", "replace")[-300:])

        if mode == "mp3":
            mp3_files = []
            for source in files:
                stem = Path(source).name.rsplit(".source.", 1)[0]
                mp3_file = str(Path(source).with_name(stem + ".mp3"))
                try:
                    to_mp3(source, mp3_file, cut=is_clip)
                except NoAudio:
                    raise RuntimeError("This video has no sound to save as MP3.")
                finally:
                    try:
                        os.remove(source)
                    except OSError:
                        pass
                mp3_files.append(mp3_file)
            files = mp3_files
        elif mode == "video+mp3":
            # Make the MP3 from the downloaded (already cut) video rather than
            # downloading the audio a second time.
            for video in list(files):
                mp3_file = str(Path(video).with_suffix(".mp3"))
                try:
                    to_mp3(video, mp3_file, cut=False)
                    files.append(mp3_file)
                except NoAudio:
                    log(job_id, "no audio track, skipped MP3 for", video)

        log(job_id, "done", files)
        send({"type": "done", "jobId": job_id, "files": files, "title": info.get("title")})
    except Cancelled:
        was_cancelled = True
    except Exception as e:  # report every failure to the UI
        if cancel.is_set():
            was_cancelled = True
        else:
            log(job_id, "failed", traceback.format_exc())
            message = str(e)
            # yt-dlp prefixes errors with "ERROR: [youtube] id: "
            if message.startswith("ERROR: "):
                message = message[7:]
            if site == "instagram" and re.search(r"login|log in|rate.?limit|private|cookies", message, re.I):
                message = ("Instagram wouldn't share this video. Make sure you're logged in to Instagram "
                           "in this browser, then try again. (" + message[:200] + ")")
            if site == "twitter":
                if "No video could be found" in message:
                    message = "There's no video in this post."
                elif re.search(r"log.?in|authenticat|not authorized|protected|cookies", message, re.I):
                    message = ("X wouldn't share this video. Make sure you're logged in to X "
                               "in this browser, then try again. (" + message[:200] + ")")
            send({"type": "error", "jobId": job_id, "message": message[:500]})
    finally:
        _jobs.pop(job_id, None)
        if cookie_file:
            try:
                os.remove(cookie_file)
            except OSError:
                pass
        if was_cancelled:
            log(job_id, "cancelled")
            # Windows can't delete open files: let go of yt-dlp's handles first.
            gc.collect()
            remove_partials(partial_files)
            send({"type": "cancelled", "jobId": job_id})


def remove_partials(paths):
    for p in paths:
        fragments = glob.glob(glob.escape(p) + "*-Frag*")
        for candidate in (p, p + ".part", p + ".ytdl", *fragments):
            try:
                if os.path.isfile(candidate):
                    os.remove(candidate)
            except OSError:
                pass


def reveal(path):
    p = Path(path)
    if sys.platform == "win32":
        if p.exists():
            subprocess.Popen(["explorer", "/select,", str(p)])
        else:
            os.startfile(download_dir())  # noqa: S606
    elif sys.platform == "darwin":
        subprocess.Popen(["open", "-R", str(p)] if p.exists() else ["open", download_dir()])
    else:
        subprocess.Popen(["xdg-open", str(p.parent if p.exists() else download_dir())])


def handle(msg):
    t = msg.get("type")
    if t == "ping":
        send(status())
    elif t == "download":
        job_id = msg["jobId"]
        _jobs[job_id] = {"cancel": threading.Event(), "proc": None}
        threading.Thread(target=run_job, args=(msg,), daemon=True).start()
    elif t == "cancel":
        state = _jobs.get(msg.get("jobId"))
        if state:
            state["cancel"].set()
            if state.get("proc"):
                state["proc"].kill()
    elif t == "reveal":
        reveal(msg.get("path") or "")
    elif t == "openFolder":
        reveal(download_dir(msg.get("site") or "youtube"))
    else:
        log("unknown message", msg)


def main():
    log("host started", sys.argv[1:])
    while True:
        msg = read_message()
        if msg is None:
            break
        try:
            handle(msg)
        except Exception:
            log("handler error", traceback.format_exc())
    # Browser closed the port: stop any running ffmpeg children.
    for state in list(_jobs.values()):
        state["cancel"].set()
        if state.get("proc"):
            state["proc"].kill()
    log("host stopped")


if __name__ == "__main__":
    main()
