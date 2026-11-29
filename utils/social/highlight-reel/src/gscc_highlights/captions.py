"""Auto-written Instagram caption (+ hashtags) next to each rendered reel."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Sequence

from gscc_highlights.config import ClubConfig
from gscc_highlights.models import ClipSpec, ProjectManifest
from gscc_highlights.overlays import (
    _clean_series,
    _format_overs_display,
    _gscc_perspective,
    derive_standout_performers,
)

BASE_TAGS = ["#GSCC", "#GoldenStateCricketClub", "#BayAreaCricket", "#CricketReels", "#Cricket", "#T20"]


def _margin(result_text: str) -> tuple[str, str]:
    """Return (winner, margin) from 'GSCC Bears won by 8 wickets'."""
    m = re.match(r"^(?P<w>.*?)\s+won by\s+(?P<m>.+)$", " ".join((result_text or "").split()), flags=re.IGNORECASE)
    return (m.group("w").strip(), m.group("m").strip()) if m else ("", "")


def _title_line(mi, config: ClubConfig, standouts: Sequence[str] | None = None) -> str:
    persp = _gscc_perspective(mi, config)
    winner, margin = _margin(mi.result_text)
    us, them = mi.gscc_team, mi.opponent_team
    if persp == "win" and margin:
        return f"🏆 {us} beat {them} by {margin}!"
    if persp == "loss" and margin:
        hero = " ".join(standouts[0].split()) if standouts else ""
        if hero:
            return f"💪 Tough fight from {us} ({hero}) — {winner} won by {margin}."
        return f"💪 {us} battled hard against {them} — {winner} won by {margin}."
    if (mi.result_text or "").strip():
        return f"🏏 {mi.result_text.strip()}"
    return f"🏏 {mi.title} — match highlights"


def _scores_line(mi) -> str:
    parts = []
    for inn in sorted(mi.innings, key=lambda i: i.innings_number)[:2]:
        ov = _format_overs_display(inn.overs_text).replace(" ov", "")
        if inn.wickets >= 10:
            parts.append(f"{inn.batting_team} {inn.runs} all out ({ov})")
        else:
            parts.append(f"{inn.batting_team} {inn.runs}/{inn.wickets} ({ov})")
    return "📊 " + "  •  ".join(parts) if parts else ""


def _full_video_line(manifest: ProjectManifest) -> str:
    """Link to the full match video (the YouTube source of the stream), without start-time offsets."""
    for vp in manifest.video_parts:
        url = (vp.source_url or "").strip()
        if url.startswith("http"):
            url = re.sub(r"([?&])(t|start)=[^&#]*&?", r"\1", url).rstrip("?&")
            return f"▶️ Full match: {url}"
    return ""


def _sponsor_line(config: ClubConfig) -> str:
    """Sponsor mention when active sponsors exist, else optional interim 'Sponsorships Open' CTA."""
    plat = config.platinum_sponsor
    golds = [g for g in config.gold_sponsors if g.is_active]
    if plat.is_active or golds:
        bits = []
        if plat.is_active:
            who = plat.handle.strip() or plat.name.strip()
            if plat.handle.strip() and plat.name.strip() and plat.handle.strip().lower() != plat.name.strip().lower():
                who = f"{plat.name.strip()} ({plat.handle.strip()})"
            bits.append(who)
        for g in golds:
            bits.append(g.handle.strip() or g.name.strip())
        joined = "  •  ".join(b for b in bits if b)
        if joined:
            return f"🤝 Presented by {joined}"
    if config.sponsor_cta.enabled and config.sponsor_cta.caption_line.strip():
        return config.sponsor_cta.caption_line.strip()
    return ""


def _hashtags(mi, config: ClubConfig | None = None) -> str:
    if config is not None and config.neutral:
        tags = ["#CricketHighlights", "#CricketReels", "#Cricket", "#T20"]
        for tname in (mi.gscc_team, mi.opponent_team):
            tok = re.sub(r"[^A-Za-z0-9]", "", tname or "")
            if tok and len(tok) >= 3:
                tags.insert(0, f"#{tok}")
    else:
        tags = list(BASE_TAGS)
        squad = re.sub(r"[^A-Za-z0-9]", "", mi.gscc_team or "")
        if squad:
            tags.insert(2, f"#{squad}")
    series_tokens = [t for t in _clean_series(mi).split() if re.fullmatch(r"[A-Za-z0-9]+", t) and not t.isdigit()]
    if series_tokens:
        tags.insert(min(3, len(tags)), "#" + "".join(series_tokens[:4]))
    elif "ncca" in (mi.series or "").lower():
        tags.insert(min(3, len(tags)), "#NCCA")
    seen, out = set(), []
    for t in tags:
        if t.lower() not in seen:
            seen.add(t.lower())
            out.append(t)
    return " ".join(out)


def build_caption(manifest: ProjectManifest, config: ClubConfig, *, prefix_header: str = "") -> str:
    mi = manifest.match_info
    clips = [c for c in manifest.clips if c.enabled]
    perfs = derive_standout_performers(mi, clips, config)
    first_line = prefix_header.strip() if prefix_header.strip() else _title_line(mi, config, standouts=perfs)
    lines = [first_line, ""]
    sc = _scores_line(mi)
    if sc:
        lines.append(sc)
    if perfs:
        lines.append("⭐ Standouts: " + "  •  ".join(" ".join(p.split()) for p in perfs))
    link = _full_video_line(manifest)
    if link:
        lines.append(link)
    meta = "  •  ".join(p for p in [_clean_series(mi), mi.date] if p)
    if meta:
        lines.append(f"📅 {meta}")
    if mi.venue:
        lines.append(f"📍 {mi.venue}")
    sp_line = _sponsor_line(config)
    if sp_line:
        lines += ["", sp_line]
    footer_lines: list[str] = []
    if config.instagram_handle.strip():
        club_lbl = f"{config.short_name} " if config.short_name.strip() else ""
        footer_lines.append(f"Follow {config.instagram_handle} for every {club_lbl}match 🏏")
    if config.website.strip():
        footer_lines.append(f"🔗 {config.website}")
    if footer_lines:
        lines += ["", *footer_lines]
    lines += [
        "",
        _hashtags(mi, config),
    ]
    return "\n".join(lines).strip() + "\n"


def write_caption(manifest: ProjectManifest, config: ClubConfig, final_mp4: Path, *, prefix_header: str = "") -> Path:
    stem = final_mp4.stem[:-5] if final_mp4.stem.endswith("_reel") else final_mp4.stem
    out = final_mp4.with_name(f"{stem}_caption.txt")
    out.write_text(build_caption(manifest, config, prefix_header=prefix_header), encoding="utf-8")
    return out
