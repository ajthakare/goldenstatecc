"""Club configuration loader for Golden State Cricket Club."""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml


def find_repo_root(start: Path | None = None) -> Path:
    """Locate the GSCC project root containing config/club.yaml or pyproject.toml."""
    cur = (start or Path.cwd()).resolve()
    for candidate in [cur, *cur.parents]:
        if (candidate / "config" / "club.yaml").exists() or (candidate / "pyproject.toml").exists():
            return candidate
    return Path(__file__).resolve().parents[2]


@dataclass
class ClubColors:
    maroon_primary: str = "#8C1D18"
    maroon_hover: str = "#A82B24"
    maroon_dark: str = "#6E1712"
    crimson_signal: str = "#D92B2B"
    crimson_glow: str = "#9E1B1B"
    gold_accent: str = "#C9A227"
    gold_bright: str = "#D4AF37"
    gold_soft: str = "#E9C86B"
    obsidian: str = "#1A1614"
    obsidian_deep: str = "#0E0C0B"
    surface_dark: str = "#241F1C"
    surface_glass: str = "#161211"
    warm_white: str = "#FAF7F2"
    pure_white: str = "#FFFFFF"
    muted_text: str = "#B8AEA4"


@dataclass
class SponsorEntry:
    name: str = ""
    subtitle: str = ""
    handle: str = ""
    logo_path: str = ""

    @property
    def is_active(self) -> bool:
        return bool(self.name.strip() or self.logo_path.strip())


@dataclass
class SponsorCtaConfig:
    enabled: bool = True
    badge: str = "SPONSORSHIPS OPEN"
    headline: str = "Partner with GSCC in 2027!"
    subtext: str = "Put your brand on 60+ Bay Area Reels • DM @goldenstate_cc"
    caption_line: str = (
        "🤝 Partner with GSCC in 2027! Put your Bay Area brand on 60+ HD match reels "
        "— DM @goldenstate_cc or visit goldenstatecc.org"
    )


@dataclass
class ClubConfig:
    repo_root: Path
    neutral: bool = False
    name: str = "Golden State Cricket Club"
    short_name: str = "GSCC"
    tagline: str = "BAY AREA, CALIFORNIA"
    website: str = "goldenstatecc.org"
    instagram_handle: str = "@goldenstate_cc"
    logo_path: Path = field(default_factory=lambda: Path("assets/logos/gscc_logo.png"))
    squad_logos: dict[str, str] = field(
        default_factory=lambda: {
            "tigers": "assets/logos/gscc_tigers.png",
            "bulls": "assets/logos/gscc_bulls.png",
            "thundercats": "assets/logos/gscc_thundercats.png",
            "bears": "assets/logos/gscc_bears.png",
        }
    )
    squad_themes: dict[str, dict[str, str]] = field(
        default_factory=lambda: {
            "tigers": {"accent": "#F59E0B", "glow": "#7C2D12"},
            "bulls": {"accent": "#EF4444", "glow": "#4C111B"},
            "thundercats": {"accent": "#C084FC", "glow": "#3B1554"},
            "bears": {"accent": "#4ADE80", "glow": "#143824"},
        }
    )
    font_variable_path: Path = field(default_factory=lambda: Path("assets/fonts/Inter-Variable.woff2"))
    font_regular_path: Path = field(default_factory=lambda: Path("assets/fonts/Inter-Regular.ttf"))
    font_bold_path: Path = field(default_factory=lambda: Path("assets/fonts/Inter-Bold.ttf"))
    font_extrabold_path: Path = field(default_factory=lambda: Path("assets/fonts/Inter-ExtraBold.ttf"))
    colors: ClubColors = field(default_factory=ClubColors)
    squad_patterns: list[str] = field(
        default_factory=lambda: [
            "GSCC",
            "Golden State",
            "GSCC Tigers",
            "GSCC Bulls",
            "GSCC ThunderCats",
            "GSCC Bears",
        ]
    )

    # Storage paths (shared under GSCC/utils/social/ by default; gitignored)
    workspace_dir: Path = field(default_factory=lambda: Path("../workspace"))
    output_dir: Path = field(default_factory=lambda: Path("../output"))

    # Selection rules
    default_mode: str = "gscc-only"
    max_duration_sec: float = 178.0
    derby_max_duration_sec: float = 240.0
    target_duration_sec: float = 170.0
    intro_sec: float = 2.4
    innings_break_sec: float = 2.8
    outro_sec: float = 5.5
    card_transition_sec: float = 0.25
    transition_sec: float = 0.0
    clip_durations: dict[str, float] = field(
        default_factory=lambda: {
            "four": 5.0,
            "six": 5.5,
            "wicket": 6.0,
            "fifty": 6.5,
            "hundred": 7.5,
            "winning_shot": 7.0,
        }
    )
    priority_weights: dict[str, int] = field(
        default_factory=lambda: {
            "hundred": 100,
            "winning_shot": 96,
            "fifty": 92,
            "six": 80,
            "wicket": 80,
            "four": 55,
        }
    )
    # Selection v2 fairness, drama & gentle-trim parameters
    min_innings_share: float = 0.30
    min_wicket_share: float = 0.25
    min_wickets_for_floor: int = 4
    first_player_bonus: int = 6
    multi_shot_batter_first_bonus: int = 10
    batter_diminishing_penalties: list[int] = field(default_factory=lambda: [0, 0, 0, -12, -22, -32])
    squeeze_before_drop: bool = True
    squeeze_max_overage_sec: float = 18.0
    min_four_sec: float = 4.2
    min_six_sec: float = 4.8

    # Sync / OCR rules
    coarse_sample_sec: float = 4.0
    pixel_diff_threshold: float = 2.5
    bulk_jump_max_balls: int = 2
    bulk_jump_max_runs: int = 8
    boundary_lookback_min_sec: float = 3.0
    boundary_lookback_max_sec: float = 32.0
    boundary_default_offset_sec: float = 14.0
    wicket_lookback_min_sec: float = 5.0
    wicket_lookback_max_sec: float = 65.0
    wicket_default_offset_sec: float = 30.0
    wicket_preview_offsets_sec: list[int] = field(default_factory=lambda: [-30, -22, -15, -8, -3])

    # Audio rules
    music_dir: Path = field(default_factory=lambda: Path("assets/music"))
    default_music: str = "default_hype_beat.wav"
    ground_gain: float = 1.0
    music_db: float = -11.0
    crossfade_sec: float = 0.18
    target_lufs: float = -14.0
    true_peak_db: float = -1.5
    ground_target_lufs: float = -19.0
    enable_ducking: bool = True
    enable_sfx: bool = True

    # Render / Instagram Safe-Zone rules
    width: int = 1080
    height: int = 1920
    fps: int = 30
    video_y: int = 520
    video_width: int = 1080
    video_height: int = 608
    safe_top_y: int = 220
    safe_bottom_y: int = 1480
    safe_left_x: int = 96
    safe_right_x: int = 910
    # 'auto' = detect action position once per match and use a bigger cropped video band; 'full' = legacy full 16:9
    framing_mode: str = "auto"
    # Intro backdrop: 'blurred' (moody, legacy look) or 'sharp' (crisp action frame)
    intro_backdrop: str = "sharp"
    # Fraction of the source frame height kept (from the top) behind the intro so the baked-in scoreboard is cropped out
    intro_crop_top: float = 0.76
    # Intro / innings break / full-time card engine: 'hyperframes' (animated, auto-falls back) or 'pillow' (static)
    card_engine: str = "hyperframes"
    card_reveal_delay_sec: float = 0.8
    card_slide_sec: float = 0.32
    export_cover_jpg: bool = True
    recap_bg_mode: str = "fullbleed"  # "fullbleed" (#1 default) | "blur-bg" (#2) | "cutout" (#3)
    recap_mvp_sec: float = 5.0
    recap_performer_sec: float = 4.0
    recap_scorecard_sec: float = 5.5
    recap_export_slides: bool = False
    hq_clip_fetch: bool = True
    hq_max_height: int = 1440
    sharpen_amount: float = 0.42
    prefer_videotoolbox: bool = True
    video_bitrate: str = "8M"
    crf: int = 18
    audio_bitrate: str = "192k"
    sponsor_cta: SponsorCtaConfig = field(default_factory=SponsorCtaConfig)
    platinum_sponsor: SponsorEntry = field(default_factory=SponsorEntry)
    gold_sponsors: list[SponsorEntry] = field(default_factory=list)

    def resolve(self, path: Path | str) -> Path:
        p = Path(path)
        return p.resolve() if p.is_absolute() else (self.repo_root / p).resolve()

    def resolve_optional_logo(self, logo_path: str) -> Path | None:
        s = (logo_path or "").strip()
        if not s:
            return None
        p = self.resolve(s)
        return p if p.exists() else None

    @property
    def workspace_root(self) -> Path:
        return self.resolve(self.workspace_dir)

    @property
    def output_root(self) -> Path:
        return self.resolve(self.output_dir)

    def has_club_logo(self) -> bool:
        if self.neutral:
            return False
        s = str(self.logo_path or "").strip()
        if not s or s == ".":
            return False
        p = self.resolve(s)
        return p.is_file()

    def is_gscc_team(self, team_name: str) -> bool:
        if self.neutral or not self.squad_patterns:
            return False
        norm = " ".join((team_name or "").lower().split())
        if not norm:
            return False
        for pat in self.squad_patterns:
            if pat.lower() in norm:
                return True
        # Also match common CricClubs short codes for GSCC squads
        if norm in {"gsb", "gst", "gscc", "gstc", "gsbr"}:
            return True
        return False

    def squad_key(self, team_name: str) -> str | None:
        if self.neutral:
            return None
        norm = " ".join((team_name or "").lower().split())
        if not norm or not self.is_gscc_team(team_name):
            return None
        if "tiger" in norm or norm == "gst":
            return "tigers"
        if "bull" in norm or norm == "gsb":
            return "bulls"
        if "thunder" in norm or "cat" in norm or norm == "gstc":
            return "thundercats"
        if "bear" in norm or norm == "gsbr":
            return "bears"
        return None

    def squad_logo_path(self, team_name: str) -> Path | None:
        """Resolve the specific GSCC squad crest path (Tigers/Bulls/ThunderCats/Bears) if available."""
        key = self.squad_key(team_name)
        if key and key in self.squad_logos:
            candidate = self.resolve(self.squad_logos[key])
            if candidate.exists():
                return candidate
        return None

    def squad_theme(self, team_name: str) -> tuple[str, str]:
        """Return (accent_hex, glow_hex) for a GSCC squad, falling back to club gold/crimson."""
        key = self.squad_key(team_name)
        if key and key in self.squad_themes:
            entry = self.squad_themes[key]
            return (
                str(entry.get("accent") or self.colors.gold_accent),
                str(entry.get("glow") or self.colors.crimson_glow),
            )
        return (self.colors.gold_accent, self.colors.crimson_glow)


def load_config(config_path: Path | str | None = None) -> ClubConfig:
    """Load config/club.yaml into a typed ClubConfig."""
    repo_root = find_repo_root()
    cfg_file = Path(config_path) if config_path else (repo_root / "config" / "club.yaml")
    raw: dict[str, Any] = {}
    if cfg_file.exists():
        raw = yaml.safe_load(cfg_file.read_text(encoding="utf-8")) or {}

    club = raw.get("club", {})
    colors_raw = club.get("colors", {})
    paths = raw.get("paths", {})
    sel = raw.get("selection", {})
    sync = raw.get("sync", {})
    audio = raw.get("audio", {})
    render = raw.get("render", {})
    sponsor_cta_raw = raw.get("sponsor_cta", {}) or {}
    sponsors_raw = raw.get("sponsors", {}) or {}

    colors = ClubColors(**{k: v for k, v in colors_raw.items() if hasattr(ClubColors, k)})
    defaults = ClubConfig(repo_root)

    plat_raw = sponsors_raw.get("platinum") or {}
    platinum = SponsorEntry(
        name=str(plat_raw.get("name", "")),
        subtitle=str(plat_raw.get("subtitle", "Title Partner")),
        handle=str(plat_raw.get("handle", "")),
        logo_path=str(plat_raw.get("logo_path", "")),
    ) if isinstance(plat_raw, dict) else SponsorEntry()

    gold_list: list[SponsorEntry] = []
    for g in (sponsors_raw.get("gold") or []):
        if isinstance(g, dict):
            entry = SponsorEntry(
                name=str(g.get("name", "")),
                subtitle=str(g.get("subtitle", "Official Partner")),
                handle=str(g.get("handle", "")),
                logo_path=str(g.get("logo_path", "")),
            )
            if entry.is_active:
                gold_list.append(entry)

    sponsor_cta = SponsorCtaConfig(
        enabled=bool(sponsor_cta_raw.get("enabled", defaults.sponsor_cta.enabled)),
        badge=str(sponsor_cta_raw.get("badge", defaults.sponsor_cta.badge)),
        headline=str(sponsor_cta_raw.get("headline", defaults.sponsor_cta.headline)),
        subtext=str(sponsor_cta_raw.get("subtext", defaults.sponsor_cta.subtext)),
        caption_line=str(sponsor_cta_raw.get("caption_line", defaults.sponsor_cta.caption_line)),
    )

    squad_themes_merged = {k: dict(v) for k, v in defaults.squad_themes.items()}
    for sk, sv in (club.get("squad_themes") or {}).items():
        if isinstance(sv, dict):
            squad_themes_merged[str(sk).lower()] = {**squad_themes_merged.get(str(sk).lower(), {}), **{str(a): str(b) for a, b in sv.items()}}

    cfg = ClubConfig(
        repo_root=repo_root,
        neutral=bool(club.get("neutral", defaults.neutral)),
        name=club.get("name", defaults.name),
        short_name=club.get("short_name", defaults.short_name),
        tagline=club.get("tagline", defaults.tagline),
        website=club.get("website", defaults.website),
        instagram_handle=club.get("instagram_handle", defaults.instagram_handle),
        logo_path=Path(club.get("logo_path", defaults.logo_path)),
        squad_logos=dict(club.get("squad_logos", defaults.squad_logos)),
        squad_themes=squad_themes_merged,
        font_variable_path=Path(club.get("font_variable_path", defaults.font_variable_path)),
        font_regular_path=Path(club.get("font_regular_path", defaults.font_regular_path)),
        font_bold_path=Path(club.get("font_bold_path", defaults.font_bold_path)),
        font_extrabold_path=Path(club.get("font_extrabold_path", defaults.font_extrabold_path)),
        colors=colors,
        squad_patterns=list(club.get("squad_patterns", defaults.squad_patterns)),
        workspace_dir=Path(paths.get("workspace_dir", defaults.workspace_dir)),
        output_dir=Path(paths.get("output_dir", defaults.output_dir)),
        default_mode=sel.get("default_mode", defaults.default_mode),
        max_duration_sec=float(sel.get("max_duration_sec", defaults.max_duration_sec)),
        derby_max_duration_sec=float(sel.get("derby_max_duration_sec", defaults.derby_max_duration_sec)),
        target_duration_sec=float(sel.get("target_duration_sec", defaults.target_duration_sec)),
        intro_sec=float(sel.get("intro_sec", defaults.intro_sec)),
        innings_break_sec=float(sel.get("innings_break_sec", defaults.innings_break_sec)),
        outro_sec=float(sel.get("outro_sec", defaults.outro_sec)),
        card_transition_sec=float(sel.get("card_transition_sec", defaults.card_transition_sec)),
        transition_sec=float(sel.get("transition_sec", defaults.transition_sec)),
        clip_durations={k: float(v) for k, v in sel.get("clip_durations", {}).items()}
        or defaults.clip_durations,
        priority_weights={k: int(v) for k, v in sel.get("priority_weights", {}).items()}
        or defaults.priority_weights,
        min_innings_share=float(sel.get("min_innings_share", defaults.min_innings_share)),
        min_wicket_share=float(sel.get("min_wicket_share", defaults.min_wicket_share)),
        min_wickets_for_floor=int(sel.get("min_wickets_for_floor", defaults.min_wickets_for_floor)),
        first_player_bonus=int(sel.get("first_player_bonus", defaults.first_player_bonus)),
        multi_shot_batter_first_bonus=int(
            sel.get("multi_shot_batter_first_bonus", defaults.multi_shot_batter_first_bonus)
        ),
        batter_diminishing_penalties=[
            int(x) for x in sel.get("batter_diminishing_penalties", defaults.batter_diminishing_penalties)
        ],
        squeeze_before_drop=bool(sel.get("squeeze_before_drop", defaults.squeeze_before_drop)),
        squeeze_max_overage_sec=float(sel.get("squeeze_max_overage_sec", defaults.squeeze_max_overage_sec)),
        min_four_sec=float(sel.get("min_four_sec", defaults.min_four_sec)),
        min_six_sec=float(sel.get("min_six_sec", defaults.min_six_sec)),
        coarse_sample_sec=float(sync.get("coarse_sample_sec", defaults.coarse_sample_sec)),
        pixel_diff_threshold=float(sync.get("pixel_diff_threshold", defaults.pixel_diff_threshold)),
        bulk_jump_max_balls=int(sync.get("bulk_jump_max_balls", defaults.bulk_jump_max_balls)),
        bulk_jump_max_runs=int(sync.get("bulk_jump_max_runs", defaults.bulk_jump_max_runs)),
        boundary_lookback_min_sec=float(sync.get("boundary_lookback_min_sec", defaults.boundary_lookback_min_sec)),
        boundary_lookback_max_sec=float(sync.get("boundary_lookback_max_sec", defaults.boundary_lookback_max_sec)),
        boundary_default_offset_sec=float(
            sync.get("boundary_default_offset_sec", defaults.boundary_default_offset_sec)
        ),
        wicket_lookback_min_sec=float(sync.get("wicket_lookback_min_sec", defaults.wicket_lookback_min_sec)),
        wicket_lookback_max_sec=float(sync.get("wicket_lookback_max_sec", defaults.wicket_lookback_max_sec)),
        wicket_default_offset_sec=float(sync.get("wicket_default_offset_sec", defaults.wicket_default_offset_sec)),
        wicket_preview_offsets_sec=[
            int(x) for x in sync.get("wicket_preview_offsets_sec", defaults.wicket_preview_offsets_sec)
        ],
        music_dir=Path(audio.get("music_dir", defaults.music_dir)),
        default_music=audio.get("default_music", defaults.default_music),
        ground_gain=float(audio.get("ground_gain", defaults.ground_gain)),
        music_db=float(audio.get("music_db", defaults.music_db)),
        crossfade_sec=float(audio.get("crossfade_sec", defaults.crossfade_sec)),
        target_lufs=float(audio.get("target_lufs", defaults.target_lufs)),
        true_peak_db=float(audio.get("true_peak_db", defaults.true_peak_db)),
        ground_target_lufs=float(audio.get("ground_target_lufs", defaults.ground_target_lufs)),
        enable_ducking=bool(audio.get("enable_ducking", defaults.enable_ducking)),
        enable_sfx=bool(audio.get("enable_sfx", defaults.enable_sfx)),
        width=int(render.get("width", defaults.width)),
        height=int(render.get("height", defaults.height)),
        fps=int(render.get("fps", defaults.fps)),
        video_y=int(render.get("video_y", defaults.video_y)),
        video_width=int(render.get("video_width", defaults.video_width)),
        video_height=int(render.get("video_height", defaults.video_height)),
        safe_top_y=int(render.get("safe_top_y", defaults.safe_top_y)),
        safe_bottom_y=int(render.get("safe_bottom_y", defaults.safe_bottom_y)),
        safe_left_x=int(render.get("safe_left_x", defaults.safe_left_x)),
        safe_right_x=int(render.get("safe_right_x", defaults.safe_right_x)),
        framing_mode=str(render.get("framing_mode", defaults.framing_mode)),
        intro_backdrop=str(render.get("intro_backdrop", defaults.intro_backdrop)),
        intro_crop_top=float(render.get("intro_crop_top", defaults.intro_crop_top)),
        card_engine=str(render.get("card_engine", defaults.card_engine)),
        card_reveal_delay_sec=float(render.get("card_reveal_delay_sec", defaults.card_reveal_delay_sec)),
        card_slide_sec=float(render.get("card_slide_sec", defaults.card_slide_sec)),
        export_cover_jpg=bool(render.get("export_cover_jpg", defaults.export_cover_jpg)),
        recap_bg_mode=str(render.get("recap_bg_mode", defaults.recap_bg_mode)),
        recap_mvp_sec=float(render.get("recap_mvp_sec", defaults.recap_mvp_sec)),
        recap_performer_sec=float(render.get("recap_performer_sec", defaults.recap_performer_sec)),
        recap_scorecard_sec=float(render.get("recap_scorecard_sec", defaults.recap_scorecard_sec)),
        recap_export_slides=bool(render.get("recap_export_slides", defaults.recap_export_slides)),
        hq_clip_fetch=bool(render.get("hq_clip_fetch", defaults.hq_clip_fetch)),
        hq_max_height=int(render.get("hq_max_height", defaults.hq_max_height)),
        sharpen_amount=float(render.get("sharpen_amount", defaults.sharpen_amount)),
        prefer_videotoolbox=bool(render.get("prefer_videotoolbox", defaults.prefer_videotoolbox)),
        video_bitrate=str(render.get("video_bitrate", defaults.video_bitrate)),
        crf=int(render.get("crf", defaults.crf)),
        audio_bitrate=str(render.get("audio_bitrate", defaults.audio_bitrate)),
        sponsor_cta=sponsor_cta,
        platinum_sponsor=platinum,
        gold_sponsors=gold_list,
    )
    return cfg
