"""Video download (yt-dlp + Deno JS runtime), ffprobe, and ffmpeg path resolution."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from gscc_highlights.models import VideoPart


def get_ffmpeg_paths() -> tuple[str, str]:
    """Ensure ffmpeg and ffprobe are available (preferring static-ffmpeg if not in PATH)."""
    ffmpeg = shutil.which("ffmpeg")
    ffprobe = shutil.which("ffprobe")
    if not ffmpeg or not ffprobe:
        import static_ffmpeg

        static_ffmpeg.add_paths()
        ffmpeg = shutil.which("ffmpeg")
        ffprobe = shutil.which("ffprobe")
    if not ffmpeg or not ffprobe:
        raise RuntimeError("ffmpeg/ffprobe could not be located even via static-ffmpeg.")
    return ffmpeg, ffprobe


def find_deno_bin() -> str | None:
    """Locate standalone deno binary needed by yt-dlp for YouTube JS challenges."""
    found = shutil.which("deno")
    if found:
        return found
    home_deno = Path.home() / ".deno" / "bin" / "deno"
    if home_deno.exists():
        return str(home_deno)
    return None


def parse_youtube_start_offset(url: str) -> float:
    """Parse ?t=900 or ?t=15m30s or ?t=1h2m3s from a YouTube URL into seconds."""
    qs = parse_qs(urlparse(url).query)
    t_vals = qs.get("t") or qs.get("start")
    if not t_vals:
        return 0.0
    raw = t_vals[0].strip().lower()
    if raw.isdigit():
        return float(raw)
    total = 0.0
    for amount, unit in re.findall(r"(\d+)([hms])", raw):
        val = float(amount)
        if unit == "h":
            total += val * 3600
        elif unit == "m":
            total += val * 60
        elif unit == "s":
            total += val
    return total


def probe_video(path: Path, index: int = 0, source_url: str | None = None, start_offset_sec: float = 0.0) -> VideoPart:
    """Probe duration, resolution, and fps of a local video file."""
    _, ffprobe = get_ffmpeg_paths()
    cmd = [
        ffprobe,
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        str(path),
    ]
    proc = subprocess.run(cmd, check=True, capture_output=True, text=True)
    info = json.loads(proc.stdout)
    duration = float(info.get("format", {}).get("duration", 0.0))
    width, height, fps = 1280, 720, 30.0
    for st in info.get("streams", []):
        if st.get("codec_type") == "video":
            width = int(st.get("width", 1280))
            height = int(st.get("height", 720))
            rate = st.get("avg_frame_rate") or st.get("r_frame_rate") or "30/1"
            if "/" in rate:
                num, den = rate.split("/", 1)
                if float(den) > 0:
                    fps = float(num) / float(den)
            else:
                fps = float(rate)
            break
    return VideoPart(
        index=index,
        local_path=str(path.resolve()),
        source_url=source_url,
        duration_sec=duration,
        width=width,
        height=height,
        fps=round(fps, 3),
        start_offset_sec=start_offset_sec,
    )


def parse_time_spec(raw: str) -> float:
    """Parse seconds, '95m', '1h35m', '95:00', or '1:35:00' into seconds."""
    s = (raw or "").strip().lower()
    if not s:
        return 0.0
    if re.fullmatch(r"\d+(?:\.\d+)?", s):
        return float(s)
    if ":" in s:
        parts = s.split(":")
        if len(parts) == 2:
            return float(parts[0]) * 60.0 + float(parts[1])
        if len(parts) == 3:
            return float(parts[0]) * 3600.0 + float(parts[1]) * 60.0 + float(parts[2])
    total = 0.0
    matches = re.findall(r"(\d+(?:\.\d+)?)([hms])", s)
    if matches:
        for amount, unit in matches:
            val = float(amount)
            total += val * (3600.0 if unit == "h" else (60.0 if unit == "m" else 1.0))
        return total
    raise ValueError(f"Unrecognized time specification: {raw!r}")


def parse_download_range(spec: str) -> tuple[float, float | None]:
    """Parse '--download-range START-END' (or 'START..END', or 'START,END', e.g. '0-95m', '5400-end', '0:00-1:35:00')."""
    s = (spec or "").strip()
    if not s:
        raise ValueError("Empty download range.")
    if ".." in s:
        a, b = s.split("..", 1)
    elif "-" in s:
        a, b = s.split("-", 1)
    elif "," in s:
        a, b = s.split(",", 1)
    elif ":" in s and s.count(":") == 1:
        a, b = s.split(":", 1)
    else:
        raise ValueError(f"Expected download range like '0-5700', '0-95m', or '1:25:00-end', got: {spec!r}")
    start_s = parse_time_spec(a) if a.strip() else 0.0
    b_clean = b.strip().lower()
    end_s = None if b_clean in {"", "end", "inf"} else parse_time_spec(b_clean)
    if end_s is not None and end_s <= start_s:
        raise ValueError(f"Download range end ({end_s}s) must be greater than start ({start_s}s).")
    return max(0.0, start_s), end_s


def download_youtube_video(
    url: str,
    dest_path: Path,
    cookies_from_browser: str | None = None,
    download_range: tuple[float, float | None] | None = None,
) -> Path:
    """Download a YouTube stream at up to 720p MP4 using yt-dlp + Deno runtime.

    When ``download_range=(start_sec, end_sec)`` is provided (e.g. for single-innings reels),
    uses ``yt-dlp --download-sections`` to fetch only that time slice, automatically falling
    back to a full download if YouTube's post-live manifestless stream rejects partial seeking.
    """
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    if dest_path.exists() and dest_path.stat().st_size > 1_000_000:
        try:
            probe_video(dest_path)
            return dest_path
        except Exception:
            dest_path.unlink(missing_ok=True)

    ffmpeg, _ = get_ffmpeg_paths()
    deno_bin = find_deno_bin()
    env = os.environ.copy()
    if deno_bin:
        deno_dir = str(Path(deno_bin).parent)
        env["PATH"] = f"{deno_dir}:{env.get('PATH', '')}"

    yt_dlp_bin = shutil.which("yt-dlp") or str(Path(os.sys.executable).parent / "yt-dlp")

    def _build_cmd(section_range: tuple[float, float | None] | None) -> list[str]:
        cmd = [
            yt_dlp_bin,
            "--no-playlist",
            "--concurrent-fragments",
            "12",
            "--ffmpeg-location",
            str(Path(ffmpeg).parent),
            "-f",
            "bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/best[height<=720][ext=mp4]/best[height<=1080][ext=mp4]/best",
            "--merge-output-format",
            "mp4",
            "-o",
            str(dest_path),
        ]
        if section_range is not None:
            st_s, en_s = section_range
            en_tok = "inf" if en_s is None else f"{en_s:.1f}"
            cmd.extend(["--download-sections", f"*{st_s:.1f}-{en_tok}"])
        if deno_bin:
            cmd.extend(["--js-runtimes", f"deno:{deno_bin}", "--remote-components", "ejs:github"])
        if cookies_from_browser:
            cmd.extend(["--cookies-from-browser", cookies_from_browser])
        cmd.append(url)
        return cmd

    if download_range is not None:
        proc = subprocess.run(_build_cmd(download_range), env=env)
        if proc.returncode != 0 or not dest_path.exists() or dest_path.stat().st_size < 100_000:
            # Post-live manifestless YouTube streams may reject ffmpeg partial seeking -> fall back cleanly
            for stale in dest_path.parent.glob(f"{dest_path.stem}*"):
                stale.unlink(missing_ok=True)
            print("  [video_io] Partial YouTube range download unsupported on this stream (e.g. post-live); downloading full stream...")
            subprocess.run(_build_cmd(None), check=True, env=env)
    else:
        subprocess.run(_build_cmd(None), check=True, env=env)

    if not dest_path.exists():
        # yt-dlp sometimes appends extension if remuxed
        candidates = sorted(dest_path.parent.glob(f"{dest_path.stem}.*"))
        if candidates:
            return candidates[0]
        raise FileNotFoundError(f"yt-dlp finished but expected output not found: {dest_path}")
    return dest_path


def resolve_hq_stream_url(
    url: str,
    max_height: int = 1440,
    cookies_from_browser: str | None = None,
) -> tuple[str, int] | None:
    """Resolve a direct HTTPS high-resolution video-only stream URL (up to 1440p) ONCE per render.

    Used by two-tier HQ clip fetching so full-match OCR scans stay fast/lightweight at 720p
    while only the selected ~100s of highlight clips are fetched at 1080p/1440p for supersampled clarity.
    """
    deno_bin = find_deno_bin()
    env = os.environ.copy()
    if deno_bin:
        env["PATH"] = f"{Path(deno_bin).parent}:{env.get('PATH', '')}"
    yt_dlp_bin = shutil.which("yt-dlp") or str(Path(os.sys.executable).parent / "yt-dlp")
    fmt = (
        f"bestvideo[height<={max_height}][protocol^=http][protocol!=m3u8_native][vcodec^=vp9]/"
        f"bestvideo[height<={max_height}][protocol^=http][protocol!=m3u8_native][vcodec^=avc1]/"
        f"bestvideo[height<={max_height}][protocol^=http][protocol!=m3u8_native]/"
        f"bestvideo[height<={max_height}]"
    )
    cmd = [
        yt_dlp_bin,
        "--no-playlist",
        "--skip-download",
        "-f",
        fmt,
        "--print",
        "%(live_status)s\t%(protocol)s\t%(height)s\t%(url)s",
    ]
    if deno_bin:
        cmd.extend(["--js-runtimes", f"deno:{deno_bin}", "--remote-components", "ejs:github"])
    if cookies_from_browser:
        cmd.extend(["--cookies-from-browser", cookies_from_browser])
    cmd.append(url)
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, env=env, timeout=30)
    except Exception:
        return None
    if proc.returncode != 0:
        return None
    for line in (proc.stdout or "").splitlines():
        parts = line.split("\t")
        if len(parts) >= 4:
            live_status, protocol, h_str, stream_url = parts[0].strip(), parts[1].strip(), parts[2].strip(), parts[3].strip()
            if live_status in {"is_live", "post_live"} or "dash_segments" in protocol:
                return None
            if stream_url.startswith("http"):
                try:
                    return stream_url, int(float(h_str))
                except ValueError:
                    return stream_url, 0
    return None


def fetch_youtube_title(url: str, cookies_from_browser: str | None = None) -> str:
    """Fetch video title cleanly via yt-dlp --print title without downloading."""
    deno_bin = find_deno_bin()
    env = os.environ.copy()
    if deno_bin:
        env["PATH"] = f"{Path(deno_bin).parent}:{env.get('PATH', '')}"
    yt_dlp_bin = shutil.which("yt-dlp") or str(Path(os.sys.executable).parent / "yt-dlp")
    cmd = [yt_dlp_bin, "--no-playlist", "--skip-download", "--print", "%(title)s"]
    if deno_bin:
        cmd.extend(["--js-runtimes", f"deno:{deno_bin}", "--remote-components", "ejs:github"])
    if cookies_from_browser:
        cmd.extend(["--cookies-from-browser", cookies_from_browser])
    cmd.append(url)
    proc = subprocess.run(cmd, capture_output=True, text=True, env=env)
    if proc.returncode == 0 and proc.stdout.strip():
        return proc.stdout.strip().splitlines()[0]
    return "GSCC Match Highlights"


def ingest_videos(
    youtube_urls: list[str],
    local_videos: list[Path],
    workspace_dir: Path,
    cookies_from_browser: str | None = None,
    explicit_start_offset: float | None = None,
    explicit_end_offset: float | None = None,
    download_range: tuple[float, float | None] | None = None,
) -> list[VideoPart]:
    """Download/probe all input video parts (supporting multi-part streams, partial ranges & local MP4s)."""
    parts: list[VideoPart] = []
    idx = 0

    for url in youtube_urls:
        part_range = download_range if idx == 0 else None
        dest = workspace_dir / f"source_part_{idx + 1}.mp4"
        local_file = download_youtube_video(
            url,
            dest,
            cookies_from_browser=cookies_from_browser,
            download_range=part_range,
        )
        vp = probe_video(local_file, index=idx, source_url=url, start_offset_sec=0.0)
        if part_range is not None:
            st_r, en_r = part_range
            expected_len = (en_r - st_r) if en_r is not None else None
            # Detect whether partial range actually trimmed the file vs fell back to full download
            was_trimmed = expected_len is not None and vp.duration_sec <= (expected_len + 45.0)
            if was_trimmed or (en_r is None and st_r > 0 and vp.duration_sec < st_r):
                vp.source_trim_offset_sec = st_r
                vp.start_offset_sec = 0.0
                vp.end_offset_sec = None
            else:
                vp.source_trim_offset_sec = 0.0
                vp.start_offset_sec = explicit_start_offset if explicit_start_offset is not None else st_r
                vp.end_offset_sec = explicit_end_offset if explicit_end_offset is not None else en_r
        else:
            vp.start_offset_sec = (
                explicit_start_offset if (idx == 0 and explicit_start_offset is not None) else parse_youtube_start_offset(url)
            )
            vp.end_offset_sec = explicit_end_offset if idx == 0 else None
        parts.append(vp)
        idx += 1

    for vpath in local_videos:
        offset = explicit_start_offset if (idx == 0 and explicit_start_offset is not None) else 0.0
        vp = probe_video(Path(vpath), index=idx, source_url=None, start_offset_sec=offset)
        vp.end_offset_sec = explicit_end_offset if idx == 0 else None
        parts.append(vp)
        idx += 1

    return parts
