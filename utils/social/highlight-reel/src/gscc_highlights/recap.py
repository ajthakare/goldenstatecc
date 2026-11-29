"""No-Video Matchday Recap Reel engine (`gscc-highlights recap`).

When a GSCC match has no YouTube livestream, builds a 15–24s 1080x1920 @ 30fps
motion-graphics Matchday Recap Reel (plus 1:1/4:5-safe Cover JPG, auto Caption,
and optional standalone Carousel Slide JPGs):
  - Slide 1: Match Result + Score Strip + MVP / Player of the Match Hero
  - Slide 2..N: One dedicated full-screen slide per additional Top Performer
  - Final Slide: Symmetric 540px-centered Full-Time Scorecard & Sponsor CTA

Supports 3 configurable photo background modes (`--bg-mode` / `render.recap_bg_mode`):
  1. ``fullbleed`` (Default): Original outdoor background kept sharp with 4-step
     Smart Face-Aware Reframing + seamless top/bottom mirror-blurred sky/ground
     extension so headers and stat docks NEVER collide with a player's face/eyes.
  2. ``blur-bg``: DSLR f/1.4 Portrait Bokeh + subtle squad color wash on the
     outdoor background while keeping the player + bat tack-sharp via Apple Vision.
  3. ``cutout``: 3D Studio Cutout over a directional GSCC/Squad stadium spotlight,
     faint squad crest watermark, and giant hollow-stroke stat typography.
"""

from __future__ import annotations

import re
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Sequence

import numpy as np
from PIL import Image, ImageDraw, ImageEnhance, ImageFilter, ImageOps

from gscc_highlights.config import ClubConfig
from gscc_highlights.models import BallEvent, InningsSummary, MatchInfo
import gscc_highlights.overlays as ov

VALID_BG_MODES = ("fullbleed", "blur-bg", "cutout")
RECAP_CARD_X = 150
RECAP_CARD_W = 780  # x=150..930 -> dead-centered on 540px, text padded <=902 (inside safe_right_x=910 & safe_left_x=96)!


@dataclass
class RecapPerformer:
    name: str
    is_mvp: bool = False
    photo_path: Path | None = None
    bg_mode: str | None = None
    bat_runs: int | None = None
    bat_balls: int | None = None
    bat_not_out: bool = False
    bat_fours: int | None = None
    bat_sixes: int | None = None
    bowl_overs: str = ""
    bowl_maidens: int | None = None
    bowl_runs: int | None = None
    bowl_wickets: int | None = None
    badge_override: str = ""
    role_kicker_override: str = ""

    @property
    def has_batting(self) -> bool:
        return self.bat_runs is not None and (self.bat_runs > 0 or (self.bat_balls or 0) > 0)

    @property
    def has_bowling(self) -> bool:
        return self.bowl_wickets is not None and (self.bowl_wickets > 0 or bool(self.bowl_overs))

    @property
    def mode(self) -> str:
        if self.has_batting and self.has_bowling:
            return "allrounder"
        if self.has_bowling and not self.has_batting:
            return "bowl"
        return "bat"

    @property
    def bat_big_str(self) -> str:
        if self.bat_runs is None:
            return "—"
        star = "*" if self.bat_not_out else ""
        return f"{self.bat_runs}{star}"

    @property
    def bat_balls_str(self) -> str:
        return f"({self.bat_balls})" if self.bat_balls is not None else ""

    @property
    def bat_headline(self) -> str:
        return f"{self.bat_big_str} {self.bat_balls_str}".strip()

    @property
    def strike_rate_str(self) -> str:
        if self.bat_runs is not None and self.bat_balls and self.bat_balls > 0:
            return f"{(self.bat_runs * 100.0) / self.bat_balls:.1f}"
        return "—"

    @property
    def overs_float(self) -> float:
        s = (self.bowl_overs or "").strip()
        if not s:
            return 0.0
        if "." in s:
            o_s, b_s = s.split(".", 1)
            try:
                return int(o_s) + (int(b_s[:1]) / 6.0)
            except ValueError:
                return 0.0
        try:
            return float(s)
        except ValueError:
            return 0.0

    @property
    def economy_str(self) -> str:
        ov_f = self.overs_float
        if self.bowl_runs is not None and ov_f > 0:
            return f"{self.bowl_runs / ov_f:.2f}"
        return "—"

    @property
    def bowl_omrw_str(self) -> str:
        ov_txt = self.bowl_overs or "—"
        mdn = self.bowl_maidens if self.bowl_maidens is not None else 0
        runs = self.bowl_runs if self.bowl_runs is not None else 0
        wkts = self.bowl_wickets if self.bowl_wickets is not None else 0
        return f"{ov_txt} - {mdn} - {runs} - {wkts}"

    @property
    def bg_stat_str(self) -> str:
        if self.mode == "bowl":
            w = self.bowl_wickets if self.bowl_wickets is not None else 0
            r = self.bowl_runs if self.bowl_runs is not None else 0
            return f"{w}/{r}"
        if self.has_batting:
            return self.bat_big_str
        return "MVP" if self.is_mvp else "GSCC"

    @property
    def summary_line(self) -> str:
        parts: list[str] = []
        if self.has_batting:
            b = self.bat_headline
            extras = []
            if self.bat_fours:
                extras.append(f"{self.bat_fours}×4")
            if self.bat_sixes:
                extras.append(f"{self.bat_sixes}×6")
            if extras:
                b = f"{b} [{', '.join(extras)}]"
            parts.append(b)
        if self.has_bowling:
            parts.append(self.bowl_omrw_str)
        return " & ".join(parts) if parts else "Standout"

    def scorecard_stat_pair(self) -> tuple[str, str]:
        """Return ``(big_primary_stat, sub_detail_line)`` so player names stay huge (36px+) without competing for width!"""
        if self.mode == "allrounder":
            extras = []
            if self.bat_fours:
                extras.append(f"{self.bat_fours}×4")
            if self.bat_sixes:
                extras.append(f"{self.bat_sixes}×6")
            sub_bits = []
            if extras:
                sub_bits.append(", ".join(extras))
            sub_bits.append(self.bowl_omrw_str)
            short_bowl = f"{self.bowl_wickets or 0}/{self.bowl_runs or 0}"
            return (f"{self.bat_headline} & {short_bowl}", "  •  ".join(sub_bits))
        if self.mode == "bowl":
            wk = self.bowl_wickets or 0
            ec = self.economy_str
            sub_bits = [f"{wk} WICKET{'S' if wk != 1 else ''}"]
            if self.bowl_maidens:
                sub_bits.append(f"{self.bowl_maidens} MDN")
            if ec != "—":
                sub_bits.append(f"ECON {ec}")
            return (self.bowl_omrw_str, "  •  ".join(sub_bits))
        extras = []
        if self.bat_fours is not None:
            extras.append(f"{self.bat_fours}×4s")
        if self.bat_sixes is not None:
            extras.append(f"{self.bat_sixes}×6s")
        if self.strike_rate_str != "—":
            extras.append(f"SR {self.strike_rate_str}")
        return (self.bat_headline, "  •  ".join(extras) if extras else "BATTING STANDOUT")


# ---------------------------------------------------------------------------
# 1. Flexible Cricket Stat & Match Score Parsers
# ---------------------------------------------------------------------------

_OMRW_RE = re.compile(r"(?<!\d)(\d{1,2}(?:\.\d)?)\s*-\s*(\d{1,2})\s*-\s*(\d{1,3})\s*-\s*(\d{1,2})(?!\d)")
_SLASH_BOWL_RE = re.compile(
    r"(?<!\d)(\d{1,2})\s*/\s*(\d{1,3})(?:\s*\(\s*(\d{1,2}(?:\.\d)?)\s*(?:ov|overs?)?(?:\s*,?\s*(\d{1,2})\s*(?:m|mdn|maidens?))?\s*\))?",
    re.IGNORECASE,
)
_BAT_RUNS_BALLS_RE = re.compile(r"(?<!\d)(\d{1,3})(\*?)\s*\(\s*(\d{1,3})\s*(?:b|balls?)?\s*\)", re.IGNORECASE)
_FOURS_RE = re.compile(r"(\d{1,2})\s*(?:x|×|\*)\s*4s?\b|(\d{1,2})\s*fours?\b", re.IGNORECASE)
_SIXES_RE = re.compile(r"(\d{1,2})\s*(?:x|×|\*)\s*6s?\b|(\d{1,2})\s*six(?:es|s)?\b|(\d{1,2})\s*sizes?\b", re.IGNORECASE)
_INNINGS_SHORT_RE = re.compile(
    r"^(?P<team>[A-Za-z0-9][A-Za-z0-9 &.'-]{1,42}?)\s+"
    r"(?P<runs>\d{1,3})(?:\s*/\s*(?P<wkts>\d{1,2})|\s+(?P<ao>all\s*out))?"
    r"(?:\s*\(\s*(?P<overs>\d{1,2}(?:\.\d)?)\s*(?:ov|overs?)?\s*\))?$",
    re.IGNORECASE,
)


def parse_stats_into_performer(perf: RecapPerformer, raw_stats: str) -> None:
    """Populate batting and/or bowling fields on ``perf`` from freeform cricket stat text."""
    s = (raw_stats or "").strip()
    if not s:
        return

    # 1) O-M-R-W bowling format (e.g. "4 - 1 - 30 - 4" or "3.2-0-24-3")
    m_omrw = _OMRW_RE.search(s)
    s_rem = s
    if m_omrw:
        perf.bowl_overs = m_omrw.group(1)
        perf.bowl_maidens = int(m_omrw.group(2))
        perf.bowl_runs = int(m_omrw.group(3))
        perf.bowl_wickets = int(m_omrw.group(4))
        s_rem = (s[: m_omrw.start()] + " " + s[m_omrw.end() :]).strip()

    # 2) Batting "50* (30)" + optional "4x4, 3x6"
    m_bat = _BAT_RUNS_BALLS_RE.search(s_rem)
    if m_bat:
        perf.bat_runs = int(m_bat.group(1))
        perf.bat_not_out = bool(m_bat.group(2))
        perf.bat_balls = int(m_bat.group(3))
        s_after_bat = s_rem[: m_bat.start()] + " " + s_rem[m_bat.end() :]
        m4 = _FOURS_RE.search(s_after_bat)
        if m4:
            perf.bat_fours = int(next(g for g in m4.groups() if g is not None))
        m6 = _SIXES_RE.search(s_after_bat)
        if m6:
            perf.bat_sixes = int(next(g for g in m6.groups() if g is not None))
        s_rem = s_after_bat

    # 3) Slash bowling format "4/30 (4 ov, 1m)" if O-M-R-W wasn't already given
    if not perf.has_bowling:
        m_sl = _SLASH_BOWL_RE.search(s_rem)
        if m_sl:
            perf.bowl_wickets = int(m_sl.group(1))
            perf.bowl_runs = int(m_sl.group(2))
            perf.bowl_overs = m_sl.group(3) or "4"
            perf.bowl_maidens = int(m_sl.group(4)) if m_sl.group(4) is not None else 0


def parse_performer_spec(spec: str, *, is_mvp: bool = False) -> RecapPerformer:
    """Parse ``Name | stats [| stats2] [| /path/to/photo.jpg] [| fullbleed|blur-bg|cutout]``."""
    parts = [p.strip() for p in spec.split("|") if p.strip()]
    if not parts:
        raise ValueError("Empty performer specification.")
    name = parts[0]
    perf = RecapPerformer(name=name, is_mvp=is_mvp)
    stat_chunks: list[str] = []
    for tok in parts[1:]:
        low = tok.lower()
        if low in VALID_BG_MODES:
            perf.bg_mode = low
            continue
        cand_p = Path(tok).expanduser()
        if cand_p.suffix.lower() in {".jpg", ".jpeg", ".png", ".webp", ".heic"} or cand_p.exists():
            perf.photo_path = cand_p.resolve()
            continue
        stat_chunks.append(tok)
    if stat_chunks:
        parse_stats_into_performer(perf, "  ".join(stat_chunks))
    return perf


def parse_innings_spec(spec: str, innings_number: int, config: ClubConfig) -> InningsSummary:
    """Parse quick CLI innings strings like ``All Stars Lions & Cubs: 145/10 (19.2)`` or ``GSCC Tigers 146/7 (19.0)``."""
    cleaned = spec.replace(":", " ").strip()
    cleaned = re.sub(r"\s+", " ", cleaned)
    m = _INNINGS_SHORT_RE.match(cleaned)
    if not m:
        raise ValueError(
            f"Could not parse innings '{spec}'. Expected format like 'GSCC Tigers 146/7 (19.0)' or 'All Stars 145 all out (19.2)'."
        )
    team = m.group("team").strip(" -•")
    runs = int(m.group("runs"))
    wkts = 10 if m.group("ao") else (int(m.group("wkts")) if m.group("wkts") is not None else 0)
    overs = m.group("overs") or "20.0"
    words = [w for w in team.split() if w.isalnum() or w[0].isalpha()]
    if len(words) >= 2 and words[0].upper() == "GSCC":
        code = ("GS" + words[1][:2]).upper() if words[1].lower().startswith(("thunder", "bear")) else ("GS" + words[1][0]).upper()
    elif len(words) >= 2:
        code = "".join(w[0] for w in words[:3]).upper()
    else:
        code = (team[:3] or "TM").upper()
    is_gscc = config.is_gscc_team(team)
    return InningsSummary(
        innings_number=innings_number,
        batting_team=team,
        bowling_team="",
        runs=runs,
        wickets=wkts,
        overs_text=overs,
        batting_code=code,
        is_gscc_batting=is_gscc,
        is_gscc_bowling=not is_gscc,
    )


def extract_recap_performers_from_ncca(
    mi: MatchInfo,
    events: Sequence[BallEvent],
    config: ClubConfig,
    *,
    mvp_override: str | None = None,
    mvp_photo: Path | None = None,
    photo_map: dict[str, Path] | None = None,
    max_others: int = 2,
) -> list[RecapPerformer]:
    """Aggregate exact GSCC batting (4s, 6s, SR) & bowling (O-M-R-W, ECON) stats from NCCA BallEvents."""
    photo_lookup = {k.strip().lower(): v for k, v in (photo_map or {}).items()}

    def _find_photo(nm: str) -> Path | None:
        nl = nm.strip().lower()
        if nl in photo_lookup:
            return photo_lookup[nl]
        for k, v in photo_lookup.items():
            if k in nl or nl in k:
                return v
        return None

    # Map innings -> is_gscc_batting
    inn_gscc_bat = {i.innings_number: config.is_gscc_team(i.batting_team) for i in mi.innings}

    bat_stats: dict[str, dict[str, Any]] = defaultdict(lambda: {"runs": 0, "balls": 0, "fours": 0, "sixes": 0, "out": False, "display": ""})
    bowl_balls: dict[str, dict[str, Any]] = defaultdict(lambda: {"legal": 0, "runs": 0, "wkts": 0, "over_runs": defaultdict(int), "over_legal": defaultdict(int), "display": ""})

    for ev in events:
        gscc_batting = inn_gscc_bat.get(ev.innings_number, False) or mi.is_derby
        gscc_bowling = (not inn_gscc_bat.get(ev.innings_number, True)) or mi.is_derby

        if gscc_batting and ev.batter:
            bk = " ".join(ev.batter.lower().split())
            bs = bat_stats[bk]
            bs["display"] = bs["display"] or ev.batter.strip()
            if not ev.is_wide:
                bs["balls"] += 1
            bs["runs"] += ev.runs_off_bat
            if ev.is_four or ev.runs_off_bat == 4:
                bs["fours"] += 1
            if ev.is_six or ev.runs_off_bat == 6:
                bs["sixes"] += 1
            if ev.is_wicket and (not ev.dismissal_text or bk.split()[0] in ev.dismissal_text.lower()):
                bs["out"] = True

        if gscc_bowling and ev.bowler:
            wk = " ".join(ev.bowler.lower().split())
            bw = bowl_balls[wk]
            bw["display"] = bw["display"] or ev.bowler.strip()
            legal = not (ev.is_wide or ev.is_noball)
            if legal:
                bw["legal"] += 1
                bw["over_legal"][(ev.innings_number, ev.over)] += 1
            conceded = ev.runs_off_bat + (ev.extras if (ev.is_wide or ev.is_noball) else 0)
            bw["runs"] += conceded
            bw["over_runs"][(ev.innings_number, ev.over)] += conceded
            if ev.is_wicket and "run out" not in (ev.dismissal_text or "").lower():
                bw["wkts"] += 1

    candidates: dict[str, RecapPerformer] = {}
    for bk, bs in bat_stats.items():
        if bs["runs"] <= 0 and bs["balls"] <= 0:
            continue
        p = candidates.get(bk) or RecapPerformer(name=bs["display"])
        p.bat_runs = bs["runs"]
        p.bat_balls = bs["balls"]
        p.bat_fours = bs["fours"]
        p.bat_sixes = bs["sixes"]
        p.bat_not_out = not bs["out"]
        candidates[bk] = p

    for wk, bw in bowl_balls.items():
        if bw["legal"] <= 0 and bw["wkts"] <= 0:
            continue
        p = candidates.get(wk) or RecapPerformer(name=bw["display"])
        overs_whole, rem_b = divmod(bw["legal"], 6)
        p.bowl_overs = f"{overs_whole}.{rem_b}" if rem_b else f"{overs_whole}"
        maidens = sum(1 for k_ov, l_cnt in bw["over_legal"].items() if l_cnt >= 6 and bw["over_runs"][k_ov] == 0)
        p.bowl_maidens = maidens
        p.bowl_runs = bw["runs"]
        p.bowl_wickets = bw["wkts"]
        candidates[wk] = p

    # Also merge mi.top_performers (important when NCCA source is summary-only JSON without ball-by-ball!)
    for row in mi.top_performers:
        _, nm, st = ov._parse_performer_row(row)
        if not nm:
            continue
        nk = " ".join(nm.lower().split())
        existing = next((v for k, v in candidates.items() if k == nk or k in nk or nk in k), None)
        if existing is None:
            existing = RecapPerformer(name=nm)
            parse_stats_into_performer(existing, st)
            candidates[nk] = existing
        else:
            # Fill missing discipline if summary had a stat not in partial events
            tmp = RecapPerformer(name=nm)
            parse_stats_into_performer(tmp, st)
            if not existing.has_batting and tmp.has_batting:
                existing.bat_runs, existing.bat_balls, existing.bat_not_out = tmp.bat_runs, tmp.bat_balls, tmp.bat_not_out
                existing.bat_fours, existing.bat_sixes = tmp.bat_fours, tmp.bat_sixes
            if not existing.has_bowling and tmp.has_bowling:
                existing.bowl_overs, existing.bowl_maidens = tmp.bowl_overs, tmp.bowl_maidens
                existing.bowl_runs, existing.bowl_wickets = tmp.bowl_runs, tmp.bowl_wickets

    def _impact_score(p: RecapPerformer) -> float:
        pts = float(p.bat_runs or 0) + (8.0 if (p.bat_runs or 0) >= 50 else 0.0)
        pts += float(p.bowl_wickets or 0) * 24.0 + float(p.bowl_maidens or 0) * 6.0
        return pts

    ranked = sorted(candidates.values(), key=_impact_score, reverse=True)
    if not ranked:
        fallback_nm = mvp_override or mi.player_of_match or "GSCC Standout"
        return [RecapPerformer(name=fallback_nm, is_mvp=True, photo_path=mvp_photo)]

    target_mvp = (mvp_override or mi.player_of_match or "").strip().lower()
    mvp_perf: RecapPerformer | None = None
    if target_mvp:
        for p in ranked:
            pl = p.name.lower()
            if pl == target_mvp or target_mvp in pl or pl in target_mvp:
                mvp_perf = p
                break
    if mvp_perf is None:
        mvp_perf = ranked[0]

    mvp_perf.is_mvp = True
    mvp_perf.photo_path = mvp_photo or _find_photo(mvp_perf.name)
    others = [p for p in ranked if p is not mvp_perf][: max(0, max_others)]
    for o in others:
        o.photo_path = _find_photo(o.name)
    return [mvp_perf, *others]


# ---------------------------------------------------------------------------
# 2. Smart Face-Aware Photo Engine (fullbleed #1 | blur-bg #2 | cutout #3)
# ---------------------------------------------------------------------------


def detect_subject_anatomy(img_path: Path) -> dict[str, Any]:
    """Run local Apple Vision face + foreground instance mask scan (<80ms) with safe heuristic fallback."""
    with Image.open(img_path) as raw_im:
        im = ImageOps.exif_transpose(raw_im).convert("RGB")
    iw, ih = im.size
    res: dict[str, Any] = {
        "width": iw,
        "height": ih,
        "face_cx": iw * 0.5,
        "face_top": ih * 0.18,
        "face_bot": ih * 0.36,
        "face_h": ih * 0.18,
        "crown_top": ih * 0.08,
        "opt_cx": iw * 0.5,
        "mask": None,
        "vision_ok": False,
    }
    try:
        import Quartz  # type: ignore[import-not-found]
        import Vision  # type: ignore[import-not-found]
        import objc  # type: ignore[import-not-found]
        from Foundation import NSURL  # type: ignore[import-not-found]

        # Save EXIF-normalized temp copy ONLY if EXIF orientation differed, else pass img_path directly
        tmp_norm: Path | None = None
        with Image.open(img_path) as raw_chk:
            if raw_chk.size != (iw, ih) or raw_chk.getexif().get(274, 1) != 1:
                import tempfile
                fd_p = Path(tempfile.mktemp(suffix=".jpg"))
                im.save(fd_p, quality=95)
                tmp_norm = fd_p

        scan_p = tmp_norm or img_path
        try:
            with objc.autorelease_pool():
                url = NSURL.fileURLWithPath_(str(scan_p.resolve()))
                handler = Vision.VNImageRequestHandler.alloc().initWithURL_options_(url, None)
                freq = Vision.VNDetectFaceRectanglesRequest.alloc().init()
                reqs: list[Any] = [freq]
                mreq = None
                if hasattr(Vision, "VNGenerateForegroundInstanceMaskRequest"):
                    mreq = Vision.VNGenerateForegroundInstanceMaskRequest.alloc().init()
                    reqs.append(mreq)
                ok, _ = handler.performRequests_error_(reqs, None)
                if ok and freq.results():
                    xs0, ys0, xs1, ys1 = [], [], [], []
                    for r in freq.results():
                        fb = r.boundingBox()
                        fx0 = float(fb.origin.x) * iw
                        fw = float(fb.size.width) * iw
                        fh = float(fb.size.height) * ih
                        fy0 = (1.0 - float(fb.origin.y) - float(fb.size.height)) * ih
                        xs0.append(fx0)
                        ys0.append(fy0)
                        xs1.append(fx0 + fw)
                        ys1.append(fy0 + fh)
                    x0, y0, x1, y1 = min(xs0), min(ys0), max(xs1), max(ys1)
                    fh_u = max(1.0, y1 - y0)
                    res.update(
                        face_cx=0.5 * (x0 + x1),
                        face_top=y0,
                        face_bot=y1,
                        face_h=fh_u,
                        crown_top=max(0.0, y0 - 0.65 * fh_u),
                        opt_cx=0.5 * (x0 + x1),
                        vision_ok=True,
                    )
                if ok and mreq is not None and mreq.results():
                    obs = mreq.results()[0]
                    pb, _ = obs.generateScaledMaskForImageForInstances_fromRequestHandler_error_(
                        obs.allInstances(), handler, None
                    )
                    if pb is not None:
                        Quartz.CVPixelBufferLockBaseAddress(pb, 0)
                        mw = Quartz.CVPixelBufferGetWidth(pb)
                        mh = Quartz.CVPixelBufferGetHeight(pb)
                        bpr = Quartz.CVPixelBufferGetBytesPerRow(pb)
                        arr = np.frombuffer(
                            Quartz.CVPixelBufferGetBaseAddress(pb).as_buffer(mh * bpr), dtype=np.float32
                        ).reshape((mh, bpr // 4))[:, :mw]
                        Quartz.CVPixelBufferUnlockBaseAddress(pb, 0)
                        mask_im = Image.fromarray(np.clip(arr * 255.0, 0, 255).astype(np.uint8), mode="L").resize(
                            (iw, ih), Image.Resampling.BILINEAR
                        )
                        res["mask"] = mask_im
                        res["vision_ok"] = True
                        mb = mask_im.point(lambda p: 255 if p > 64 else 0).getbbox()
                        if mb:
                            # If a face was found, crown_top is min(face_hair_est, mask_top) unless mask_top is a raised bat far above head
                            hair_est = res["crown_top"]
                            res["crown_top"] = float(mb[1]) if mb[1] >= hair_est - 0.8 * res["face_h"] else hair_est
                            res["opt_cx"] = 0.60 * res["face_cx"] + 0.40 * (0.5 * (mb[0] + mb[2]))
        finally:
            if tmp_norm is not None:
                tmp_norm.unlink(missing_ok=True)
    except Exception:
        pass
    return res


def _defringed_cutout(im_rgb: Image.Image, mask_l: Image.Image) -> Image.Image:
    """1px outer erosion + cyan sky-spill suppression + subtle contrast pop on foreground subject."""
    arr_rgb = np.asarray(im_rgb, dtype=np.float32).copy()
    a_orig = np.asarray(mask_l, dtype=np.float32)
    eroded = mask_l.filter(ImageFilter.MinFilter(3))
    smooth_a = np.asarray(eroded.filter(ImageFilter.GaussianBlur(0.9)), dtype=np.float32)
    edge = (a_orig > 10.0) & (smooth_a < 235.0)
    r_c, g_c, b_c = arr_rgb[..., 0], arr_rgb[..., 1], arr_rgb[..., 2]
    blue_ex = np.maximum(0.0, b_c - np.maximum(r_c, g_c * 0.95))
    arr_rgb[..., 2] = np.where(edge, b_c - blue_ex * 0.75, b_c)
    arr_rgb[..., 1] = np.where(edge, g_c - blue_ex * 0.25, g_c)
    enh = ImageEnhance.Sharpness(
        ImageEnhance.Contrast(Image.fromarray(np.clip(arr_rgb, 0, 255).astype(np.uint8), mode="RGB")).enhance(1.06)
    ).enhance(1.10)
    rgba = enh.convert("RGBA")
    rgba.putalpha(Image.fromarray(np.clip(smooth_a, 0, 255).astype(np.uint8), mode="L"))
    return rgba


def _make_recap_stadium_bg(
    config: ClubConfig,
    team_name: str,
    *,
    spotlight_y: float = 0.48,
    watermark_y: int = 485,
    watermark_alpha: float = 0.055,
) -> Image.Image:
    w, h = config.width, config.height
    c = config.colors
    has_squad = bool(team_name and config.squad_key(team_name))
    sq_accent, sq_glow = config.squad_theme(team_name if has_squad else "")
    sw, sh = w // 4, h // 4
    yy, xx = np.mgrid[0:sh, 0:sw].astype(np.float32)
    xn = xx / float(sw - 1)
    yn = yy / float(sh - 1)
    br0, bg0, bb0 = ov._hex_rgba(c.obsidian_deep)[:3]
    br1, bg1, bb1 = ov._hex_rgba("#150A09")[:3]
    r = br0 + (br1 - br0) * yn
    g = bg0 + (bg1 - bg0) * yn
    b = bb0 + (bb1 - bb0) * yn
    g_club = np.exp(-(((xn - 0.15) / 0.48) ** 2 + ((yn - 0.14) / 0.22) ** 2))
    g_back = np.exp(-(((xn - 0.50) / 0.36) ** 2 + ((yn - spotlight_y) / 0.19) ** 2))
    g_floor = np.exp(-(((xn - 0.50) / 0.62) ** 2 + ((yn - 0.88) / 0.18) ** 2))
    cr, cg, cb = ov._hex_rgba(c.crimson_glow)[:3]
    ar, ag, ab = ov._hex_rgba(sq_accent)[:3]
    gr, gg, gb = ov._hex_rgba(sq_glow)[:3]
    sr, sg, sb = gr * 0.35 + ar * 0.65, gg * 0.35 + ag * 0.65, gb * 0.35 + ab * 0.65
    r = np.clip(r + g_club * (cr - r) * 0.50 + g_back * (sr - r) * 0.58 + g_floor * (sr - r) * 0.34, 0, 255)
    g = np.clip(g + g_club * (cg - g) * 0.50 + g_back * (sg - g) * 0.58 + g_floor * (sg - g) * 0.34, 0, 255)
    b = np.clip(b + g_club * (cb - b) * 0.50 + g_back * (sb - b) * 0.58 + g_floor * (sb - b) * 0.34, 0, 255)
    canvas = Image.fromarray(np.stack([r, g, b, np.full_like(r, 255.0)], axis=-1).astype(np.uint8), mode="RGBA").resize(
        (w, h), Image.Resampling.BICUBIC
    )
    if has_squad:
        wm = ov._load_squad_logo(config, team_name, 600)
        if wm is not None:
            wr, wg, wb, wa = wm.split()
            wa = Image.fromarray((np.asarray(wa, dtype=np.float32) * watermark_alpha).clip(0, 255).astype(np.uint8), mode="L")
            wm_faint = Image.merge("RGBA", (wr, wg, wb, wa))
            canvas.alpha_composite(wm_faint, ((w - wm_faint.width) // 2, watermark_y))
    return canvas


def _draw_giant_outlined_stat(
    canvas: Image.Image,
    config: ClubConfig,
    accent_hex: str,
    bg_stat: str,
    *,
    y_top: int = 595,
    fill_alpha: int = 28,
    stroke_alpha: int = 118,
) -> None:
    if not bg_stat:
        return
    w, h = config.width, config.height
    txt_layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    td = ImageDraw.Draw(txt_layer)
    f_giant = ov._fit_font(td, config, bg_stat, 880, 310, 190, "black")
    bbox_t = td.textbbox((0, 0), bg_stat, font=f_giant, stroke_width=6)
    gw = bbox_t[2] - bbox_t[0]
    gx = (w - gw) // 2 - bbox_t[0]
    gy = y_top - bbox_t[1]
    td.text(
        (gx, gy),
        bg_stat,
        font=f_giant,
        fill=ov._hex_rgba(accent_hex, fill_alpha),
        stroke_width=5,
        stroke_fill=ov._hex_rgba(accent_hex, stroke_alpha),
    )
    canvas.alpha_composite(txt_layer, (0, 0))


def prepare_recap_photo_layer(
    photo_path: Path | None,
    mi: MatchInfo,
    config: ClubConfig,
    *,
    bg_mode: str = "fullbleed",
    bg_stat: str = "",
) -> tuple[Image.Image, bool]:
    """Build the 1080x1920 RGBA background + subject layer and return ``(image, compact_chrome)``.

    Guarantees zero overlap between the player's head/eyes and the Top Header / Bottom Stat Dock
    across wide shots, tight waist-up crops, extreme chest-up selfies, and 16:9 landscape photos.
    """
    w, h = config.width, config.height
    tname = "" if mi.is_derby else mi.gscc_team
    sq_accent, sq_glow = config.squad_theme(tname)
    mode = (bg_mode or config.recap_bg_mode or "fullbleed").strip().lower()
    if mode not in VALID_BG_MODES:
        mode = "fullbleed"

    # Graceful no-photo poster fallback: Studio Stadium BG + Squad Crest + Giant Outlined Stat
    if photo_path is None or not Path(photo_path).exists():
        canvas = _make_recap_stadium_bg(config, tname, spotlight_y=0.48, watermark_y=520, watermark_alpha=0.05)
        _draw_giant_outlined_stat(canvas, config, sq_accent, bg_stat, y_top=680, fill_alpha=36, stroke_alpha=135)
        crest = (None if mi.is_derby else ov._load_squad_logo(config, mi.gscc_team, 310)) or ov._load_club_logo(config, 310)
        canvas.alpha_composite(crest, ((w - crest.width) // 2, 480))
        return canvas, False

    with Image.open(photo_path) as raw_im:
        im = ImageOps.exif_transpose(raw_im).convert("RGB")
    iw, ih = im.size
    anat = detect_subject_anatomy(photo_path)
    mask_l: Image.Image | None = anat.get("mask")

    # MODE 3 (Option #3): 3D Studio Cutout (falls back to fullbleed if Vision foreground mask unavailable)
    if mode == "cutout" and mask_l is not None and mask_l.getbbox() is not None:
        cut_full = _defringed_cutout(im, mask_l)
        bbox = mask_l.getbbox()
        assert bbox is not None
        cut_tight = cut_full.crop(bbox)
        opt_cx_cut = max(0.0, min(float(cut_tight.width), anat["opt_cx"] - bbox[0]))

        canvas = _make_recap_stadium_bg(config, tname, spotlight_y=0.48, watermark_y=485, watermark_alpha=0.055)
        _draw_giant_outlined_stat(canvas, config, sq_accent, bg_stat, y_top=595)

        target_h = 805
        scale_c = target_h / float(max(1, cut_tight.height))
        subj = cut_tight.resize((max(1, int(cut_tight.width * scale_c)), target_h), Image.Resampling.LANCZOS)
        s_alpha = np.asarray(subj.getchannel("A"), dtype=np.float32)
        fade_start = int(target_h * 0.65)
        ramp = np.ones((target_h, 1), dtype=np.float32)
        ramp[fade_start:, 0] = np.linspace(1.0, 0.0, target_h - fade_start) ** 1.35
        subj.putalpha(Image.fromarray(np.clip(s_alpha * ramp, 0, 255).astype(np.uint8), mode="L"))

        sx = int(round(w * 0.5 - opt_cx_cut * scale_c))
        canvas.alpha_composite(subj, (sx, 442))
        return canvas, False

    # MODE 1 ('fullbleed', Default) & MODE 2 ('blur-bg', DSLR Portrait Bokeh) — Smart Face-Aware Reframing!
    # Step 1: Determine horizontal crop/scale so subject fills 1080px width cleanly while centered optically
    ar_portrait = 0.72  # keep comfortable horizontal context if photo is ultra-wide landscape
    crop_x0, crop_x1 = 0, iw
    if iw / float(max(1, ih)) > 1.05:
        # Wide/landscape photo: keep full width unless ultra-panoramic (>2.0:1)
        if iw / float(max(1, ih)) > 1.85:
            keep_w = int(ih * 1.65)
            cx_i = int(anat["opt_cx"])
            crop_x0 = max(0, min(iw - keep_w, cx_i - keep_w // 2))
            crop_x1 = crop_x0 + keep_w
    elif ih / float(max(1, iw)) > 1.55:
        # Already tall 9:16 portrait
        crop_x0, crop_x1 = 0, iw
    else:
        # Standard 3:4 / 4:5 portrait: crop gently around optical center if plenty of headroom exists
        nat_scale = h / float(max(1, ih))
        if anat["crown_top"] * nat_scale >= 448.0 and int(ih * (w / float(h))) <= iw:
            keep_w = int(round(ih * (w / float(h))))
            cx_i = int(anat["opt_cx"])
            crop_x0 = max(0, min(iw - keep_w, cx_i - keep_w // 2))
            crop_x1 = crop_x0 + keep_w
    _ = ar_portrait

    sub_im = im.crop((crop_x0, 0, crop_x1, ih))
    sub_mask = mask_l.crop((crop_x0, 0, crop_x1, ih)) if mask_l is not None else None
    sw_in, sh_in = sub_im.size

    scale = w / float(max(1, sw_in))
    vital_span_px = ((anat["face_bot"] + 0.90 * anat["face_h"]) - anat["crown_top"]) * scale
    compact = vital_span_px > 540.0
    safe_top = 414.0 if compact else 444.0
    safe_bot = 1128.0 if compact else 1106.0

    # Extreme macro safety valve: if face alone exceeds clear stage even at 1080px width, scale gently to 0.82x
    macro_zoom_out = vital_span_px > (safe_bot - safe_top)
    if macro_zoom_out:
        scale = min(scale, (safe_bot - safe_top) / max(1.0, vital_span_px))

    nw, nh = max(1, int(round(sw_in * scale))), max(1, int(round(sh_in * scale)))
    fg_rgb = sub_im.resize((nw, nh), Image.Resampling.LANCZOS)
    px = (w - nw) // 2

    # Position Y so hair/crown sits cleanly at safe_top (never behind header!)
    crown_scaled = anat["crown_top"] * scale
    if nh >= h and (crown_scaled >= safe_top):
        # Tall photo with plenty of natural sky headroom (like the uploaded 3:4 sunny field photo!)
        py = max(h - nh, min(0, int(round(456.0 - crown_scaled))))
    else:
        py = int(round(safe_top - crown_scaled))
        if py < 0 and py + nh < h:
            py = max(py, h - nh)

    def _build_extended_canvas(src_rgb: Image.Image) -> Image.Image:
        # Base ambient backdrop (used only if macro_zoom_out leaves side margin)
        amb_s = max(w / float(max(1, sw_in)), h / float(max(1, sh_in))) * 1.08
        amb = sub_im.resize((int(sw_in * amb_s), int(sh_in * amb_s)), Image.Resampling.BILINEAR)
        amb = amb.crop(((amb.width - w) // 2, (amb.height - h) // 2, (amb.width + w) // 2, (amb.height + h) // 2))
        ext = amb.filter(ImageFilter.GaussianBlur(34)).convert("RGBA")
        if not macro_zoom_out:
            if py > 0:
                sh_top = min(nh, max(48, int(nh * 0.25)))
                top_m = src_rgb.crop((0, 0, nw, sh_top)).transpose(Image.Transpose.FLIP_TOP_BOTTOM)
                top_fill = top_m.resize((w, py + 110), Image.Resampling.BICUBIC).filter(ImageFilter.GaussianBlur(30))
                ext.paste(top_fill.convert("RGBA"), (0, 0))
            if py + nh < h:
                sh_bot = min(nh, max(48, int(nh * 0.25)))
                bot_m = src_rgb.crop((0, nh - sh_bot, nw, nh)).transpose(Image.Transpose.FLIP_TOP_BOTTOM)
                bot_fill = bot_m.resize((w, h - (py + nh) + 110), Image.Resampling.BICUBIC).filter(
                    ImageFilter.GaussianBlur(30)
                )
                ext.paste(bot_fill.convert("RGBA"), (0, max(0, py + nh - 110)))

        m_arr = np.ones((nh, nw), dtype=np.float32)
        if py > 0:
            ft = min(76, max(1, nh // 4))
            m_arr[:ft, :] *= np.linspace(0.0, 1.0, ft)[:, None]
        if py + nh < h:
            fb_n = min(76, max(1, nh // 4))
            m_arr[-fb_n:, :] *= np.linspace(1.0, 0.0, fb_n)[:, None]
        if px > 0:
            fl = min(56, max(1, nw // 5))
            m_arr[:, :fl] *= np.linspace(0.0, 1.0, fl)[None, :]
            m_arr[:, -fl:] *= np.linspace(1.0, 0.0, fl)[None, :]
        fg_a = src_rgb.convert("RGBA")
        fg_a.putalpha(Image.fromarray(np.clip(m_arr * 255.0, 0, 255).astype(np.uint8), mode="L"))
        ext.alpha_composite(fg_a, (px, py))
        return ext

    if mode == "blur-bg" and sub_mask is not None and sub_mask.getbbox() is not None:
        base_ext = _build_extended_canvas(fg_rgb).convert("RGB").filter(ImageFilter.GaussianBlur(11))
        bg_arr = np.asarray(base_ext, dtype=np.float32) * 0.72
        ar, ag, ab = ov._hex_rgba(sq_accent)[:3]
        gr, gg, gb = ov._hex_rgba(sq_glow)[:3]
        sr, sg, sb = gr * 0.55 + ar * 0.45, gg * 0.55 + ag * 0.45, gb * 0.55 + ab * 0.45
        bg_arr[..., 0] = np.clip(bg_arr[..., 0] * 0.80 + sr * 0.24, 0, 255)
        bg_arr[..., 1] = np.clip(bg_arr[..., 1] * 0.80 + sg * 0.24, 0, 255)
        bg_arr[..., 2] = np.clip(bg_arr[..., 2] * 0.80 + sb * 0.24, 0, 255)
        canvas = Image.fromarray(bg_arr.astype(np.uint8), mode="RGB").convert("RGBA")
        shoulder_y = int(max(580.0, py + (anat["face_bot"] + 0.15 * anat["face_h"]) * scale))
        _draw_giant_outlined_stat(canvas, config, sq_accent, bg_stat, y_top=min(760, shoulder_y), fill_alpha=24, stroke_alpha=108)
        subj_cut = _defringed_cutout(fg_rgb, sub_mask.resize((nw, nh), Image.Resampling.BILINEAR))
        canvas.alpha_composite(subj_cut, (px, py))
    else:
        canvas = _build_extended_canvas(fg_rgb)

    # Cinematic top + bottom atmospheric obsidian/squad scrim (leaves player portrait window 100% bright & clear!)
    yy = np.linspace(0, 1, h, dtype=np.float32)[:, None]
    scrim = np.zeros((h, w, 4), dtype=np.uint8)
    ar_g, ag_g, ab_g = ov._hex_rgba(sq_glow)[:3]
    top_end = 0.23 if compact else 0.285
    top_w = np.clip((top_end - yy) / top_end, 0, 1) ** 1.15
    bot_w = np.clip((yy - 0.54) / 0.25, 0, 1) ** 1.15
    scrim[..., 0] = np.clip(14 + bot_w * (ar_g * 0.35) + top_w * 18, 0, 255).astype(np.uint8)
    scrim[..., 1] = np.clip(11 + bot_w * (ag_g * 0.35) + top_w * 5, 0, 255).astype(np.uint8)
    scrim[..., 2] = np.clip(10 + bot_w * (ab_g * 0.35) + top_w * 5, 0, 255).astype(np.uint8)
    scrim[..., 3] = np.clip(np.maximum(top_w * 236.0, bot_w * 246.0), 0, 248).astype(np.uint8)
    canvas.alpha_composite(Image.fromarray(scrim, mode="RGBA"), (0, 0))
    return canvas, compact


# ---------------------------------------------------------------------------
# 3. Card Data & Pillow Renderers (Slides 1..N + Scorecard Slide)
# ---------------------------------------------------------------------------


def format_match_score_strip(mi: MatchInfo) -> str:
    if len(mi.innings) >= 2:
        parts = []
        for inn in mi.innings[:2]:
            code = ov._innings_monogram(inn)
            sc = f"{inn.runs}" if inn.wickets >= 10 else f"{inn.runs}/{inn.wickets}"
            ov_s = f" ({inn.overs_text})" if inn.overs_text else ""
            parts.append(f"{code} {sc}{ov_s}")
        return "   •   ".join(parts)
    if mi.series and mi.date:
        return f"{mi.series.upper()}   •   {mi.date.upper()}"
    return (mi.title or "GSCC MATCHDAY RECAP").upper()


def _slide_header_spec(mi: MatchInfo, config: ClubConfig, slide_idx: int, total_player_slides: int) -> tuple[str, str]:
    """Return ``(top_pill_text, pill_style)`` where pill_style in {'gold', 'squad', 'loss'}."""
    is_loss = ov._gscc_perspective(mi, config) == "loss"
    if slide_idx == 0:
        if is_loss:
            return ("TOUGH FIGHT  •  STANDOUT", "loss")
        head, _ = ov._result_headline(mi, config)
        return (head or "MATCHDAY MVP", "gold")
    return (f"TOP PERFORMER  •  {slide_idx + 1} OF {total_player_slides}", "squad")


def _performer_badges(perf: RecapPerformer, mi: MatchInfo, config: ClubConfig) -> tuple[str, str]:
    is_loss = ov._gscc_perspective(mi, config) == "loss"
    if perf.badge_override:
        b = perf.badge_override.upper()
    elif perf.is_mvp:
        b = "STANDOUT EFFORT" if is_loss else "PLAYER OF THE MATCH"
    elif perf.mode == "bowl":
        b = "TOP BOWLER"
    elif perf.mode == "allrounder":
        b = "ALL-ROUND STAR"
    else:
        b = "TOP BATTER"

    if perf.role_kicker_override:
        rk = perf.role_kicker_override.upper()
    elif perf.mode == "allrounder":
        rk = "ALL-ROUND IMPACT"
    elif perf.mode == "bowl":
        rk = "SPELL OF THE MATCH"
    else:
        rk = "BATTING MASTERCLASS" if perf.is_mvp else "MATCHDAY STANDOUT"
    return b, rk


def build_recap_player_card_data(
    mi: MatchInfo,
    config: ClubConfig,
    perf: RecapPerformer,
    bg_layer_path: Path,
    *,
    slide_idx: int,
    total_player_slides: int,
    compact_chrome: bool = False,
) -> dict[str, Any]:
    from gscc_highlights.hf_cards import _colors, _crest_paths

    top_pill, pill_style = _slide_header_spec(mi, config, slide_idx, total_player_slides)
    badge_txt, role_lbl = _performer_badges(perf, mi, config)
    mode = perf.mode

    bat_chips = [
        {"label": "FOURS", "value": str(perf.bat_fours if perf.bat_fours is not None else "—")},
        {"label": "SIXES", "value": str(perf.bat_sixes if perf.bat_sixes is not None else "—")},
        {"label": "SR", "value": perf.strike_rate_str},
    ]
    bowl_chips = [
        {"label": "WICKETS", "value": str(perf.bowl_wickets if perf.bowl_wickets is not None else 0)},
        {"label": "MAIDEN", "value": str(perf.bowl_maidens if perf.bowl_maidens is not None else 0)},
        {"label": "ECON", "value": perf.economy_str},
    ]
    bat_sub_parts = []
    if perf.bat_fours is not None:
        bat_sub_parts.append(f"{perf.bat_fours} × 4s")
    if perf.bat_sixes is not None:
        bat_sub_parts.append(f"{perf.bat_sixes} × 6s")
    bat_ar_sub = "   •   ".join(bat_sub_parts) if bat_sub_parts else "BATTING"
    mdn_n = perf.bowl_maidens or 0
    bowl_ar_sub = f"O - M - R - W   •   {mdn_n} MDN" if mdn_n > 0 else "OV  -  M  -  R  -  W"

    return {
        "colors": _colors(config, mi),
        "crests": _crest_paths(mi, config),
        "bgImage": bg_layer_path,
        "compact": compact_chrome,
        "topPill": top_pill,
        "pillStyle": pill_style,
        "scoreStrip": format_match_score_strip(mi),
        "isMvp": perf.is_mvp,
        "badge": badge_txt,
        "roleLabel": role_lbl,
        "playerName": perf.name.upper(),
        "mode": mode,
        "batHeadline": perf.bat_headline,
        "batSr": f"SR {perf.strike_rate_str}" if perf.strike_rate_str != "—" else "",
        "batArSub": bat_ar_sub,
        "batChips": bat_chips,
        "bowlHeadline": perf.bowl_omrw_str,
        "bowlEcon": f"ECON {perf.economy_str}" if perf.economy_str != "—" else "",
        "bowlArSub": bowl_ar_sub,
        "bowlChips": bowl_chips,
        "handle": config.instagram_handle,
        "website": config.website,
    }


def render_recap_player_png(
    mi: MatchInfo,
    config: ClubConfig,
    perf: RecapPerformer,
    out_path: Path,
    *,
    slide_idx: int = 0,
    total_player_slides: int = 1,
    bg_mode: str | None = None,
    prepared_bg: tuple[Image.Image, bool] | None = None,
) -> Path:
    """Render pixel-accurate 1080x1920 Recap Player Slide PNG/JPG via Pillow (fallback & --slides export)."""
    w = config.width
    c = config.colors
    tname = "" if mi.is_derby else mi.gscc_team
    has_squad = bool(tname and config.squad_key(tname))
    sq_accent, _ = config.squad_theme(tname if has_squad else "")
    eff_mode = bg_mode or perf.bg_mode or config.recap_bg_mode

    if prepared_bg is not None:
        base_rgba, compact = prepared_bg
        out = base_rgba.copy()
    else:
        out, compact = prepare_recap_photo_layer(
            perf.photo_path, mi, config, bg_mode=eff_mode, bg_stat=perf.bg_stat_str
        )

    draw = ImageDraw.Draw(out)
    top_pill, pill_style = _slide_header_spec(mi, config, slide_idx, total_player_slides)
    score_strip = format_match_score_strip(mi)
    badge_txt, role_lbl = _performer_badges(perf, mi, config)

    # 1) Top Header (centered on 540px, y=252 standard / y=226 compact -> 100% inside 3:4 & 4:5 IG Grid!)
    hy_shift = -26 if compact else 0
    ch_sz = 68 if compact else 74
    club_crest = ov._load_club_logo(config, ch_sz)
    sq_crest = None if mi.is_derby else ov._load_squad_logo(config, mi.gscc_team, ch_sz)
    cy = 252 + hy_shift
    if sq_crest is not None:
        gap = 24
        tot_w = club_crest.width + gap + sq_crest.width
        cx = (w - tot_w) // 2
        out.alpha_composite(club_crest, (cx, cy + (ch_sz - club_crest.height) // 2))
        div_x = cx + club_crest.width + gap // 2
        draw.line([(div_x, cy + 10), (div_x, cy + ch_sz - 10)], fill=ov._hex_rgba(sq_accent, 220), width=2)
        out.alpha_composite(sq_crest, (cx + club_crest.width + gap, cy + (ch_sz - sq_crest.height) // 2))
    else:
        out.alpha_composite(club_crest, ((w - club_crest.width) // 2, cy))

    f_pill = ov._fit_font(draw, config, top_pill, 710, 21, 16, "black")
    ptw, pth, _ = ov._measure_tracked(draw, top_pill, f_pill, tracking=2)
    pw, ph = min(760, ptw + 50), pth + 20
    py_pill = (330 if compact else 338) + hy_shift
    if pill_style == "loss":
        pill = ov._make_clipped_panel(
            pw, ph, radius=ph // 2, fill_top=ov._hex_rgba(c.maroon_hover, 248), fill_bot=ov._hex_rgba(c.maroon_dark, 248), outline=ov._hex_rgba(sq_accent, 235), outline_width=2
        )
        p_fg = ov._hex_rgba(c.pure_white)
    elif pill_style == "squad":
        pill = ov._make_clipped_panel(
            pw, ph, radius=ph // 2, fill_top=ov._hex_rgba("#221A18", 242), fill_bot=ov._hex_rgba("#120E0D", 248), outline=ov._hex_rgba(sq_accent, 240), outline_width=2
        )
        p_fg = ov._hex_rgba(sq_accent)
    else:
        pill = ov._make_clipped_panel(
            pw, ph, radius=ph // 2, fill_top=ov._hex_rgba(c.gold_soft, 255), fill_bot=ov._hex_rgba(c.gold_accent, 255)
        )
        p_fg = ov._hex_rgba(c.obsidian_deep)
    out.alpha_composite(pill, ((w - pw) // 2, py_pill))
    ov._draw_text_top(draw, (w - ptw) // 2, py_pill + (ph - pth) // 2, top_pill, f_pill, p_fg, tracking=2)

    f_sc = ov._fit_font(draw, config, score_strip, 720, 20, 15, "extrabold")
    stw, sth, _ = ov._measure_tracked(draw, score_strip, f_sc, tracking=1)
    spw, sph = min(760, stw + 38), sth + 14
    spy = py_pill + ph + 10
    sc_pill = ov._make_clipped_panel(
        spw, sph, radius=sph // 2, fill_top=ov._hex_rgba("#1E1816", 232), fill_bot=ov._hex_rgba("#120E0D", 240), outline=ov._hex_rgba(sq_accent, 145), outline_width=1
    )
    out.alpha_composite(sc_pill, ((w - spw) // 2, spy))
    ov._draw_text_top(draw, (w - stw) // 2, spy + (sph - sth) // 2, score_strip, f_sc, ov._hex_rgba(c.warm_white, 240), tracking=1)

    # 2) Symmetric 540px Stat Dock (x=160..920)
    dy_shift = 22 if compact else 0
    mode = perf.mode
    lx, cw = RECAP_CARD_X, RECAP_CARD_W
    ch = 312 if mode == "allrounder" else 304
    ly = (1418 - ch) + dy_shift
    panel = ov._make_clipped_panel(
        cw, ch, radius=24, fill_top=ov._hex_rgba(c.surface_glass, 244), fill_bot=ov._hex_rgba(c.obsidian_deep, 250), outline=ov._hex_rgba(sq_accent, 235), outline_width=3
    )
    pd = ImageDraw.Draw(panel)
    pd.line([(34, 2), (cw - 34, 2)], fill=ov._hex_rgba(c.gold_soft if perf.is_mvp else sq_accent, 255), width=4)

    f_b = ov._load_font(config, 19, "black")
    btw, bth, _ = ov._measure_tracked(pd, badge_txt, f_b, tracking=2)
    bw, bh = btw + 32, bth + 16
    if perf.is_mvp:
        bp = ov._make_clipped_panel(bw, bh, radius=10, fill_top=ov._hex_rgba(c.gold_soft, 255), fill_bot=ov._hex_rgba(c.gold_accent, 255))
        bfg = ov._hex_rgba(c.obsidian_deep)
    elif mode == "bowl":
        bp = ov._make_clipped_panel(bw, bh, radius=10, fill_top=ov._hex_rgba(c.crimson_signal, 255), fill_bot=ov._hex_rgba(c.maroon_dark, 255))
        bfg = ov._hex_rgba(c.pure_white)
    else:
        bp = ov._make_clipped_panel(bw, bh, radius=10, fill_top=ov._hex_rgba(sq_accent, 255))
        bfg = ov._hex_rgba(c.obsidian_deep)
    panel.alpha_composite(bp, (26, 22))
    ov._draw_text_top(pd, 42, 22 + (bh - bth) // 2, badge_txt, f_b, bfg, tracking=2)

    f_r = ov._load_font(config, 17, "extrabold")
    rtw, rth, _ = ov._measure_tracked(pd, role_lbl, f_r, tracking=2)
    ov._draw_text_top(pd, cw - 26 - rtw, 22 + (bh - rth) // 2, role_lbl, f_r, ov._hex_rgba(sq_accent, 245), tracking=2)

    f_nm = ov._fit_font(pd, config, perf.name.upper(), cw - 52, 52, 32, "black")
    _, nh_t = ov._draw_text_top(pd, 26, 76, perf.name.upper(), f_nm, ov._hex_rgba(c.pure_white))
    ty = 76 + nh_t + 16
    th = ch - ty - 22

    if mode == "allrounder":
        gap = 14
        tw_box = (cw - 52 - gap) // 2
        bat_sub = "   •   ".join(
            [*( [f"{perf.bat_fours} × 4s"] if perf.bat_fours is not None else [] ), *( [f"{perf.bat_sixes} × 6s"] if perf.bat_sixes is not None else [] )]
        ) or "BATTING"
        mdn_n = perf.bowl_maidens or 0
        bowl_sub = f"O - M - R - W   •   {mdn_n} MDN" if mdn_n > 0 else "OV  -  M  -  R  -  W"
        sr_lbl = f"SR {perf.strike_rate_str}" if perf.strike_rate_str != "—" else ""
        ec_lbl = f"ECON {perf.economy_str}" if perf.economy_str != "—" else ""
        for idx, (tag, tag_bg, tag_fg, rm, big, sub) in enumerate([
            ("BAT",  c.gold_soft,      c.obsidian_deep, sr_lbl, perf.bat_headline, bat_sub),
            ("BOWL", c.crimson_signal, c.pure_white,    ec_lbl, perf.bowl_omrw_str, bowl_sub),
        ]):
            bx = 26 + idx * (tw_box + gap)
            tile = ov._make_clipped_panel(
                tw_box, th, radius=16, fill_top=ov._hex_rgba("#221B19", 244), fill_bot=ov._hex_rgba("#14100E", 250), outline=ov._hex_rgba(sq_accent if idx == 0 else c.crimson_signal, 185), outline_width=2
            )
            td = ImageDraw.Draw(tile)
            f_tg = ov._load_font(config, 15, "black")
            tgw, tgh, _ = ov._measure_tracked(td, tag, f_tg, tracking=2)
            tgp = ov._make_clipped_panel(tgw + 18, tgh + 8, radius=7, fill_top=ov._hex_rgba(tag_bg, 255))
            tile.alpha_composite(tgp, (16, 12))
            ov._draw_text_top(td, 25, 16, tag, f_tg, ov._hex_rgba(tag_fg), tracking=2)
            if rm:
                f_rm = ov._load_font(config, 15, "extrabold")
                rmw, _, _ = ov._measure_tracked(td, rm, f_rm, tracking=1)
                ov._draw_text_top(td, tw_box - 16 - rmw, 16, rm, f_rm, ov._hex_rgba(sq_accent if idx == 0 else c.warm_white, 230), tracking=1)
            f_big = ov._fit_font(td, config, big, tw_box - 32, 42, 24, "black")
            ov._draw_text_top(td, 16, 48, big, f_big, ov._hex_rgba(c.gold_soft if idx == 0 else c.pure_white))
            f_sb = ov._fit_font(td, config, sub, tw_box - 32, 15, 12, "bold")
            ov._draw_text_top(td, 16, th - 28, sub, f_sb, ov._hex_rgba(c.muted_text, 235))
            panel.alpha_composite(tile, (bx, ty))
    else:
        left_w = 304 if mode == "bowl" else 264
        gap = 12
        right_w = cw - 52 - left_w - gap
        hero_tile = ov._make_clipped_panel(
            left_w, th, radius=16, fill_top=ov._hex_rgba("#241C19", 245), fill_bot=ov._hex_rgba("#14100E", 250), outline=ov._hex_rgba(sq_accent, 210), outline_width=2
        )
        hd = ImageDraw.Draw(hero_tile)
        if mode == "bat":
            h_txt = perf.bat_headline
            f_hb = ov._fit_font(hd, config, h_txt, left_w - 28, 50, 30, "black")
            bw_t, _, _ = ov._measure_tracked(hd, h_txt, f_hb)
            ov._draw_text_top(hd, (left_w - bw_t) // 2, 18, h_txt, f_hb, ov._hex_rgba(c.gold_soft))
            lbl = "RUNS (BALLS)"
            chips = [
                ("FOURS", str(perf.bat_fours if perf.bat_fours is not None else "—")),
                ("SIXES", str(perf.bat_sixes if perf.bat_sixes is not None else "—")),
                ("SR", perf.strike_rate_str),
            ]
        else:
            h_txt = perf.bowl_omrw_str
            f_hb = ov._fit_font(hd, config, h_txt, left_w - 24, 42, 26, "black")
            bw_t, _, _ = ov._measure_tracked(hd, h_txt, f_hb)
            ov._draw_text_top(hd, (left_w - bw_t) // 2, 20, h_txt, f_hb, ov._hex_rgba(c.gold_soft))
            lbl = "OV  -  M  -  R  -  W"
            chips = [
                ("WICKETS", str(perf.bowl_wickets if perf.bowl_wickets is not None else 0)),
                ("MAIDEN", str(perf.bowl_maidens if perf.bowl_maidens is not None else 0)),
                ("ECON", perf.economy_str),
            ]
        f_hl = ov._load_font(config, 15, "extrabold")
        lw_t, _, _ = ov._measure_tracked(hd, lbl, f_hl, tracking=2)
        ov._draw_text_top(hd, (left_w - lw_t) // 2, th - 30, lbl, f_hl, ov._hex_rgba(c.muted_text), tracking=2)
        panel.alpha_composite(hero_tile, (26, ty))

        chip_gap = 10
        chip_w = (right_w - chip_gap * (len(chips) - 1)) // len(chips)
        for ci, (clbl, cval) in enumerate(chips):
            cx_i = 26 + left_w + gap + ci * (chip_w + chip_gap)
            ctile = ov._make_clipped_panel(
                chip_w, th, radius=14, fill_top=ov._hex_rgba("#1E1816", 238), fill_bot=ov._hex_rgba("#120E0D", 245), outline=ov._hex_rgba(sq_accent, 120), outline_width=1
            )
            cd = ImageDraw.Draw(ctile)
            f_cv = ov._fit_font(cd, config, cval, chip_w - 16, 38, 22, "black")
            vw, _, _ = ov._measure_tracked(cd, cval, f_cv)
            ov._draw_text_top(cd, (chip_w - vw) // 2, 22, cval, f_cv, ov._hex_rgba(c.pure_white))
            f_cl = ov._fit_font(cd, config, clbl, chip_w - 12, 14, 11, "extrabold")
            lw2, _, _ = ov._measure_tracked(cd, clbl, f_cl, tracking=1)
            ov._draw_text_top(cd, (chip_w - lw2) // 2, th - 30, clbl, f_cl, ov._hex_rgba(sq_accent, 235), tracking=1)
            panel.alpha_composite(ctile, (cx_i, ty))

    out.alpha_composite(panel, (lx, ly))

    f_ft = ov._load_font(config, 20, "bold")
    ft_txt = f"{config.instagram_handle}  •  {config.website}"
    ftw, _, _ = ov._measure_tracked(draw, ft_txt, f_ft, tracking=1)
    ov._draw_text_top(draw, (w - ftw) // 2, 1436 + dy_shift, ft_txt, f_ft, ov._hex_rgba(c.gold_soft, 235), tracking=1)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    if out_path.suffix.lower() in {".jpg", ".jpeg"}:
        out.convert("RGB").save(out_path, quality=93)
    else:
        out.save(out_path)
    return out_path


def build_recap_scorecard_data(
    mi: MatchInfo,
    config: ClubConfig,
    performers: Sequence[RecapPerformer],
) -> dict[str, Any]:
    from gscc_highlights.hf_cards import outro_card_data

    perf_strs = []
    for p in performers[:4]:
        role_hint = "MVP" if p.is_mvp else ("BOWL" if p.mode == "bowl" else "BAT")
        big_st, sub_st = p.scorecard_stat_pair()
        perf_strs.append({"role": role_hint, "name": p.name, "stat": big_st, "sub": sub_st})
    data = outro_card_data(mi, config, [])
    if perf_strs:
        data["standouts"] = perf_strs
    if performers and not data.get("potm"):
        data["potm"] = {"name": performers[0].name, "prominent": True}
    return data


def render_recap_scorecard_png(
    mi: MatchInfo,
    config: ClubConfig,
    performers: Sequence[RecapPerformer],
    out_path: Path,
) -> Path:
    """Render high-legibility symmetric 540px-centered Recap Scorecard Slide PNG/JPG via Pillow."""
    w = config.width
    c = config.colors
    tname = "" if mi.is_derby else mi.gscc_team
    sq_accent, _ = config.squad_theme(tname)
    data = build_recap_scorecard_data(mi, config, performers)

    canvas = _make_recap_stadium_bg(config, tname, spotlight_y=0.55, watermark_y=640, watermark_alpha=0.06)
    draw = ImageDraw.Draw(canvas)

    # 1) Header centered on 540px at y=224 (bigger 88px crests + 68px headline!)
    club_crest = ov._load_club_logo(config, 88)
    sq_crest = None if mi.is_derby else ov._load_squad_logo(config, mi.gscc_team, 88)
    cy = 224
    if sq_crest is not None:
        gap = 28
        tot_w = club_crest.width + gap + sq_crest.width
        cx = (w - tot_w) // 2
        canvas.alpha_composite(club_crest, (cx, cy + (88 - club_crest.height) // 2))
        div_x = cx + club_crest.width + gap // 2
        draw.line([(div_x, cy + 10), (div_x, cy + 78)], fill=ov._hex_rgba(sq_accent, 220), width=2)
        canvas.alpha_composite(sq_crest, (cx + club_crest.width + gap, cy + (88 - sq_crest.height) // 2))
    else:
        canvas.alpha_composite(club_crest, ((w - club_crest.width) // 2, cy))

    status_txt = data["status"]
    f_pill = ov._load_font(config, 21, "black")
    ptw, pth, _ = ov._measure_tracked(draw, status_txt, f_pill, tracking=2)
    pw, ph = ptw + 52, pth + 20
    if data.get("isLoss"):
        pill = ov._make_clipped_panel(
            pw, ph, radius=ph // 2, fill_top=ov._hex_rgba(c.maroon_hover, 248), fill_bot=ov._hex_rgba(c.maroon_dark, 248), outline=ov._hex_rgba(sq_accent, 235), outline_width=2
        )
        pfg = ov._hex_rgba(c.pure_white)
    else:
        pill = ov._make_clipped_panel(pw, ph, radius=ph // 2, fill_top=ov._hex_rgba(c.gold_soft, 255), fill_bot=ov._hex_rgba(c.gold_accent, 255))
        pfg = ov._hex_rgba(c.obsidian_deep)
    canvas.alpha_composite(pill, ((w - pw) // 2, 326))
    ov._draw_text_top(draw, (w - ptw) // 2, 326 + (ph - pth) // 2, status_txt, f_pill, pfg, tracking=2)

    res_txt = data["headline"]
    f_res = ov._fit_font(draw, config, res_txt, 820, 68, 40, "black")
    rw, rh, _ = ov._measure_tracked(draw, res_txt, f_res)
    ov._draw_text_top(draw, (w - rw) // 2, 382, res_txt, f_res, ov._hex_rgba(c.pure_white))

    cur_y = 382 + rh + 10
    if data.get("context"):
        f_ctx = ov._fit_font(draw, config, data["context"], 820, 25, 18, "bold")
        cw_t, ch_t, _ = ov._measure_tracked(draw, data["context"], f_ctx)
        ov._draw_text_top(draw, (w - cw_t) // 2, cur_y, data["context"], f_ctx, ov._hex_rgba(c.warm_white, 235))
        cur_y += ch_t + 8
    if data.get("meta"):
        f_mt = ov._fit_font(draw, config, data["meta"], 800, 20, 15, "semibold")
        mtw, mth, _ = ov._measure_tracked(draw, data["meta"], f_mt)
        ov._draw_text_top(draw, (w - mtw) // 2, cur_y, data["meta"], f_mt, ov._hex_rgba(c.muted_text))
        cur_y += mth + 20
    else:
        cur_y += 16

    lx, cw = RECAP_CARD_X, RECAP_CARD_W  # 150..930 (780px centered)
    dense_4 = len(data.get("standouts") or []) >= 4
    # 2) Spacious Scoreboard Panel (152px per team row for <=3 standouts, 134px for 4 standouts)
    if data["innings"]:
        row_h = 134 if dense_4 else 152
        sb_h = row_h * len(data["innings"])
        sb = ov._make_clipped_panel(cw, sb_h, radius=24, fill_top=ov._hex_rgba(c.surface_glass, 244), fill_bot=ov._hex_rgba(c.obsidian_deep, 250), outline=ov._hex_rgba(sq_accent, 225), outline_width=2)
        sbd = ImageDraw.Draw(sb)
        for idx, inn in enumerate(data["innings"]):
            ry = idx * row_h
            if idx > 0:
                sbd.line([(26, ry), (cw - 26, ry)], fill=ov._hex_rgba(c.gold_accent, 60), width=1)
            if inn["winner"]:
                sbd.rectangle([0, ry + 16, 9, ry + row_h - 16], fill=ov._hex_rgba(c.gold_soft if inn["gscc"] else c.crimson_signal, 255))
            crest_sz = 72 if dense_4 else 78
            if inn["logo"] and Path(inn["logo"]).exists():
                lg = ov._load_squad_logo(config, inn["team"], crest_sz) or ov._load_club_logo(config, crest_sz)
                sb.alpha_composite(lg, (26, ry + (row_h - lg.height) // 2))
            else:
                ring = Image.new("RGBA", (crest_sz, crest_sz), (0, 0, 0, 0))
                rd = ImageDraw.Draw(ring)
                rd.ellipse([2, 2, crest_sz - 3, crest_sz - 3], fill=ov._hex_rgba("#2A2421", 255), outline=ov._hex_rgba(c.gold_accent, 210), width=3)
                f_rc = ov._load_font(config, 23, "black")
                rcw, rch, _ = ov._measure_tracked(rd, inn["initials"], f_rc)
                ov._draw_text_top(rd, (crest_sz - rcw) // 2, (crest_sz - rch) // 2, inn["initials"], f_rc, ov._hex_rgba(c.warm_white))
                sb.alpha_composite(ring, (26, ry + (row_h - crest_sz) // 2))

            f_scb = ov._load_font(config, 62 if dense_4 else 68, "black")
            w_sc, _, _ = ov._measure_tracked(sbd, inn["score"], f_scb)
            ov._draw_text_top(sbd, cw - 28 - w_sc, ry + (16 if dense_4 else 20), inn["score"], f_scb, ov._hex_rgba(c.gold_soft if inn["gscc"] else c.pure_white))
            f_scs = ov._load_font(config, 20, "bold")
            ws_s, _, _ = ov._measure_tracked(sbd, inn["sub"], f_scs)
            ov._draw_text_top(sbd, cw - 28 - ws_s, ry + (88 if dense_4 else 98), inn["sub"], f_scs, ov._hex_rgba(c.muted_text))

            avail_t = max(180, cw - 28 - max(w_sc, ws_s) - 140)
            f_tm = ov._fit_font(sbd, config, inn["team"], avail_t, 34 if dense_4 else 37, 22, "extrabold")
            ty_nm = ry + ((30 if dense_4 else 36) if inn["winner"] else (48 if dense_4 else 56))
            ov._draw_text_top(sbd, 122, ty_nm, inn["team"], f_tm, ov._hex_rgba(c.gold_soft if inn["gscc"] else c.pure_white))
            if inn["winner"]:
                f_wn = ov._load_font(config, 17, "black")
                ov._draw_text_top(sbd, 122, ry + (76 if dense_4 else 86), "WINNER", f_wn, ov._hex_rgba(sq_accent if inn["gscc"] else c.crimson_signal, 245), tracking=3)

        canvas.alpha_composite(sb, (lx, cur_y))
        cur_y += sb_h + (20 if dense_4 else 24)

    # 3) High-Visibility Standouts Panel (118px per row for <=3 standouts -> HUGE 38px Player Names!)
    if data["standouts"]:
        f_shdr = ov._load_font(config, 20, "black")
        ov._draw_text_top(draw, lx + 4, cur_y, "GSCC STANDOUTS", f_shdr, ov._hex_rgba(c.gold_soft), tracking=4)
        cur_y += 32

        rows = data["standouts"][:4]
        s_row_h = 94 if dense_4 else 118
        st_h = s_row_h * len(rows)
        stp = ov._make_clipped_panel(cw, st_h, radius=24, fill_top=ov._hex_rgba(c.surface_glass, 244), fill_bot=ov._hex_rgba(c.obsidian_deep, 250), outline=ov._hex_rgba(sq_accent, 215), outline_width=2)
        std = ImageDraw.Draw(stp)
        for idx, srow in enumerate(rows):
            ry = idx * s_row_h
            if idx > 0:
                std.line([(24, ry), (cw - 24, ry)], fill=ov._hex_rgba(c.gold_accent, 48), width=1)
            rl = srow["role"]
            bg_c = c.gold_soft if rl in ("MVP", "BAT") else c.crimson_signal
            fg_c = c.obsidian_deep if rl in ("MVP", "BAT") else c.pure_white
            f_tg = ov._load_font(config, 18, "black")
            tp = ov._make_clipped_panel(96, 40, radius=10, fill_top=ov._hex_rgba(bg_c, 255))
            stp.alpha_composite(tp, (24, ry + (s_row_h - 40) // 2))
            tw_r, th_r, _ = ov._measure_tracked(std, rl, f_tg, tracking=2)
            ov._draw_text_top(std, 24 + (96 - tw_r) // 2, ry + (s_row_h - th_r) // 2, rl, f_tg, ov._hex_rgba(fg_c), tracking=2)

            # Right column: Big gold figure on top + crisp sub-detail underneath
            big_s = srow["stat"]
            sub_s = srow.get("sub") or ""
            f_sv = ov._fit_font(std, config, big_s, 290, 31 if dense_4 else 35, 22, "black")
            svw, svh, _ = ov._measure_tracked(std, big_s, f_sv)
            if sub_s:
                f_ssub = ov._fit_font(std, config, sub_s, 290, 17 if dense_4 else 18, 13, "bold")
                ssw, ssh, _ = ov._measure_tracked(std, sub_s, f_ssub)
                tot_rh = svh + 8 + ssh
                ry_top = ry + (s_row_h - tot_rh) // 2
                ov._draw_text_top(std, cw - 26 - svw, ry_top, big_s, f_sv, ov._hex_rgba(c.gold_soft))
                ov._draw_text_top(std, cw - 26 - ssw, ry_top + svh + 8, sub_s, f_ssub, ov._hex_rgba(c.muted_text, 235))
                right_used = max(svw, ssw)
            else:
                ov._draw_text_top(std, cw - 26 - svw, ry + (s_row_h - svh) // 2, big_s, f_sv, ov._hex_rgba(c.gold_soft))
                right_used = svw

            # Player Name: BIG 38px ExtraBold white!
            avail_nm = max(200, cw - 26 - right_used - 160)
            f_sn = ov._fit_font(std, config, srow["name"], avail_nm, 34 if dense_4 else 38, 25, "extrabold")
            _, snh, _ = ov._measure_tracked(std, srow["name"], f_sn)
            ov._draw_text_top(std, 138, ry + (s_row_h - snh) // 2, srow["name"], f_sn, ov._hex_rgba(c.pure_white))

        canvas.alpha_composite(stp, (lx, cur_y))
        cur_y += st_h + (18 if dense_4 else 24)

    # 4) Sponsor / Interim Sponsor-CTA Box
    if config.platinum_sponsor.is_active:
        sp = config.platinum_sponsor
        spp = ov._make_clipped_panel(cw, 92, radius=20, fill_top=ov._hex_rgba("#181C26", 244), fill_bot=ov._hex_rgba("#0E1016", 250), outline=ov._hex_rgba("#E2E8F0", 210), outline_width=2)
        spd = ImageDraw.Draw(spp)
        f_k = ov._load_font(config, 16, "extrabold")
        ov._draw_text_top(spd, 24, 18, "PRESENTED BY PLATINUM PARTNER", f_k, ov._hex_rgba("#E2E8F0"), tracking=2)
        f_n = ov._fit_font(spd, config, sp.name, cw - 48, 25, 17, "black")
        ov._draw_text_top(spd, 24, 46, sp.name, f_n, ov._hex_rgba(c.pure_white))
        canvas.alpha_composite(spp, (lx, cur_y))
        cur_y += 110
    elif config.sponsor_cta.enabled:
        cta = config.sponsor_cta
        spp = ov._make_clipped_panel(cw, 94, radius=20, fill_top=ov._hex_rgba("#1A1412", 244), fill_bot=ov._hex_rgba("#100C0B", 250), outline=ov._hex_rgba(c.gold_bright, 195), outline_width=2)
        spd = ImageDraw.Draw(spp)
        bp = ov._make_clipped_panel(244, 46, radius=12, fill_top=ov._hex_rgba(c.gold_soft, 255), fill_bot=ov._hex_rgba(c.gold_accent, 255))
        spp.alpha_composite(bp, (20, 24))
        f_sb = ov._fit_font(spd, config, cta.badge, 220, 17, 13, "black")
        sbw, sbh, _ = ov._measure_tracked(spd, cta.badge, f_sb, tracking=2)
        ov._draw_text_top(spd, 20 + (244 - sbw) // 2, 24 + (46 - sbh) // 2, cta.badge, f_sb, ov._hex_rgba(c.obsidian_deep), tracking=2)
        f_sh = ov._fit_font(spd, config, cta.headline, cw - 302, 23, 16, "extrabold")
        ov._draw_text_top(spd, 282, 20, cta.headline, f_sh, ov._hex_rgba(c.pure_white))
        if cta.subtext:
            f_ss = ov._fit_font(spd, config, cta.subtext, cw - 302, 17, 13, "bold")
            ov._draw_text_top(spd, 282, 52, cta.subtext, f_ss, ov._hex_rgba(c.gold_soft))
        canvas.alpha_composite(spp, (lx, cur_y))
        cur_y += 112

    foot_y = min(1452, max(1416, cur_y + 12))
    f_ft = ov._load_font(config, 22, "bold")
    ft_txt = f"FOLLOW {config.instagram_handle}  •  {config.website}"
    ftw, _, _ = ov._measure_tracked(draw, ft_txt, f_ft, tracking=1)
    ov._draw_text_top(draw, (w - ftw) // 2, foot_y, ft_txt, f_ft, ov._hex_rgba(c.gold_soft, 240), tracking=1)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    if out_path.suffix.lower() in {".jpg", ".jpeg"}:
        canvas.convert("RGB").save(out_path, quality=93)
    else:
        canvas.save(out_path)
    return out_path


def write_recap_caption(
    mi: MatchInfo,
    performers: Sequence[RecapPerformer],
    config: ClubConfig,
    reel_path: Path,
) -> Path:
    """Write ready-to-post Instagram caption for a No-Video Matchday Recap Reel."""
    from gscc_highlights.captions import _hashtags, _scores_line, _sponsor_line, _title_line

    stand_strs = [f"{p.name} {p.summary_line}" for p in performers]
    lines: list[str] = [_title_line(mi, config, standouts=stand_strs), ""]

    sc = _scores_line(mi)
    if sc:
        lines.append(sc)
    elif mi.innings:
        for inn in mi.innings:
            ov_s = f" ({inn.overs_text})" if inn.overs_text else ""
            sc_s = f"{inn.runs} all out" if inn.wickets >= 10 else f"{inn.runs}/{inn.wickets}"
            lines.append(f"• {inn.batting_team}: {sc_s}{ov_s}")

    if performers:
        mvp = performers[0]
        lines.append(f"🏅 Player of the Match: {mvp.name} — {mvp.summary_line}")
        if len(performers) > 1:
            lines.append("⭐ Top Performers: " + "  •  ".join(f"{p.name} — {p.summary_line}" for p in performers[1:]))

    meta = " • ".join(p for p in (mi.series, mi.date, mi.venue) if p)
    if meta:
        lines.append(f"📅 {meta}")
    if mi.ncca_url:
        lines.append(f"📊 Full NCCA scorecard: {mi.ncca_url}")

    sp_line = _sponsor_line(config)
    if sp_line:
        lines += ["", sp_line]

    lines += [
        "",
        f"Follow {config.instagram_handle} • {config.website}",
        "",
        _hashtags(mi),
    ]
    text = "\n".join(lines).strip() + "\n"

    stem = reel_path.stem[:-5] if reel_path.stem.endswith("_reel") else reel_path.stem
    cap_path = reel_path.with_name(f"{stem}_caption.txt")
    cap_path.parent.mkdir(parents=True, exist_ok=True)
    cap_path.write_text(text, encoding="utf-8")
    return cap_path
