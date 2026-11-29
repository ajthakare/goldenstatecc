"""Fast Intel-friendly v2.2 9:16 Broadcast Card renderer with smart framing, two-tier 1440p HQ clip fetch, Lanczos sharpening, slide-in cards, and -14 LUFS mastering."""

from __future__ import annotations

import hashlib
import re
import subprocess
from pathlib import Path

from gscc_highlights.audio import resolve_music_path, synthesize_transition_sfx
from gscc_highlights.config import ClubConfig
from gscc_highlights.framing import (
    LOWER_CARD_X,
    Framing,
    Layout,
    build_layout,
    resolve_framing,
)
from gscc_highlights import hf_cards
from gscc_highlights.models import ClipSpec, MatchInfo, ProjectManifest, VideoPart
from gscc_highlights.overlays import (
    _clean_series,
    derive_standout_performers,
    render_clip_backdrop,
    render_clip_lower_card,
    render_clip_top_overlay,
    render_innings_break_card,
    render_intro_card,
    render_intro_overlay,
    render_outro_card,
    render_potm_intro_card,
    resolve_potm_profile,
)
from gscc_highlights.video_io import get_ffmpeg_paths, probe_video, resolve_hq_stream_url

OVERLAY_SCHEMA_VERSION = "v6.1"


def _sponsor_fingerprint(config: ClubConfig) -> tuple:
    p = config.platinum_sponsor
    golds = tuple((g.name, g.handle, g.logo_path) for g in config.gold_sponsors if g.is_active)
    cta = config.sponsor_cta
    return (
        (p.name, p.subtitle, p.handle, p.logo_path) if p.is_active else None,
        golds,
        (cta.enabled, cta.badge, cta.headline, cta.subtext),
    )


def _supports_videotoolbox(ffmpeg: str) -> bool:
    proc = subprocess.run([ffmpeg, "-hide_banner", "-encoders"], capture_output=True, text=True)
    return "h264_videotoolbox" in (proc.stdout or "")


def _sw_codec_args(config: ClubConfig) -> list[str]:
    return ["-c:v", "libx264", "-preset", "fast", "-crf", str(config.crf), "-pix_fmt", "yuv420p"]


def _video_codec_args(ffmpeg: str, config: ClubConfig) -> list[str]:
    if config.prefer_videotoolbox and _supports_videotoolbox(ffmpeg):
        return ["-c:v", "h264_videotoolbox", "-b:v", config.video_bitrate, "-pix_fmt", "yuv420p"]
    return _sw_codec_args(config)


def _run_ffmpeg_with_fallback(cmd_vt: list[str], cmd_sw: list[str]) -> None:
    proc = subprocess.run(cmd_vt, capture_output=True, text=True)
    if proc.returncode == 0:
        return
    proc2 = subprocess.run(cmd_sw, capture_output=True, text=True)
    if proc2.returncode != 0:
        raise RuntimeError(f"FFmpeg render failed:\n{proc2.stderr[-1500:]}")


def _hash_dict(*parts: object) -> str:
    h = hashlib.sha256()
    for p in parts:
        h.update(str(p).encode("utf-8"))
        h.update(b"|")
    return h.hexdigest()[:12]


def _has_innings_transition(clips: list[ClipSpec]) -> bool:
    """True when enabled clips transition chronologically from 1st innings to 2nd innings."""
    for prev, cur in zip(clips, clips[1:]):
        if prev.innings_number == 1 and cur.innings_number == 2:
            return True
    return False


def _pick_teaser_clip(clips: list[ClipSpec], part_map: dict[int, VideoPart]) -> tuple[ClipSpec | None, VideoPart | None]:
    """Select the highest-drama action clip for the Intro backdrop.

    Prefers active action moments (winning shot, wicket, six, century) over slow single-run
    fifty celebrations so the intro shows real bat-on-ball / stumps-flying action.
    """
    candidates = [c for c in clips if c.source_video_index in part_map and c.duration_sec >= 1.5]
    if not candidates:
        return None, None

    def _teaser_key(c: ClipSpec) -> tuple[int, float, int, int]:
        action_boost = 8 if c.event_type in {"winning_shot", "wicket", "six", "hundred"} else 0
        return (c.priority + action_boost, min(c.duration_sec, 8.0), c.innings_number, c.clip_id)

    best = max(candidates, key=_teaser_key)
    return best, part_map[best.source_video_index]


def _pick_peak_action_start(clip: ClipSpec, vp: VideoPart, window_sec: float) -> float:
    """Anchor Intro backdrop right around ball release & impact (~42% into the clip), not early run-up."""
    dur = clip.duration_sec
    if dur <= window_sec + 0.1:
        ideal = clip.start_sec
    else:
        offset = max(0.0, min(dur - window_sec, max(1.4, dur * 0.42)))
        ideal = clip.start_sec + offset
    max_start = max(0.0, vp.duration_sec - window_sec - 0.1)
    return min(ideal, max_start)


def _finalize_card_segment(
    ffmpeg: str,
    raw_mp4: Path,
    out_mp4: Path,
    duration_sec: float,
    config: ClubConfig,
    *,
    fade_in: bool = True,
) -> Path:
    """Re-encode a silent HyperFrames render with crisp dip transitions + silent AAC matching every other segment."""
    if out_mp4.exists() and out_mp4.stat().st_size > 20_000:
        return out_mp4
    fade_d = min(max(0.0, config.card_transition_sec), duration_sec * 0.22)
    fades: list[str] = []
    if fade_d >= 0.05:
        if fade_in:
            fades.append(f"fade=t=in:st=0:d={fade_d:.2f}")
        fade_out_st = max(0.0, duration_sec - fade_d)
        fades.append(f"fade=t=out:st={fade_out_st:.2f}:d={fade_d:.2f}")
    fade_flt = ("," + ",".join(fades)) if fades else ""
    base = [
        ffmpeg, "-y", "-loglevel", "error",
        "-i", str(raw_mp4),
        "-f", "lavfi", "-t", f"{duration_sec:.2f}", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
        "-map", "0:v:0", "-map", "1:a:0",
        "-vf", f"scale={config.width}:{config.height},fps={config.fps}{fade_flt},format=yuv420p",
        "-shortest",
    ]
    audio_out = ["-c:a", "aac", "-b:a", config.audio_bitrate, "-ar", "48000", "-ac", "2", "-movflags", "+faststart", str(out_mp4)]
    _run_ffmpeg_with_fallback(
        base + _video_codec_args(ffmpeg, config) + audio_out,
        base + _sw_codec_args(config) + audio_out,
    )
    return out_mp4


def _extract_cover_from_video(ffmpeg: str, video_mp4: Path, timestamp_sec: float, out_jpg: Path) -> Path | None:
    """Extract a crisp 1080x1920 4:5-safe Cover JPEG directly from the rendered HyperFrames intro."""
    out_jpg.parent.mkdir(parents=True, exist_ok=True)
    proc = subprocess.run(
        [
            ffmpeg, "-y", "-loglevel", "error",
            "-ss", f"{max(0.0, timestamp_sec):.3f}",
            "-i", str(video_mp4),
            "-frames:v", "1", "-q:v", "2", str(out_jpg),
        ],
        capture_output=True,
        text=True,
    )
    if proc.returncode == 0 and out_jpg.exists() and out_jpg.stat().st_size > 10_000:
        return out_jpg
    return None


def _hq_clip_cache_key(video_part: VideoPart, src_quality_tag: str, start_sec: float, dur: float) -> str:
    """Index-independent cache key for raw downloaded HQ clips (never invalidated by dropping/reordering clips)."""
    return _hash_dict("hq_raw_v1", video_part.local_path, src_quality_tag, round(start_sec, 2), round(dur, 2))


def _fetch_cached_hq_clip(
    ffmpeg: str,
    hq_video_url: str,
    start_sec: float,
    dur: float,
    out_mp4: Path,
) -> Path | None:
    """Fetch and cache the raw remote 1440p/1080p video slice locally once (immune to clip_index / overlay edits)."""
    if out_mp4.exists() and out_mp4.stat().st_size > 20_000:
        return out_mp4
    out_mp4.parent.mkdir(parents=True, exist_ok=True)
    tmp = out_mp4.with_suffix(".tmp.mp4")
    cmd = [
        ffmpeg, "-y", "-loglevel", "error",
        "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "3",
        "-ss", f"{start_sec:.3f}", "-t", f"{dur + 0.15:.3f}", "-i", hq_video_url,
        "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-pix_fmt", "yuv420p",
        str(tmp),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode == 0 and tmp.exists() and tmp.stat().st_size > 20_000:
        tmp.replace(out_mp4)
        return out_mp4
    tmp.unlink(missing_ok=True)
    return None


def _prepare_intro_bg(
    ffmpeg: str,
    video_part: VideoPart,
    start_sec: float,
    duration_sec: float,
    framing: Framing,
    config: ClubConfig,
    out_mp4: Path,
) -> Path:
    """Cut the teaser backdrop for the HyperFrames intro.

    'sharp' (default): crop the top ``intro_crop_top`` of the frame (drops the baked-in scoreboard) centred on the
    per-match action position, then fill 1080x1920. 'blurred': legacy moody blurred look.
    """
    if out_mp4.exists() and out_mp4.stat().st_size > 20_000:
        return out_mp4
    w, h = config.width, config.height
    if (config.intro_backdrop or "sharp").lower() == "blurred":
        vf = (
            f"scale=270:480:force_original_aspect_ratio=increase,crop=270:480,boxblur=4:2,scale={w}:{h},"
            f"eq=brightness=-0.22:contrast=1.10:saturation=0.35,fps={config.fps},format=yuv420p"
        )
    else:
        frac = min(1.0, max(0.4, config.intro_crop_top))
        top_crop = f"crop=iw:ih*{frac:.3f}:0:0," if frac < 0.99 else ""
        cx = framing.crop_center_x if framing is not None else 0.5
        vf = (
            f"{top_crop}scale=-2:{h}:flags=lanczos,"
            f"crop={w}:{h}:'min(iw-{w}\\,max(0\\,round({cx:.4f}*iw-{w}/2)))':0,"
            f"fps={config.fps},format=yuv420p"
        )
    cmd = [
        ffmpeg, "-y", "-loglevel", "error",
        "-ss", f"{start_sec:.3f}", "-t", f"{duration_sec + 0.3:.2f}", "-i", video_part.local_path,
        "-an", "-vf", vf, *_sw_codec_args(config), str(out_mp4),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"Intro backdrop cut failed:\n{proc.stderr[-800:]}")
    return out_mp4


def _render_still_segment(
    ffmpeg: str,
    image_path: Path,
    duration_sec: float,
    out_mp4: Path,
    config: ClubConfig,
    *,
    fade_in: bool = True,
) -> Path:
    if out_mp4.exists() and out_mp4.stat().st_size > 20_000:
        return out_mp4

    fi_d = min(0.18, duration_sec * 0.2)
    fo_d = min(0.22, duration_sec * 0.25)
    fade_out_st = max(0.0, duration_sec - fo_d)
    fades = ([f"fade=t=in:st=0:d={fi_d:.2f}"] if fade_in else []) + [f"fade=t=out:st={fade_out_st:.2f}:d={fo_d:.2f}"]
    vf = ",".join([*fades, f"fps={config.fps}", "format=yuv420p"])

    base_inputs = [
        ffmpeg,
        "-y",
        "-loglevel",
        "error",
        "-loop",
        "1",
        "-t",
        f"{duration_sec:.2f}",
        "-i",
        str(image_path),
        "-f",
        "lavfi",
        "-t",
        f"{duration_sec:.2f}",
        "-i",
        "anullsrc=channel_layout=stereo:sample_rate=48000",
        "-vf",
        vf,
        "-shortest",
    ]
    audio_out = ["-c:a", "aac", "-b:a", config.audio_bitrate, "-ar", "48000", "-ac", "2", "-movflags", "+faststart", str(out_mp4)]
    cmd_vt = base_inputs + _video_codec_args(ffmpeg, config) + audio_out
    cmd_sw = base_inputs + _sw_codec_args(config) + audio_out
    _run_ffmpeg_with_fallback(cmd_vt, cmd_sw)
    return out_mp4


def _render_teaser_intro_segment(
    ffmpeg: str,
    video_part: VideoPart,
    teaser_start_sec: float,
    intro_overlay_png: Path,
    duration_sec: float,
    out_mp4: Path,
    config: ClubConfig,
) -> Path:
    """Render 2.0s darkened live-action teaser backdrop with Stadium Floodlight intro overlay."""
    if out_mp4.exists() and out_mp4.stat().st_size > 20_000:
        return out_mp4

    w, h = config.width, config.height
    fade_out_st = max(0.0, duration_sec - 0.18)
    if (config.intro_backdrop or "blurred").lower() == "sharp":
        bg_chain = (
            f"[0:v]scale={w}:{h}:force_original_aspect_ratio=increase:flags=lanczos,"
            f"crop={w}:{h},eq=brightness=-0.16:contrast=1.08:saturation=0.72[bg];"
        )
    else:
        bg_chain = (
            f"[0:v]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,"
            f"boxblur=4:2,scale={w}:{h},eq=brightness=-0.22:contrast=1.10:saturation=0.35[bg];"
        )
    vf = (
        f"{bg_chain}"
        f"[bg][1:v]overlay=0:0,"
        f"fade=t=in:st=0:d=0.22,fade=t=out:st={fade_out_st:.2f}:d=0.18,"
        f"fps={config.fps},format=yuv420p[vout]"
    )

    base_cmd = [
        ffmpeg,
        "-y",
        "-loglevel",
        "error",
        "-ss",
        f"{teaser_start_sec:.3f}",
        "-t",
        f"{duration_sec:.2f}",
        "-i",
        video_part.local_path,
        "-i",
        str(intro_overlay_png),
        "-f",
        "lavfi",
        "-t",
        f"{duration_sec:.2f}",
        "-i",
        "anullsrc=channel_layout=stereo:sample_rate=48000",
        "-filter_complex",
        vf,
        "-map",
        "[vout]",
        "-map",
        "2:a",
        "-shortest",
    ]
    audio_out = ["-c:a", "aac", "-b:a", config.audio_bitrate, "-ar", "48000", "-ac", "2", "-movflags", "+faststart", str(out_mp4)]
    cmd_vt = base_cmd + _video_codec_args(ffmpeg, config) + audio_out
    cmd_sw = base_cmd + _sw_codec_args(config) + audio_out
    _run_ffmpeg_with_fallback(cmd_vt, cmd_sw)
    return out_mp4


def _extract_teaser_frame(ffmpeg: str, video_part: VideoPart, timestamp_sec: float, out_jpg: Path) -> Path | None:
    """Extract a single crisp frame from the #1 highlight clip for the Instagram 4:5 cover image."""
    out_jpg.parent.mkdir(parents=True, exist_ok=True)
    proc = subprocess.run(
        [
            ffmpeg,
            "-y",
            "-loglevel",
            "error",
            "-ss",
            f"{max(0.0, timestamp_sec):.3f}",
            "-i",
            video_part.local_path,
            "-frames:v",
            "1",
            "-q:v",
            "2",
            str(out_jpg),
        ],
        capture_output=True,
        text=True,
    )
    if proc.returncode == 0 and out_jpg.exists() and out_jpg.stat().st_size > 2_000:
        return out_jpg
    return None


def _render_single_clip(
    ffmpeg: str,
    video_part: VideoPart,
    clip: ClipSpec,
    top_overlay_png: Path,
    lower_card_png: Path,
    out_mp4: Path,
    config: ClubConfig,
    framing: Framing | None = None,
    layout: Layout | None = None,
    hq_video_url: str | None = None,
    hq_cached_mp4: Path | None = None,
    backdrop_png: Path | None = None,
) -> Path:
    """Render one v2.2 9:16 Broadcast Card clip with smart framing, Lanczos sharpening, optional 1440p HQ fetch, and slide-in card."""
    if out_mp4.exists() and out_mp4.stat().st_size > 20_000:
        return out_mp4

    dur = max(0.5, clip.end_sec - clip.start_sec)
    w, h = config.width, config.height
    layout = layout or build_layout(config, framing)
    vw, vh, vy = config.video_width, layout.video_h, layout.video_y
    fade_out_start = max(0.0, dur - config.crossfade_sec)
    vfade_out_start = max(0.0, dur - 0.10)

    # Delayed spoiler-free lower card slide-in (clamped for very short clips)
    delay = min(max(0.0, config.card_reveal_delay_sec), max(0.0, dur * 0.25))
    slide = max(0.05, config.card_slide_sec)
    fade_in_d = min(0.20, slide)
    card_y = layout.card_y
    slide_px = 56

    sharp = max(0.0, config.sharpen_amount)
    sharp_flt = f",unsharp=5:5:{sharp:.2f}:3:3:0.0" if sharp > 0.01 else ""

    if framing is not None and not framing.is_full:
        cx = framing.crop_center_x
        fg_chain = (
            f"[fgraw]scale=-2:{vh}:flags=lanczos,"
            f"crop={vw}:{vh}:'min(iw-{vw}\\,max(0\\,round({cx:.4f}*iw-{vw}/2)))':0"
            f"{sharp_flt},eq=contrast=1.03:saturation=1.05[fg];"
        )
    else:
        fg_chain = (
            f"[fgraw]scale={vw}:{vh}:force_original_aspect_ratio=decrease:flags=lanczos"
            f"{sharp_flt},eq=contrast=1.03:saturation=1.05,"
            f"pad={vw}:{vh}:(ow-iw)/2:(oh-ih)/2:color=#0E0C0B[fg];"
        )

    # Moody desaturated obsidian stadium blur (50x faster via 108x192 boxblur) + Lanczos supersampled crisp foreground
    if backdrop_png is not None:
        # Static brand backdrop (same colours as the cards) instead of a muddy blurred copy of the footage
        head_chain = (
            f"movie='{backdrop_png.as_posix()}',loop=loop=-1:size=1,trim=duration={dur + 0.5:.3f},"
            f"setpts=PTS-STARTPTS,fps={config.fps},format=rgba[bg];"
            f"[0:v]null[fgraw];"
        )
        base_overlay = f"[bg][fg]overlay=0:{vy}:shortest=1[comp0];"
    else:
        head_chain = (
            f"[0:v]split=2[bgraw][fgraw];"
            f"[bgraw]scale=108:192:force_original_aspect_ratio=increase,crop=108:192,"
            f"boxblur=7:2,scale={w}:{h},eq=brightness=-0.28:contrast=1.08:saturation=0.32[bg];"
        )
        base_overlay = f"[bg][fg]overlay=0:{vy}[comp0];"
    card_x = max(LOWER_CARD_X, config.safe_left_x)
    vf = (
        f"{head_chain}"
        f"{fg_chain}"
        f"{base_overlay}"
        f"[comp0][1:v]overlay=0:0[comp1];"
        f"[2:v]format=rgba,fade=t=in:st={delay:.3f}:d={fade_in_d:.3f}:alpha=1[card];"
        f"[comp1][card]overlay=x={card_x}:"
        f"y='{card_y}+{slide_px}*pow(1-clip((t-{delay:.3f})/{slide:.3f}\\,0\\,1)\\,3)':"
        f"enable='gte(t\\,{delay:.3f})':shortest=1,"
        f"fade=t=in:st=0:d=0.10,fade=t=out:st={vfade_out_start:.3f}:d=0.10,"
        f"fps={config.fps},format=yuv420p[vout]"
    )

    def _build_af(audio_input_idx: int) -> str:
        return (
            f"[{audio_input_idx}:a]aresample=48000,aformat=channel_layouts=stereo,"
            f"volume={config.ground_gain:.2f},"
            f"afade=t=in:st=0:d={config.crossfade_sec:.2f},"
            f"afade=t=out:st={fade_out_start:.2f}:d={config.crossfade_sec:.2f}[aout]"
        )

    audio_tail = ["-c:a", "aac", "-b:a", config.audio_bitrate, "-ar", "48000", "-ac", "2", "-movflags", "+faststart", str(out_mp4)]

    # Attempt 1 (Two-tier HQ): prefer locally cached raw HQ slice (immune to clip_idx/overlay changes), else remote URL
    hq_src = str(hq_cached_mp4) if (hq_cached_mp4 is not None and hq_cached_mp4.exists()) else hq_video_url
    if hq_src:
        is_remote = hq_cached_mp4 is None or not hq_cached_mp4.exists()
        remote_ss = clip.start_sec + float(getattr(video_part, "source_trim_offset_sec", 0.0) or 0.0)
        hq_in_prefix = (
            ["-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "3", "-ss", f"{remote_ss:.3f}", "-t", f"{dur:.3f}"]
            if is_remote
            else ["-t", f"{dur:.3f}"]
        )
        hq_cmd = [
            ffmpeg,
            "-y",
            "-loglevel",
            "error",
            *hq_in_prefix,
            "-i",
            hq_src,
            "-i",
            str(top_overlay_png),
            "-loop",
            "1",
            "-r",
            str(config.fps),
            "-t",
            f"{dur:.3f}",
            "-i",
            str(lower_card_png),
            "-ss",
            f"{clip.start_sec:.3f}",
            "-t",
            f"{dur:.3f}",
            "-i",
            video_part.local_path,
            "-filter_complex",
            f"{vf};{_build_af(3)}",
            "-map",
            "[vout]",
            "-map",
            "[aout]",
        ]
        try:
            _run_ffmpeg_with_fallback(
                hq_cmd + _video_codec_args(ffmpeg, config) + audio_tail,
                hq_cmd + _sw_codec_args(config) + audio_tail,
            )
            return out_mp4
        except RuntimeError:
            hq_silent_cmd = [
                ffmpeg,
                "-y",
                "-loglevel",
                "error",
                *hq_in_prefix,
                "-i",
                hq_src,
                "-i",
                str(top_overlay_png),
                "-loop",
                "1",
                "-r",
                str(config.fps),
                "-t",
                f"{dur:.3f}",
                "-i",
                str(lower_card_png),
                "-f",
                "lavfi",
                "-t",
                f"{dur:.3f}",
                "-i",
                "anullsrc=channel_layout=stereo:sample_rate=48000",
                "-filter_complex",
                vf,
                "-map",
                "[vout]",
                "-map",
                "3:a",
            ]
            try:
                _run_ffmpeg_with_fallback(
                    hq_silent_cmd + _video_codec_args(ffmpeg, config) + audio_tail,
                    hq_silent_cmd + _sw_codec_args(config) + audio_tail,
                )
                return out_mp4
            except RuntimeError:
                pass  # Network hiccup or expired URL: seamlessly fall back to local cached source!

    # Local cached source (primary path when already >= HQ or offline, fallback if remote HQ fails)
    base_cmd = [
        ffmpeg,
        "-y",
        "-loglevel",
        "error",
        "-ss",
        f"{clip.start_sec:.3f}",
        "-t",
        f"{dur:.3f}",
        "-i",
        video_part.local_path,
        "-i",
        str(top_overlay_png),
        "-loop",
        "1",
        "-r",
        str(config.fps),
        "-t",
        f"{dur:.3f}",
        "-i",
        str(lower_card_png),
        "-filter_complex",
        f"{vf};{_build_af(0)}",
        "-map",
        "[vout]",
        "-map",
        "[aout]",
    ]
    cmd_vt = base_cmd + _video_codec_args(ffmpeg, config) + audio_tail
    cmd_sw = base_cmd + _sw_codec_args(config) + audio_tail

    try:
        _run_ffmpeg_with_fallback(cmd_vt, cmd_sw)
    except RuntimeError:
        base_no_audio = [
            ffmpeg,
            "-y",
            "-loglevel",
            "error",
            "-ss",
            f"{clip.start_sec:.3f}",
            "-t",
            f"{dur:.3f}",
            "-i",
            video_part.local_path,
            "-i",
            str(top_overlay_png),
            "-loop",
            "1",
            "-r",
            str(config.fps),
            "-t",
            f"{dur:.3f}",
            "-i",
            str(lower_card_png),
            "-f",
            "lavfi",
            "-t",
            f"{dur:.3f}",
            "-i",
            "anullsrc=channel_layout=stereo:sample_rate=48000",
            "-filter_complex",
            vf,
            "-map",
            "[vout]",
            "-map",
            "3:a",
        ]
        cmd_vt2 = base_no_audio + _video_codec_args(ffmpeg, config) + audio_tail
        cmd_sw2 = base_no_audio + _sw_codec_args(config) + audio_tail
        _run_ffmpeg_with_fallback(cmd_vt2, cmd_sw2)

    return out_mp4


def _enforce_duration_cap(
    clips: list[ClipSpec],
    config: ClubConfig,
    *,
    is_derby: bool = False,
) -> list[ClipSpec]:
    """Strictly enforce total duration <= effective cap (178s normal, 240s derby) via Selection v2.

    Works on shallow copies so render never silently mutates the caller's manifest, gently trims
    routine fours/sixes when slightly over cap, respects must_keep & balance floors, and prints a
    clear notice whenever a clip had to be trimmed or dropped at render time.
    """
    from dataclasses import replace as dc_replace
    from gscc_highlights.selector import effective_max_duration_sec, enforce_budget_on_clips

    cap = effective_max_duration_sec(config, is_derby=is_derby)
    copies = [dc_replace(c) for c in clips]
    kept, trimmed, cut = enforce_budget_on_clips(
        copies,
        config,
        max_duration_sec=cap,
        is_derby=is_derby,
        include_cut_for_budget=False,
        mutate=True,
    )
    if trimmed:
        print(
            f"  [selection v2] Gently trimmed {len(trimmed)} boundary clip(s) to stay under {cap:.0f}s "
            f"(zero clips dropped)."
        )
    if cut:
        cut_summary = ", ".join(f"#{c.clip_id} ({c.over_ball} {c.event_type})" for c in cut[:6])
        extra = f" +{len(cut) - 6} more" if len(cut) > 6 else ""
        print(f"  [selection v2] Enforced {cap:.0f}s cap at render — dropped {len(cut)} clip(s): {cut_summary}{extra}")
    return kept


def _measure_integrated_lufs(ffmpeg: str, media_path: Path) -> float | None:
    """Measure integrated EBU R128 loudness (LUFS) of a media file's audio stream."""
    proc = subprocess.run(
        [ffmpeg, "-hide_banner", "-i", str(media_path), "-af", "ebur128", "-f", "null", "-"],
        capture_output=True,
        text=True,
    )
    stderr = proc.stderr or ""
    matches = re.findall(r"^\s*I:\s*(-?\d+(?:\.\d+)?)\s*LUFS", stderr, flags=re.MULTILINE)
    if not matches:
        return None
    try:
        return float(matches[-1])
    except ValueError:
        return None


def _cover_path_for_output(final_out: Path) -> Path:
    stem = final_out.stem
    if stem.endswith("_reel"):
        stem = stem[:-5]
    return final_out.with_name(f"{stem}_cover.jpg")


def _mix_broadcast_audio(
    ffmpeg: str,
    concat_mp4: Path,
    music_path: Path | None,
    final_out: Path,
    config: ClubConfig,
    sfx_events: list[tuple[float, str]] | None = None,
    sfx_dir: Path | None = None,
) -> None:
    """Two-stage broadcast audio mastering: stem-level ground audio, auto-duck music, subtle card SFX, master to -14 LUFS."""
    probed = probe_video(concat_mp4)
    total_dur = max(1.0, probed.duration_sec)
    fade_out_st = max(0.0, total_dur - 2.4)

    measured_gnd = _measure_integrated_lufs(ffmpeg, concat_mp4)
    if measured_gnd is not None and measured_gnd > -65.0:
        gnd_gain_db = max(-6.0, min(24.0, config.ground_target_lufs - measured_gnd))
    else:
        gnd_gain_db = 0.0

    target_lufs = config.target_lufs
    tp = config.true_peak_db

    if music_path is None:
        af = (
            f"[0:a]aresample=48000,aformat=channel_layouts=stereo,"
            f"highpass=f=100,volume={gnd_gain_db:.1f}dB,"
            f"loudnorm=I={target_lufs:.1f}:TP={tp:.1f}:LRA=11,"
            f"aresample=48000,aformat=channel_layouts=stereo[aout]"
        )
        subprocess.run(
            [
                ffmpeg,
                "-y",
                "-loglevel",
                "error",
                "-i",
                str(concat_mp4),
                "-filter_complex",
                af,
                "-map",
                "0:v:0",
                "-map",
                "[aout]",
                "-c:v",
                "copy",
                "-c:a",
                "aac",
                "-b:a",
                config.audio_bitrate,
                "-ar",
                "48000",
                "-ac",
                "2",
                "-movflags",
                "+faststart",
                str(final_out),
            ],
            check=True,
        )
        return

    # Optional subtle broadcast transition SFX inputs (Innings Break, Full-Time)
    sfx_inputs: list[str] = []
    sfx_filters: list[str] = []
    sfx_labels: list[str] = []
    if config.enable_sfx and sfx_events and sfx_dir is not None:
        sfx_dir.mkdir(parents=True, exist_ok=True)
        for idx, (ts_sec, kind) in enumerate(sfx_events):
            if ts_sec < 0.0 or ts_sec >= total_dur - 0.15:
                continue
            wav = synthesize_transition_sfx(kind, sfx_dir / f"{kind}.wav")
            in_idx = 2 + len(sfx_labels)
            sfx_inputs.extend(["-i", str(wav)])
            delay_ms = max(0, int(round(ts_sec * 1000.0)))
            vol_db = -13.0
            lbl = f"sfx{idx}"
            sfx_filters.append(
                f"[{in_idx}:a]aresample=48000,aformat=channel_layouts=stereo,"
                f"volume={vol_db:.1f}dB,adelay={delay_ms}|{delay_ms}[{lbl}]"
            )
            sfx_labels.append(f"[{lbl}]")

    music_db = config.music_db
    extra_filter = (";" + ";".join(sfx_filters)) if sfx_filters else ""
    amix_inputs = 2 + len(sfx_labels)
    sfx_concat = "".join(sfx_labels)

    if config.enable_ducking:
        mix_filter = (
            f"[0:a]aresample=48000,aformat=channel_layouts=stereo,"
            f"highpass=f=100,volume={gnd_gain_db:.1f}dB,alimiter=limit=0.89,asplit=2[gnd_mix][gnd_sc];"
            f"[1:a]aresample=48000,aformat=channel_layouts=stereo,"
            f"volume={music_db:.1f}dB,"
            f"afade=t=in:st=0:d=0.9,"
            f"afade=t=out:st={fade_out_st:.2f}:d=2.4,"
            f"atrim=0:{total_dur:.3f}[mus_raw];"
            f"[mus_raw][gnd_sc]sidechaincompress=threshold=0.06:ratio=3.5:attack=40:release=420:makeup=1[mus_duck]"
            f"{extra_filter};"
            f"[gnd_mix][mus_duck]{sfx_concat}amix=inputs={amix_inputs}:duration=first:dropout_transition=2:normalize=0,"
            f"loudnorm=I={target_lufs:.1f}:TP={tp:.1f}:LRA=11,"
            f"aresample=48000,aformat=channel_layouts=stereo[aout]"
        )
    else:
        mix_filter = (
            f"[0:a]aresample=48000,aformat=channel_layouts=stereo,"
            f"highpass=f=100,volume={gnd_gain_db:.1f}dB,alimiter=limit=0.89[gnd_mix];"
            f"[1:a]aresample=48000,aformat=channel_layouts=stereo,"
            f"volume={music_db:.1f}dB,"
            f"afade=t=in:st=0:d=0.9,"
            f"afade=t=out:st={fade_out_st:.2f}:d=2.4,"
            f"atrim=0:{total_dur:.3f}[mus]"
            f"{extra_filter};"
            f"[gnd_mix][mus]{sfx_concat}amix=inputs={amix_inputs}:duration=first:dropout_transition=2:normalize=0,"
            f"loudnorm=I={target_lufs:.1f}:TP={tp:.1f}:LRA=11,"
            f"aresample=48000,aformat=channel_layouts=stereo[aout]"
        )

    subprocess.run(
        [
            ffmpeg,
            "-y",
            "-loglevel",
            "error",
            "-i",
            str(concat_mp4),
            "-stream_loop",
            "-1",
            "-i",
            str(music_path),
            *sfx_inputs,
            "-filter_complex",
            mix_filter,
            "-map",
            "0:v:0",
            "-map",
            "[aout]",
            "-c:v",
            "copy",
            "-c:a",
            "aac",
            "-b:a",
            config.audio_bitrate,
            "-ar",
            "48000",
            "-ac",
            "2",
            "-movflags",
            "+faststart",
            str(final_out),
        ],
        check=True,
    )


def render_reel(
    manifest: ProjectManifest,
    match_dir: Path,
    config: ClubConfig,
    output_path: Path | None = None,
    music_override: str | None = None,
    no_cache: bool = False,
    framing_mode: str | None = None,
    hq_clips: bool | None = None,
    hq_url_override: str | None = None,
    cookies_from_browser: str | None = None,
) -> Path:
    """Render the final v2.2 1080x1920 Instagram Reel + 4:5 Cover JPEG using smart framing, per-clip caching, and optional 1440p HQ fetch."""
    ffmpeg, _ = get_ffmpeg_paths()
    cache_dir = match_dir / "rendered_clips"
    overlay_dir = match_dir / "overlays"
    cache_dir.mkdir(parents=True, exist_ok=True)
    overlay_dir.mkdir(parents=True, exist_ok=True)

    if no_cache:
        for f in cache_dir.glob("*.mp4"):
            f.unlink(missing_ok=True)

    mi: MatchInfo = manifest.match_info
    enabled_clips = _enforce_duration_cap(manifest.clips, config, is_derby=mi.is_derby)
    if not enabled_clips:
        raise ValueError("No enabled clips available to render in clips.json.")

    part_map = {vp.index: vp for vp in manifest.video_parts}
    inn1 = next((i for i in mi.innings if i.innings_number == 1), None)
    inn1_target = (inn1.runs + 1) if (inn1 and inn1.runs > 0) else 0

    # Resolve per-match framing (cached in framing.json) & stacked safe-zone layout
    framing = resolve_framing(manifest, enabled_clips, match_dir, config, ffmpeg, mode=framing_mode)
    layout = build_layout(config, framing)

    # Resolve direct 1440p/1080p YouTube video-only URL ONCE per part when local proxy is lower resolution
    use_hq = config.hq_clip_fetch if hq_clips is None else hq_clips
    hq_map: dict[int, tuple[str, int]] = {}
    if use_hq:
        used_part_ids = {c.source_video_index for c in enabled_clips}
        for pid in sorted(used_part_ids):
            vp = part_map.get(pid)
            if not vp:
                continue
            yt_url = (hq_url_override if (pid == 0 and hq_url_override) else vp.source_url)
            if yt_url and vp.height < config.hq_max_height:
                resolved = resolve_hq_stream_url(
                    yt_url,
                    max_height=config.hq_max_height,
                    cookies_from_browser=cookies_from_browser,
                )
                if resolved and resolved[1] > vp.height:
                    hq_map[pid] = resolved

    # Animated cards via HyperFrames (auto-falls back to the static Pillow cards when unavailable)
    hf_env = hf_cards.get_runtime(config)
    hf_tag = f"hf-{hf_cards.template_fingerprint()}" if hf_env else "pillow"
    hf_dir = match_dir / "hyperframes"
    hq_cache_dir = match_dir / "hq_clips"
    squad_tname = "" if mi.is_derby else mi.gscc_team
    sq_key = config.squad_key(squad_tname) or "club"
    sp_fp = _sponsor_fingerprint(config)
    backdrop_png = overlay_dir / f"clip_backdrop_{OVERLAY_SCHEMA_VERSION}_{sq_key}.png"
    if not backdrop_png.exists() or no_cache:
        render_clip_backdrop(config, backdrop_png, team_name=squad_tname, layout=layout)

    # 1. Animated HyperFrames Intro (2.4s, starts immediately on frame 0) + 1:1 Cover Export
    teaser_clip, teaser_vp = _pick_teaser_clip(enabled_clips, part_map)
    teaser_counts = tuple(sorted((c.event_type for c in enabled_clips)))
    teaser_start = 0.0
    if teaser_clip and teaser_vp and Path(teaser_vp.local_path).exists():
        teaser_start = _pick_peak_action_start(teaser_clip, teaser_vp, config.intro_sec)

    segment_paths: list[Path] = []
    sfx_events: list[tuple[float, str]] = []
    timeline_cursor = 0.0

    intro_key = _hash_dict(
        OVERLAY_SCHEMA_VERSION,
        "intro_teaser_direct",
        mi.title,
        mi.series,
        mi.date,
        mi.venue,
        mi.result_text,
        mi.gscc_team,
        mi.opponent_team,
        mi.is_derby,
        sq_key,
        sp_fp[0],
        config.intro_sec,
        config.intro_backdrop,
        config.instagram_handle,
        teaser_counts,
        teaser_vp.local_path if teaser_vp else "",
        round(teaser_start, 2),
        round(config.card_transition_sec, 2),
        config.crf,
        hf_tag,
        config.intro_crop_top,
        round(framing.crop_center_x, 3),
    )

    intro_mp4: Path | None = None
    intro_raw_hf: Path | None = None
    if hf_env:
        try:
            bg_mp4: Path | None = None
            if teaser_clip and teaser_vp and Path(teaser_vp.local_path).exists():
                bg_mp4 = _prepare_intro_bg(
                    ffmpeg, teaser_vp, teaser_start, config.intro_sec, framing, config,
                    cache_dir / f"intro_bg_{intro_key}.mp4",
                )
            intro_raw_hf = hf_cards.render_card(
                "intro",
                hf_cards.intro_card_data(mi, config, clips=enabled_clips),
                config.intro_sec,
                hf_dir,
                hf_env,
                intro_key,
                bg_video=bg_mp4,
            )
            intro_mp4 = _finalize_card_segment(
                ffmpeg, intro_raw_hf, cache_dir / f"intro_{intro_key}.mp4", config.intro_sec, config, fade_in=False
            )
        except Exception as exc:
            print(f"  [hyperframes] intro failed ({str(exc)[:200]}) -> static intro")
            intro_mp4 = None
            intro_raw_hf = None

    if intro_mp4 is not None:
        pass
    elif teaser_clip and teaser_vp and Path(teaser_vp.local_path).exists():
        intro_ov_png = overlay_dir / f"intro_ov_{intro_key}.png"
        if not intro_ov_png.exists() or no_cache:
            render_intro_overlay(mi, config, intro_ov_png, clips=enabled_clips)
        intro_mp4 = _render_teaser_intro_segment(
            ffmpeg,
            teaser_vp,
            teaser_start,
            intro_ov_png,
            config.intro_sec,
            cache_dir / f"intro_{intro_key}.mp4",
            config,
        )
    else:
        intro_png = overlay_dir / f"intro_{intro_key}.png"
        if not intro_png.exists() or no_cache:
            render_intro_card(mi, config, intro_png, clips=enabled_clips)
        intro_mp4 = _render_still_segment(ffmpeg, intro_png, config.intro_sec, cache_dir / f"intro_{intro_key}.mp4", config)

    # 2. Per-Clip Render + Auto-Inserted Innings Break (two-tier HQ clip cache + segment cache!)
    segment_paths.append(intro_mp4)
    timeline_cursor += probe_video(intro_mp4).duration_sec
    innings_split = next(
        (i for i, (a, b) in enumerate(zip(enabled_clips, enabled_clips[1:]), start=1) if a.innings_number == 1 and b.innings_number == 2),
        None,
    )
    inserted_break = False
    prev_innings: int | None = None
    total_clips = len(enabled_clips)

    for clip_idx, clip in enumerate(enabled_clips):
        vp = part_map.get(clip.source_video_index)
        if not vp:
            continue

        # Auto-insert crisp Innings Break divider when crossing from 1st -> 2nd innings
        if not inserted_break and prev_innings == 1 and clip.innings_number == 2:
            break_key = _hash_dict(
                OVERLAY_SCHEMA_VERSION,
                "innings_break",
                [(i.innings_number, i.batting_team, i.bowling_team, i.runs, i.wickets, i.overs_text, i.batting_code) for i in mi.innings[:2]],
                mi.gscc_team,
                mi.opponent_team,
                mi.top_performers,
                sq_key,
                sp_fp[:2],
                config.innings_break_sec,
                round(config.card_transition_sec, 2),
                config.instagram_handle,
                config.crf,
                hf_tag,
            )
            break_mp4: Path | None = None
            if hf_env:
                try:
                    raw = hf_cards.render_card(
                        "break", hf_cards.break_card_data(mi, config, enabled_clips),
                        config.innings_break_sec, hf_dir, hf_env, break_key,
                    )
                    break_mp4 = _finalize_card_segment(
                        ffmpeg, raw, cache_dir / f"break_{break_key}.mp4", config.innings_break_sec, config
                    )
                except Exception as exc:
                    print(f"  [hyperframes] innings break failed ({str(exc)[:200]}) -> static card")
            if break_mp4 is None:
                break_png = overlay_dir / f"break_{break_key}.png"
                if not break_png.exists() or no_cache:
                    render_innings_break_card(mi, config, break_png, clips=enabled_clips)
                break_mp4 = _render_still_segment(
                    ffmpeg,
                    break_png,
                    config.innings_break_sec,
                    cache_dir / f"break_{break_key}.mp4",
                    config,
                )
            sfx_events.append((max(0.0, timeline_cursor - 0.08), "card_whoosh"))
            segment_paths.append(break_mp4)
            timeline_cursor += probe_video(break_mp4).duration_sec
            inserted_break = True

        hq_entry = hq_map.get(vp.index)
        hq_url = hq_entry[0] if hq_entry else None
        src_quality_tag = f"hq{hq_entry[1]}" if hq_entry else f"local{vp.height}"

        clip_key = _hash_dict(
            OVERLAY_SCHEMA_VERSION,
            vp.local_path,
            src_quality_tag,
            framing.video_height,
            round(framing.crop_center_x, 4),
            clip_idx,
            total_clips,
            round(clip.start_sec, 2),
            round(clip.end_sec, 2),
            clip.event_type,
            clip.innings_number,
            clip.over_ball,
            clip.badge,
            clip.headline,
            clip.subtext,
            clip.score_text,
            mi.title,
            mi.series,
            mi.date,
            mi.gscc_team,
            mi.is_derby,
            sq_key,
            config.safe_left_x,
            inn1_target if clip.innings_number == 2 else 0,
            round(config.card_reveal_delay_sec, 2),
            round(config.card_slide_sec, 2),
            round(config.sharpen_amount, 2),
            config.crf,
            innings_split,
            "brand-backdrop",
        )
        top_png = overlay_dir / f"clip_{clip.clip_id:02d}_top_{clip_key}.png"
        low_png = overlay_dir / f"clip_{clip.clip_id:02d}_low_{clip_key}.png"
        if not top_png.exists() or no_cache:
            render_clip_top_overlay(
                mi,
                clip,
                config,
                top_png,
                layout=layout,
                clip_index=clip_idx,
                clip_total=total_clips,
                innings_split=innings_split,
            )
        if not low_png.exists() or no_cache:
            render_clip_lower_card(mi, clip, config, low_png)

        clip_mp4 = cache_dir / f"clip_{clip.clip_id:02d}_{clip_key}.mp4"
        hq_cached_mp4: Path | None = None
        if hq_url and not (clip_mp4.exists() and clip_mp4.stat().st_size > 20_000):
            # Two-tier raw HQ clip cache: immune to clip_idx / total_clips / headline changes!
            remote_start = clip.start_sec + float(getattr(vp, "source_trim_offset_sec", 0.0) or 0.0)
            raw_hq_key = _hq_clip_cache_key(vp, src_quality_tag, remote_start, clip.duration_sec)
            hq_cached_mp4 = _fetch_cached_hq_clip(
                ffmpeg, hq_url, remote_start, clip.duration_sec, hq_cache_dir / f"hq_{raw_hq_key}.mp4"
            )

        _render_single_clip(
            ffmpeg,
            vp,
            clip,
            top_png,
            low_png,
            clip_mp4,
            config,
            framing=framing,
            layout=layout,
            hq_video_url=hq_url,
            hq_cached_mp4=hq_cached_mp4,
            backdrop_png=backdrop_png,
        )
        segment_paths.append(clip_mp4)
        timeline_cursor += clip.duration_sec
        prev_innings = clip.innings_number

    # 3. Full-Time Scorecard Outro (cached)
    resolved_perfs = derive_standout_performers(mi, enabled_clips, config)
    outro_key = _hash_dict(
        OVERLAY_SCHEMA_VERSION,
        "outro",
        mi.title,
        mi.series,
        mi.date,
        mi.result_text,
        mi.player_of_match,
        mi.gscc_team,
        mi.opponent_team,
        mi.is_derby,
        sq_key,
        sp_fp,
        [(i.batting_team, i.runs, i.wickets, i.overs_text, i.batting_code) for i in mi.innings],
        resolved_perfs,
        config.outro_sec,
        round(config.card_transition_sec, 2),
        config.instagram_handle,
        config.crf,
        hf_tag,
    )
    outro_mp4: Path | None = None
    if hf_env:
        try:
            raw = hf_cards.render_card(
                "outro", hf_cards.outro_card_data(mi, config, enabled_clips), config.outro_sec, hf_dir, hf_env, outro_key
            )
            outro_mp4 = _finalize_card_segment(ffmpeg, raw, cache_dir / f"outro_{outro_key}.mp4", config.outro_sec, config)
        except Exception as exc:
            print(f"  [hyperframes] full-time card failed ({str(exc)[:200]}) -> static card")
    if outro_mp4 is None:
        outro_png = overlay_dir / f"outro_{outro_key}.png"
        if not outro_png.exists() or no_cache:
            render_outro_card(mi, config, outro_png, clips=enabled_clips)
        outro_mp4 = _render_still_segment(ffmpeg, outro_png, config.outro_sec, cache_dir / f"outro_{outro_key}.mp4", config)
    sfx_events.append((max(0.0, timeline_cursor - 0.08), "card_whoosh"))
    segment_paths.append(outro_mp4)

    # 4. Concatenate all cached segments (stream copy = instant!)
    concat_list = cache_dir / "concat_list.txt"
    concat_list.write_text(
        "\n".join(f"file '{p.resolve().as_posix()}'" for p in segment_paths) + "\n",
        encoding="utf-8",
    )
    concat_mp4 = cache_dir / "concat_no_music.mp4"
    subprocess.run(
        [
            ffmpeg,
            "-y",
            "-loglevel",
            "error",
            "-f",
            "concat",
            "-safe",
            "0",
            "-i",
            str(concat_list),
            "-c",
            "copy",
            "-movflags",
            "+faststart",
            str(concat_mp4),
        ],
        check=True,
    )

    # 5. Final Broadcast Audio Mix (-14 LUFS + auto-ducking music + subtle card transition SFX)
    final_out = output_path or (config.output_root / f"{mi.slug}_reel.mp4")
    final_out.parent.mkdir(parents=True, exist_ok=True)

    music_choice = music_override if music_override is not None else manifest.music_choice
    music_path = resolve_music_path(music_choice, config)
    _mix_broadcast_audio(
        ffmpeg,
        concat_mp4,
        music_path,
        final_out,
        config,
        sfx_events=sfx_events,
        sfx_dir=cache_dir / "sfx",
    )

    # 6. Export 1:1 Instagram 4:5 Cover JPEG directly from the HyperFrames intro peak frame (Pillow fallback)
    if config.export_cover_jpg:
        cover_path = _cover_path_for_output(final_out)
        exported_hf_cover = None
        if intro_raw_hf is not None and intro_raw_hf.exists():
            # Sample well before HyperFrames' 0.18s FADE_OUT tail so cover has 100% peak brightness
            exported_hf_cover = _extract_cover_from_video(
                ffmpeg, intro_raw_hf, max(0.0, config.intro_sec - 0.40), cover_path
            )
        if exported_hf_cover is None:
            bg_frame: Path | None = None
            if teaser_clip and teaser_vp and Path(teaser_vp.local_path).exists():
                frame_jpg = overlay_dir / f"teaser_frame_{intro_key}.jpg"
                if not frame_jpg.exists() or no_cache:
                    bg_frame = _extract_teaser_frame(ffmpeg, teaser_vp, teaser_start + 0.5, frame_jpg)
                else:
                    bg_frame = frame_jpg
            render_intro_card(mi, config, cover_path, clips=enabled_clips, bg_frame_path=bg_frame)

    return final_out


def _slugify_token(text: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "_", (text or "").lower()).strip("_")
    return s or "player"


def _tighten_clip_window(clip: ClipSpec, vp: VideoPart, target_dur: float) -> ClipSpec:
    """Return a shallow copy trimmed around ball release & impact when longer than target_dur."""
    from dataclasses import replace as dc_replace

    if clip.duration_sec <= target_dur + 0.15:
        return dc_replace(clip)
    st = round(_pick_peak_action_start(clip, vp, target_dur), 2)
    en = round(min(vp.duration_sec, st + target_dur), 2)
    return dc_replace(clip, start_sec=st, end_sec=max(st + 1.5, en))


def render_blitz_reel(
    manifest: ProjectManifest,
    match_dir: Path,
    config: ClubConfig,
    output_path: Path | None = None,
    *,
    top_n: int = 5,
    music_override: str | None = None,
    no_cache: bool = False,
    framing_mode: str | None = None,
    hq_clips: bool | None = None,
    hq_url_override: str | None = None,
    cookies_from_browser: str | None = None,
) -> Path:
    """Render a punchy 25–35s 'Top 5 Moments' Explore Blitz Reel reusing cached workspace data."""
    from dataclasses import replace as dc_replace

    ffmpeg, _ = get_ffmpeg_paths()
    cache_dir = match_dir / "rendered_clips"
    overlay_dir = match_dir / "overlays"
    cache_dir.mkdir(parents=True, exist_ok=True)
    overlay_dir.mkdir(parents=True, exist_ok=True)

    mi: MatchInfo = manifest.match_info
    part_map = {vp.index: vp for vp in manifest.video_parts}
    pool = [c for c in manifest.clips if c.enabled and c.source_video_index in part_map and c.duration_sec >= 1.5]
    if not pool:
        raise ValueError("No enabled clips available for Explore Blitz reel.")

    ranked = sorted(
        pool,
        key=lambda c: (
            1 if c.must_keep else 0,
            c.priority + (6 if c.event_type in {"winning_shot", "wicket", "six", "hundred"} else 0),
            c.clip_id,
        ),
        reverse=True,
    )[: max(1, top_n)]
    chosen_raw = sorted(ranked, key=lambda c: (c.innings_number, c.clip_id))
    chosen = [_tighten_clip_window(c, part_map[c.source_video_index], 3.8) for c in chosen_raw]

    framing = resolve_framing(manifest, pool, match_dir, config, ffmpeg, mode=framing_mode)
    layout = build_layout(config, framing)
    blitz_cfg = dc_replace(config, card_reveal_delay_sec=min(0.55, config.card_reveal_delay_sec), outro_sec=min(4.4, config.outro_sec))

    use_hq = blitz_cfg.hq_clip_fetch if hq_clips is None else hq_clips
    hq_map: dict[int, tuple[str, int]] = {}
    if use_hq:
        for pid in sorted({c.source_video_index for c in chosen}):
            vp = part_map.get(pid)
            if vp and (hq_url_override if pid == 0 and hq_url_override else vp.source_url) and vp.height < blitz_cfg.hq_max_height:
                yt_url = hq_url_override if (pid == 0 and hq_url_override) else vp.source_url
                resolved = resolve_hq_stream_url(yt_url, max_height=blitz_cfg.hq_max_height, cookies_from_browser=cookies_from_browser)
                if resolved and resolved[1] > vp.height:
                    hq_map[pid] = resolved

    hf_env = hf_cards.get_runtime(blitz_cfg)
    hf_tag = f"hf-{hf_cards.template_fingerprint()}" if hf_env else "pillow"
    hf_dir = match_dir / "hyperframes"
    hq_cache_dir = match_dir / "hq_clips"
    squad_tname = "" if mi.is_derby else mi.gscc_team
    sq_key = blitz_cfg.squad_key(squad_tname) or "club"
    sp_fp = _sponsor_fingerprint(blitz_cfg)
    backdrop_png = overlay_dir / f"clip_backdrop_{OVERLAY_SCHEMA_VERSION}_{sq_key}.png"
    if not backdrop_png.exists() or no_cache:
        render_clip_backdrop(blitz_cfg, backdrop_png, team_name=squad_tname, layout=layout)

    teaser_clip, teaser_vp = _pick_teaser_clip(chosen, part_map)
    teaser_start = _pick_peak_action_start(teaser_clip, teaser_vp, blitz_cfg.intro_sec) if (teaser_clip and teaser_vp and Path(teaser_vp.local_path).exists()) else 0.0
    pill_txt = f"TOP {len(chosen)} MOMENTS  •  BLITZ"
    intro_key = _hash_dict(OVERLAY_SCHEMA_VERSION, "blitz_intro", mi.title, mi.result_text, sq_key, sp_fp[0], pill_txt, round(teaser_start, 2), hf_tag)

    intro_mp4: Path | None = None
    intro_raw_hf: Path | None = None
    if hf_env:
        try:
            bg_mp4 = (
                _prepare_intro_bg(ffmpeg, teaser_vp, teaser_start, blitz_cfg.intro_sec, framing, blitz_cfg, cache_dir / f"intro_bg_{intro_key}.mp4")
                if (teaser_clip and teaser_vp and Path(teaser_vp.local_path).exists())
                else None
            )
            intro_raw_hf = hf_cards.render_card(
                "intro",
                hf_cards.intro_card_data(mi, blitz_cfg, clips=pool, pill_text=pill_txt),
                blitz_cfg.intro_sec,
                hf_dir,
                hf_env,
                intro_key,
                bg_video=bg_mp4,
            )
            intro_mp4 = _finalize_card_segment(ffmpeg, intro_raw_hf, cache_dir / f"intro_{intro_key}.mp4", blitz_cfg.intro_sec, blitz_cfg, fade_in=False)
        except Exception:
            intro_mp4 = None
    if intro_mp4 is None:
        intro_png = overlay_dir / f"intro_{intro_key}.png"
        render_intro_card(mi, blitz_cfg, intro_png, clips=pool)
        intro_mp4 = _render_still_segment(ffmpeg, intro_png, blitz_cfg.intro_sec, cache_dir / f"intro_{intro_key}.mp4", blitz_cfg)

    segment_paths: list[Path] = [intro_mp4]
    sfx_events: list[tuple[float, str]] = []
    timeline_cursor = probe_video(intro_mp4).duration_sec

    for idx, clip in enumerate(chosen):
        vp = part_map[clip.source_video_index]
        hq_entry = hq_map.get(vp.index)
        hq_url = hq_entry[0] if hq_entry else None
        src_quality_tag = f"hq{hq_entry[1]}" if hq_entry else f"local{vp.height}"
        hdr_ov = (mi.title or blitz_cfg.name, f"TOP {len(chosen)} EXPLORE BLITZ", f"PLAY #{idx + 1} / {len(chosen)}")
        ckey = _hash_dict(OVERLAY_SCHEMA_VERSION, "blitz_clip", vp.local_path, src_quality_tag, idx, len(chosen), round(clip.start_sec, 2), round(clip.end_sec, 2), clip.badge, clip.headline, sq_key)
        top_png = overlay_dir / f"blitz_{clip.clip_id:02d}_top_{ckey}.png"
        low_png = overlay_dir / f"blitz_{clip.clip_id:02d}_low_{ckey}.png"
        if not top_png.exists() or no_cache:
            render_clip_top_overlay(mi, clip, blitz_cfg, top_png, layout=layout, clip_index=idx, clip_total=len(chosen), header_override=hdr_ov)
        if not low_png.exists() or no_cache:
            render_clip_lower_card(mi, clip, blitz_cfg, low_png)

        clip_mp4 = cache_dir / f"blitz_clip_{clip.clip_id:02d}_{ckey}.mp4"
        hq_cached_mp4 = None
        if hq_url and not (clip_mp4.exists() and clip_mp4.stat().st_size > 20_000):
            remote_start = clip.start_sec + float(getattr(vp, "source_trim_offset_sec", 0.0) or 0.0)
            raw_hq_key = _hq_clip_cache_key(vp, src_quality_tag, remote_start, clip.duration_sec)
            hq_cached_mp4 = _fetch_cached_hq_clip(ffmpeg, hq_url, remote_start, clip.duration_sec, hq_cache_dir / f"hq_{raw_hq_key}.mp4")

        _render_single_clip(ffmpeg, vp, clip, top_png, low_png, clip_mp4, blitz_cfg, framing=framing, layout=layout, hq_video_url=hq_url, hq_cached_mp4=hq_cached_mp4, backdrop_png=backdrop_png)
        segment_paths.append(clip_mp4)
        timeline_cursor += clip.duration_sec

    outro_key = _hash_dict(OVERLAY_SCHEMA_VERSION, "blitz_outro", mi.title, mi.result_text, sq_key, sp_fp, blitz_cfg.outro_sec, hf_tag)
    outro_mp4: Path | None = None
    if hf_env:
        try:
            raw = hf_cards.render_card("outro", hf_cards.outro_card_data(mi, blitz_cfg, pool), blitz_cfg.outro_sec, hf_dir, hf_env, outro_key)
            outro_mp4 = _finalize_card_segment(ffmpeg, raw, cache_dir / f"outro_{outro_key}.mp4", blitz_cfg.outro_sec, blitz_cfg)
        except Exception:
            outro_mp4 = None
    if outro_mp4 is None:
        outro_png = overlay_dir / f"outro_{outro_key}.png"
        render_outro_card(mi, blitz_cfg, outro_png, clips=pool)
        outro_mp4 = _render_still_segment(ffmpeg, outro_png, blitz_cfg.outro_sec, cache_dir / f"outro_{outro_key}.mp4", blitz_cfg)
    sfx_events.append((max(0.0, timeline_cursor - 0.08), "card_whoosh"))
    segment_paths.append(outro_mp4)

    concat_list = cache_dir / "concat_blitz.txt"
    concat_list.write_text("\n".join(f"file '{p.resolve().as_posix()}'" for p in segment_paths) + "\n", encoding="utf-8")
    concat_mp4 = cache_dir / "concat_blitz_no_music.mp4"
    subprocess.run([ffmpeg, "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", str(concat_list), "-c", "copy", "-movflags", "+faststart", str(concat_mp4)], check=True)

    final_out = output_path or (config.output_root / f"{mi.slug}_blitz_30s_reel.mp4")
    final_out.parent.mkdir(parents=True, exist_ok=True)
    music_choice = music_override if music_override is not None else manifest.music_choice
    _mix_broadcast_audio(ffmpeg, concat_mp4, resolve_music_path(music_choice, blitz_cfg), final_out, blitz_cfg, sfx_events=sfx_events, sfx_dir=cache_dir / "sfx")

    if blitz_cfg.export_cover_jpg:
        cover_path = _cover_path_for_output(final_out)
        if not (intro_raw_hf and intro_raw_hf.exists() and _extract_cover_from_video(ffmpeg, intro_raw_hf, max(0.0, blitz_cfg.intro_sec - 0.40), cover_path)):
            render_intro_card(mi, blitz_cfg, cover_path, clips=pool)
    return final_out


def render_potm_reel(
    manifest: ProjectManifest,
    match_dir: Path,
    config: ClubConfig,
    *,
    photo_path: Path | None = None,
    player_override: str | None = None,
    role: str = "all",
    max_clips: int = 8,
    pill_text: str | None = None,
    tighten: bool = True,
    output_path: Path | None = None,
    music_override: str | None = None,
    no_cache: bool = False,
    framing_mode: str | None = None,
    hq_clips: bool | None = None,
    hq_url_override: str | None = None,
    cookies_from_browser: str | None = None,
) -> tuple[Path, Path, str, str]:
    """Render a POTM / Hero Player Spotlight Reel featuring the player's photo on a HyperFrames hero card + matching Cover JPG!"""
    from dataclasses import replace as dc_replace

    ffmpeg, _ = get_ffmpeg_paths()
    cache_dir = match_dir / "rendered_clips"
    overlay_dir = match_dir / "overlays"
    cache_dir.mkdir(parents=True, exist_ok=True)
    overlay_dir.mkdir(parents=True, exist_ok=True)

    mi: MatchInfo = manifest.match_info
    part_map = {vp.index: vp for vp in manifest.video_parts}
    player_name, matched_raw, stat_cols, summary_label = resolve_potm_profile(
        mi, manifest.clips, config, player_override=player_override, role=role
    )
    matched_valid = [c for c in matched_raw if c.source_video_index in part_map]
    if not matched_valid:
        raise ValueError(f"No highlight clips found for player '{player_name}' in clips.json.")

    # Keep individual spotlight punchy (or keep all clips when max_clips <= 0)
    potm_intro_sec = 2.6
    selected_raw = matched_valid if max_clips <= 0 else matched_valid[:max_clips]
    if tighten:
        max_per_clip = 4.6 if len(selected_raw) > 5 else 5.8
        chosen = [_tighten_clip_window(c, part_map[c.source_video_index], max_per_clip) for c in selected_raw]
    else:
        chosen = [dc_replace(c) for c in selected_raw]

    enabled_pool = [c for c in manifest.clips if c.enabled] or chosen
    framing = resolve_framing(manifest, enabled_pool, match_dir, config, ffmpeg, mode=framing_mode)
    layout = build_layout(config, framing)
    potm_cfg = dc_replace(config, outro_sec=min(4.4, config.outro_sec))

    use_hq = potm_cfg.hq_clip_fetch if hq_clips is None else hq_clips
    hq_map: dict[int, tuple[str, int]] = {}
    if use_hq:
        for pid in sorted({c.source_video_index for c in chosen}):
            vp = part_map.get(pid)
            if vp and (hq_url_override if pid == 0 and hq_url_override else vp.source_url) and vp.height < potm_cfg.hq_max_height:
                yt_url = hq_url_override if (pid == 0 and hq_url_override) else vp.source_url
                resolved = resolve_hq_stream_url(yt_url, max_height=potm_cfg.hq_max_height, cookies_from_browser=cookies_from_browser)
                if resolved and resolved[1] > vp.height:
                    hq_map[pid] = resolved

    hf_env = hf_cards.get_runtime(potm_cfg)
    hf_tag = f"hf-{hf_cards.template_fingerprint()}" if hf_env else "pillow"
    hf_dir = match_dir / "hyperframes"
    hq_cache_dir = match_dir / "hq_clips"
    squad_tname = "" if mi.is_derby else mi.gscc_team
    sq_key = potm_cfg.squad_key(squad_tname) or ("neutral" if potm_cfg.neutral else "club")
    sp_fp = _sponsor_fingerprint(potm_cfg)
    backdrop_png = overlay_dir / f"clip_backdrop_{OVERLAY_SCHEMA_VERSION}_{sq_key}.png"
    if not backdrop_png.exists() or no_cache:
        render_clip_backdrop(potm_cfg, backdrop_png, team_name=squad_tname, layout=layout)

    resolved_photo = Path(photo_path).expanduser().resolve() if photo_path else None
    if resolved_photo and not resolved_photo.exists():
        raise FileNotFoundError(f"POTM player photo not found: {resolved_photo}")
    photo_sig = f"{resolved_photo}:{resolved_photo.stat().st_mtime_ns}" if resolved_photo else "no_photo"

    role_norm = (role or "all").strip().lower()
    eff_pill = (pill_text or ("BATTING HIGHLIGHTS" if role_norm == "batting" else ("BOWLING HIGHLIGHTS" if role_norm == "bowling" else "PLAYER OF THE MATCH"))).strip().upper()
    # Derive player's actual team vs opponent from matched clips' innings so match_line is always accurate
    player_team = mi.gscc_team
    player_opp = mi.opponent_team
    if chosen and mi.innings:
        inn_match = next((i for i in mi.innings if i.innings_number == chosen[0].innings_number), None)
        if inn_match is not None:
            if role_norm == "bowling" or chosen[0].event_type == "wicket":
                player_team = inn_match.bowling_team or player_team
                player_opp = inn_match.batting_team or player_opp
            else:
                player_team = inn_match.batting_team or player_team
                player_opp = inn_match.bowling_team or player_opp
    match_line = f"{player_team}  •  vs {player_opp}" if (player_team and player_opp) else mi.title

    series_lbl = _clean_series(mi).upper() or ("MATCH HIGHLIGHTS" if potm_cfg.neutral else "GSCC MATCH")
    kicker = f"{len(chosen)} HIGHLIGHT{'S' if len(chosen) != 1 else ''} UP NEXT  •  {series_lbl}"
    teaser_clip, teaser_vp = _pick_teaser_clip(chosen, part_map)
    teaser_start = _pick_peak_action_start(teaser_clip, teaser_vp, potm_intro_sec) if (teaser_clip and teaser_vp and Path(teaser_vp.local_path).exists()) else 0.0

    potm_key = _hash_dict(
        OVERLAY_SCHEMA_VERSION,
        "potm_hero",
        player_name,
        eff_pill,
        match_line,
        stat_cols,
        photo_sig,
        kicker,
        mi.title,
        sq_key,
        potm_cfg.neutral,
        round(teaser_start, 2),
        hf_tag,
    )

    potm_intro_mp4: Path | None = None
    potm_raw_hf: Path | None = None
    if hf_env:
        try:
            bg_mp4 = (
                _prepare_intro_bg(ffmpeg, teaser_vp, teaser_start, potm_intro_sec, framing, potm_cfg, cache_dir / f"potm_bg_{potm_key}.mp4")
                if (teaser_clip and teaser_vp and Path(teaser_vp.local_path).exists())
                else None
            )
            potm_raw_hf = hf_cards.render_card(
                "potm",
                hf_cards.potm_card_data(
                    mi,
                    potm_cfg,
                    player_name=player_name,
                    stat_cols=stat_cols,
                    photo_path=resolved_photo,
                    kicker=kicker,
                    pill_text=eff_pill,
                    match_line=match_line,
                ),
                potm_intro_sec,
                hf_dir,
                hf_env,
                potm_key,
                bg_video=bg_mp4,
            )
            potm_intro_mp4 = _finalize_card_segment(
                ffmpeg, potm_raw_hf, cache_dir / f"potm_intro_{potm_key}.mp4", potm_intro_sec, potm_cfg, fade_in=False
            )
        except Exception as exc:
            print(f"  [hyperframes] potm hero card failed ({str(exc)[:200]}) -> static Pillow POTM card")
            potm_intro_mp4 = None
            potm_raw_hf = None

    if potm_intro_mp4 is None:
        potm_png = overlay_dir / f"potm_intro_{potm_key}.png"
        if not potm_png.exists() or no_cache:
            render_potm_intro_card(
                mi,
                potm_cfg,
                potm_png,
                player_name=player_name,
                stat_cols=stat_cols,
                photo_path=resolved_photo,
                kicker=kicker,
                pill_text=eff_pill,
                match_line=match_line,
            )
        potm_intro_mp4 = _render_still_segment(ffmpeg, potm_png, potm_intro_sec, cache_dir / f"potm_intro_{potm_key}.mp4", potm_cfg)

    segment_paths: list[Path] = [potm_intro_mp4]
    sfx_events: list[tuple[float, str]] = []
    timeline_cursor = probe_video(potm_intro_mp4).duration_sec

    for idx, clip in enumerate(chosen):
        vp = part_map[clip.source_video_index]
        hq_entry = hq_map.get(vp.index)
        hq_url = hq_entry[0] if hq_entry else None
        src_quality_tag = f"hq{hq_entry[1]}" if hq_entry else f"local{vp.height}"
        tag_lbl = "WICKET" if clip.event_type == "wicket" else "SHOT"
        hdr_ov = (f"{player_name}  •  {summary_label}", mi.title or potm_cfg.name, f"{tag_lbl} {idx + 1} / {len(chosen)}")
        ckey = _hash_dict(OVERLAY_SCHEMA_VERSION, "potm_clip", player_name, vp.local_path, src_quality_tag, idx, len(chosen), round(clip.start_sec, 2), round(clip.end_sec, 2), clip.badge, clip.headline, sq_key, potm_cfg.neutral)
        top_png = overlay_dir / f"potm_{clip.clip_id:02d}_top_{ckey}.png"
        low_png = overlay_dir / f"potm_{clip.clip_id:02d}_low_{ckey}.png"
        if not top_png.exists() or no_cache:
            render_clip_top_overlay(mi, clip, potm_cfg, top_png, layout=layout, clip_index=idx, clip_total=len(chosen), header_override=hdr_ov)
        if not low_png.exists() or no_cache:
            render_clip_lower_card(mi, clip, potm_cfg, low_png)

        clip_mp4 = cache_dir / f"potm_clip_{clip.clip_id:02d}_{ckey}.mp4"
        hq_cached_mp4 = None
        if hq_url and not (clip_mp4.exists() and clip_mp4.stat().st_size > 20_000):
            remote_start = clip.start_sec + float(getattr(vp, "source_trim_offset_sec", 0.0) or 0.0)
            raw_hq_key = _hq_clip_cache_key(vp, src_quality_tag, remote_start, clip.duration_sec)
            hq_cached_mp4 = _fetch_cached_hq_clip(ffmpeg, hq_url, remote_start, clip.duration_sec, hq_cache_dir / f"hq_{raw_hq_key}.mp4")

        _render_single_clip(ffmpeg, vp, clip, top_png, low_png, clip_mp4, potm_cfg, framing=framing, layout=layout, hq_video_url=hq_url, hq_cached_mp4=hq_cached_mp4, backdrop_png=backdrop_png)
        segment_paths.append(clip_mp4)
        timeline_cursor += clip.duration_sec

    outro_key = _hash_dict(OVERLAY_SCHEMA_VERSION, "potm_outro", mi.title, mi.result_text, sq_key, sp_fp, potm_cfg.outro_sec, potm_cfg.neutral, hf_tag)
    outro_mp4: Path | None = None
    if hf_env:
        try:
            raw = hf_cards.render_card("outro", hf_cards.outro_card_data(mi, potm_cfg, enabled_pool), potm_cfg.outro_sec, hf_dir, hf_env, outro_key)
            outro_mp4 = _finalize_card_segment(ffmpeg, raw, cache_dir / f"outro_{outro_key}.mp4", potm_cfg.outro_sec, potm_cfg)
        except Exception:
            outro_mp4 = None
    if outro_mp4 is None:
        outro_png = overlay_dir / f"outro_{outro_key}.png"
        render_outro_card(mi, potm_cfg, outro_png, clips=enabled_pool)
        outro_mp4 = _render_still_segment(ffmpeg, outro_png, potm_cfg.outro_sec, cache_dir / f"outro_{outro_key}.mp4", potm_cfg)
    sfx_events.append((max(0.0, timeline_cursor - 0.08), "card_whoosh"))
    segment_paths.append(outro_mp4)

    concat_list = cache_dir / f"concat_potm_{_slugify_token(player_name)}.txt"
    concat_list.write_text("\n".join(f"file '{p.resolve().as_posix()}'" for p in segment_paths) + "\n", encoding="utf-8")
    concat_mp4 = cache_dir / f"concat_potm_{_slugify_token(player_name)}_no_music.mp4"
    subprocess.run([ffmpeg, "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", str(concat_list), "-c", "copy", "-movflags", "+faststart", str(concat_mp4)], check=True)

    pslug = _slugify_token(player_name)
    final_out = output_path or (config.output_root / f"{mi.slug}_potm_{pslug}_reel.mp4")
    final_out.parent.mkdir(parents=True, exist_ok=True)
    music_choice = music_override if music_override is not None else manifest.music_choice
    _mix_broadcast_audio(ffmpeg, concat_mp4, resolve_music_path(music_choice, potm_cfg), final_out, potm_cfg, sfx_events=sfx_events, sfx_dir=cache_dir / "sfx")

    # Cover MUST be the POTM player photo hero card with their match stats!
    cover_path = _cover_path_for_output(final_out)
    exported = None
    if potm_raw_hf is not None and potm_raw_hf.exists():
        exported = _extract_cover_from_video(ffmpeg, potm_raw_hf, max(0.0, potm_intro_sec - 0.40), cover_path)
    if exported is None:
        render_potm_intro_card(
            mi,
            potm_cfg,
            cover_path,
            player_name=player_name,
            stat_cols=stat_cols,
            photo_path=resolved_photo,
            kicker=kicker,
            pill_text=eff_pill,
            match_line=match_line,
        )

    return final_out, cover_path, player_name, summary_label


def render_recap_reel(
    mi: MatchInfo,
    performers: Sequence[Any],
    match_dir: Path,
    config: ClubConfig,
    output_path: Path | None = None,
    *,
    bg_mode: str | None = None,
    music_choice: str | None = None,
    export_slides: bool | None = None,
    no_cache: bool = False,
) -> tuple[Path, Path, list[Path]]:
    """Render a No-Video Matchday Recap Reel (`<slug>_recap_reel.mp4` + Cover JPG + optional Slide JPGs).

    Slide 1: Match Result + Score Strip + MVP / Player of the Match Hero (also Cover JPG)
    Slide 2..N: One full-screen slide per additional Top Performer
    Final Slide: Symmetric 540px-centered Full-Time Scorecard & Sponsor CTA
    """
    from gscc_highlights.recap import (
        VALID_BG_MODES,
        RecapPerformer,
        build_recap_player_card_data,
        build_recap_scorecard_data,
        prepare_recap_photo_layer,
        render_recap_player_png,
        render_recap_scorecard_png,
    )
    import json
    from PIL import Image

    if not performers:
        raise ValueError("At least 1 performer (MVP) is required to render a Matchday Recap Reel.")

    perf_list: list[RecapPerformer] = list(performers)
    perf_list[0].is_mvp = True

    eff_bg_mode = (bg_mode or config.recap_bg_mode or "fullbleed").strip().lower()
    if eff_bg_mode not in VALID_BG_MODES:
        raise ValueError(f"Unsupported --bg-mode '{eff_bg_mode}'. Choose from: {', '.join(VALID_BG_MODES)}.")

    want_slides = config.recap_export_slides if export_slides is None else bool(export_slides)

    ffmpeg, _ = get_ffmpeg_paths()
    match_dir.mkdir(parents=True, exist_ok=True)
    cache_dir = match_dir / "rendered_clips"
    overlay_dir = match_dir / "overlays"
    hf_dir = match_dir / "hyperframes"
    cache_dir.mkdir(parents=True, exist_ok=True)
    overlay_dir.mkdir(parents=True, exist_ok=True)

    hf_env = hf_cards.get_runtime(config)
    hf_tag = f"hf-{hf_cards.template_fingerprint()}" if hf_env else "pillow"
    squad_tname = "" if mi.is_derby else mi.gscc_team
    sq_key = config.squad_key(squad_tname) or "club"
    sp_fp = _sponsor_fingerprint(config)

    final_out = output_path or (config.output_root / f"{mi.slug}_recap_reel.mp4")
    final_out.parent.mkdir(parents=True, exist_ok=True)
    base_stem = final_out.stem[:-5] if final_out.stem.endswith("_reel") else final_out.stem

    segment_paths: list[Path] = []
    sfx_events: list[tuple[float, str]] = []
    exported_slides: list[Path] = []
    timeline_cursor = 0.0
    mvp_raw_hf: Path | None = None
    mvp_static_png: Path | None = None
    total_p = len(perf_list)

    for idx, perf in enumerate(perf_list):
        p_mode = (perf.bg_mode or eff_bg_mode).strip().lower()
        if p_mode not in VALID_BG_MODES:
            p_mode = eff_bg_mode
        dur = config.recap_mvp_sec if idx == 0 else config.recap_performer_sec
        photo_p = Path(perf.photo_path).expanduser().resolve() if perf.photo_path else None
        if photo_p and not photo_p.exists():
            raise FileNotFoundError(f"Performer photo not found for '{perf.name}': {photo_p}")
        photo_sig = f"{photo_p}:{photo_p.stat().st_mtime_ns}" if photo_p else "no_photo"

        skey = _hash_dict(
            OVERLAY_SCHEMA_VERSION,
            "recap_player",
            idx,
            total_p,
            perf.name,
            perf.summary_line,
            p_mode,
            photo_sig,
            mi.title,
            mi.result_text,
            [(i.batting_team, i.runs, i.wickets, i.overs_text) for i in mi.innings],
            sq_key,
            dur,
            hf_tag,
        )

        # Prepare Smart Face-Aware 1080x1920 background layer once per slide
        bg_jpg = overlay_dir / f"recap_bg_{idx + 1:02d}_{skey}.jpg"
        prepared_tuple: tuple[Any, bool] | None = None
        compact_flag = False
        meta_json = overlay_dir / f"recap_bg_{idx + 1:02d}_{skey}.json"
        if not bg_jpg.exists() or not meta_json.exists() or no_cache:
            rgba_bg, compact_flag = prepare_recap_photo_layer(
                photo_p, mi, config, bg_mode=p_mode, bg_stat=perf.bg_stat_str
            )
            rgba_bg.convert("RGB").save(bg_jpg, quality=94)
            meta_json.write_text(json.dumps({"compact": compact_flag}), encoding="utf-8")
            prepared_tuple = (rgba_bg, compact_flag)
        else:
            compact_flag = bool(json.loads(meta_json.read_text(encoding="utf-8")).get("compact", False))

        seg_mp4 = cache_dir / f"recap_slide_{idx + 1:02d}_{skey}.mp4"
        raw_hf: Path | None = None
        built_mp4: Path | None = None
        if no_cache:
            seg_mp4.unlink(missing_ok=True)

        if hf_env:
            try:
                cdata = build_recap_player_card_data(
                    mi,
                    config,
                    perf,
                    bg_jpg,
                    slide_idx=idx,
                    total_player_slides=total_p,
                    compact_chrome=compact_flag,
                )
                raw_hf = hf_cards.render_card("recap_player", cdata, dur, hf_dir, hf_env, skey)
                built_mp4 = _finalize_card_segment(ffmpeg, raw_hf, seg_mp4, dur, config, fade_in=(idx > 0))
                if idx == 0:
                    mvp_raw_hf = raw_hf
            except Exception as exc:
                print(f"  [hyperframes] recap slide {idx + 1} failed ({str(exc)[:180]}) -> static Pillow slide")
                built_mp4 = None

        slide_png = overlay_dir / f"recap_full_{idx + 1:02d}_{skey}.png"
        if built_mp4 is None or want_slides or idx == 0:
            if not slide_png.exists() or no_cache:
                render_recap_player_png(
                    mi,
                    config,
                    perf,
                    slide_png,
                    slide_idx=idx,
                    total_player_slides=total_p,
                    bg_mode=p_mode,
                    prepared_bg=prepared_tuple,
                )
            if idx == 0:
                mvp_static_png = slide_png

        if built_mp4 is None:
            built_mp4 = _render_still_segment(ffmpeg, slide_png, dur, seg_mp4, config, fade_in=(idx > 0))

        if want_slides:
            tag_slug = "mvp" if idx == 0 else _slugify_token(perf.name)
            slide_out = final_out.with_name(f"{base_stem}_slide_{idx + 1:02d}_{tag_slug}.jpg")
            if raw_hf is not None and raw_hf.exists():
                _extract_cover_from_video(ffmpeg, raw_hf, max(0.0, dur - 0.35), slide_out)
            if not slide_out.exists():
                Image.open(slide_png).convert("RGB").save(slide_out, quality=93)
            exported_slides.append(slide_out)

        if idx > 0:
            sfx_events.append((max(0.0, timeline_cursor - 0.08), "card_whoosh"))
        segment_paths.append(built_mp4)
        timeline_cursor += probe_video(built_mp4).duration_sec

    # Final Slide: Symmetric 540px-Centered Full-Time Scorecard & Sponsor CTA
    sc_dur = config.recap_scorecard_sec
    sc_key = _hash_dict(
        OVERLAY_SCHEMA_VERSION,
        "recap_scorecard",
        mi.title,
        mi.result_text,
        [(i.batting_team, i.runs, i.wickets, i.overs_text) for i in mi.innings],
        [(p.name, p.scorecard_stat_pair()) for p in perf_list[:4]],
        sq_key,
        sp_fp,
        sc_dur,
        hf_tag,
    )
    sc_seg = cache_dir / f"recap_scorecard_{sc_key}.mp4"
    if no_cache:
        sc_seg.unlink(missing_ok=True)
    sc_mp4: Path | None = None
    sc_raw_hf: Path | None = None
    if hf_env:
        try:
            sc_data = build_recap_scorecard_data(mi, config, perf_list)
            sc_raw_hf = hf_cards.render_card("recap_scorecard", sc_data, sc_dur, hf_dir, hf_env, sc_key)
            sc_mp4 = _finalize_card_segment(ffmpeg, sc_raw_hf, sc_seg, sc_dur, config, fade_in=True)
        except Exception as exc:
            print(f"  [hyperframes] recap scorecard failed ({str(exc)[:180]}) -> static Pillow scorecard")
            sc_mp4 = None

    sc_png = overlay_dir / f"recap_scorecard_{sc_key}.png"
    if sc_mp4 is None or want_slides:
        if not sc_png.exists() or no_cache:
            render_recap_scorecard_png(mi, config, perf_list, sc_png)
    if sc_mp4 is None:
        sc_mp4 = _render_still_segment(ffmpeg, sc_png, sc_dur, sc_seg, config, fade_in=True)

    if want_slides:
        sc_slide_out = final_out.with_name(f"{base_stem}_slide_{total_p + 1:02d}_scorecard.jpg")
        if sc_raw_hf is not None and sc_raw_hf.exists():
            _extract_cover_from_video(ffmpeg, sc_raw_hf, max(0.0, sc_dur - 0.35), sc_slide_out)
        if not sc_slide_out.exists():
            Image.open(sc_png).convert("RGB").save(sc_slide_out, quality=93)
        exported_slides.append(sc_slide_out)

    sfx_events.append((max(0.0, timeline_cursor - 0.08), "card_whoosh"))
    segment_paths.append(sc_mp4)

    concat_list = cache_dir / f"concat_recap_{_slugify_token(mi.slug)}.txt"
    concat_list.write_text("\n".join(f"file '{p.resolve().as_posix()}'" for p in segment_paths) + "\n", encoding="utf-8")
    concat_mp4 = cache_dir / f"concat_recap_{_slugify_token(mi.slug)}_no_music.mp4"
    subprocess.run(
        [ffmpeg, "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", str(concat_list), "-c", "copy", "-movflags", "+faststart", str(concat_mp4)],
        check=True,
    )

    music_track = music_choice if music_choice is not None else config.default_music
    _mix_broadcast_audio(
        ffmpeg,
        concat_mp4,
        resolve_music_path(music_track, config),
        final_out,
        config,
        sfx_events=sfx_events,
        sfx_dir=cache_dir / "sfx",
    )

    cover_path = _cover_path_for_output(final_out)
    exported_cov = None
    if mvp_raw_hf is not None and mvp_raw_hf.exists():
        exported_cov = _extract_cover_from_video(ffmpeg, mvp_raw_hf, max(0.0, config.recap_mvp_sec - 0.40), cover_path)
    if exported_cov is None and mvp_static_png is not None and mvp_static_png.exists():
        Image.open(mvp_static_png).convert("RGB").save(cover_path, quality=93)

    return final_out, cover_path, exported_slides
