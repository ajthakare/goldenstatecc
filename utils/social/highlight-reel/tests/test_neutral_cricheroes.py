"""Tests for CricHeroes ticker OCR, neutral non-GSCC branding, and single-player role filtering."""

from __future__ import annotations

from pathlib import Path

from gscc_highlights import hf_cards
from gscc_highlights.captions import build_caption
from gscc_highlights.config import load_config
from gscc_highlights.models import BallEvent, ClipSpec, InningsSummary, MatchInfo, ProjectManifest, VideoPart
from gscc_highlights.overlays import _gscc_perspective, render_clip_lower_card, render_clip_top_overlay, render_outro_card, render_potm_intro_card, resolve_potm_profile
from gscc_highlights.selector import extract_highlight_candidates
from gscc_highlights.ticker_ocr import parse_center_box_text


def _sample_cricheroes_match() -> tuple[MatchInfo, list[BallEvent]]:
    mi = MatchInfo(
        slug="shaitaan_xi_vs_az_strikers",
        title="Shaitaan XI vs AZ Strikers",
        series="ACC Rangers Cricket League S15",
        date="28 Nov 2026",
        venue="Abhiram Cricket County, Hyderabad",
        result_text="Shaitaan XI won by 29 runs",
        player_of_match="Harsha",
        gscc_team="Shaitaan XI",
        opponent_team="AZ Strikers",
        innings=[
            InningsSummary(1, "Shaitaan XI", "AZ Strikers", 195, 6, "20.0", "SX"),
            InningsSummary(2, "AZ Strikers", "Shaitaan XI", 166, 8, "20.0", "AS"),
        ],
        top_performers=["Partha Choudhary 66 (38)", "Dhanunjai 53 (29)", "Harsha 3/24 (4 ov)"],
    )
    balls = [
        BallEvent(1, 0, 5, 1, "5.1", "Shaitaan XI", "AZ Strikers", "Partha Choudhary", "Gaurav", runs_off_bat=4, total_runs_ball=4, is_four=True, score_runs_after=53, score_wickets_after=1, batter_runs_after=5, batter_balls_after=3),
        BallEvent(1, 1, 6, 3, "6.3", "Shaitaan XI", "AZ Strikers", "Dhanunjai", "Chaitanya", runs_off_bat=4, total_runs_ball=4, is_four=True, score_runs_after=65, score_wickets_after=1, batter_runs_after=45, batter_balls_after=24),
        BallEvent(1, 2, 12, 1, "12.1", "Shaitaan XI", "AZ Strikers", "Partha Choudhary", "Hitesh Kumar", runs_off_bat=6, total_runs_ball=6, is_six=True, score_runs_after=120, score_wickets_after=2, batter_runs_after=29, batter_balls_after=18),
        BallEvent(1, 3, 18, 2, "18.2", "Shaitaan XI", "AZ Strikers", "Partha Choudhary", "Karthik Pm", runs_off_bat=4, total_runs_ball=4, is_four=True, milestone="fifty", score_runs_after=176, score_wickets_after=5, batter_runs_after=53, batter_balls_after=33),
        BallEvent(1, 4, 19, 3, "19.3", "Shaitaan XI", "AZ Strikers", "Partha Choudhary", "Chaitanya", runs_off_bat=0, total_runs_ball=0, is_wicket=True, dismissal_text="Partha Choudhary c Gaurav b Chaitanya 66 (38)", score_runs_after=191, score_wickets_after=6, batter_runs_after=66, batter_balls_after=38),
    ]
    return mi, balls


def test_parse_cricheroes_dash_and_paren_overs():
    rd1 = parse_center_box_text(["65-1/ (6.3)", "SX", "AS", "CRR: 10.00"], 0, 1500.0)
    assert rd1 is not None
    assert rd1.batting_code == "SX"
    assert rd1.runs == 65
    assert rd1.wickets == 1
    assert rd1.overs_str == "6.3"
    assert rd1.legal_balls == 39

    rd2 = parse_center_box_text(["120-2 / (12)", "SX", "AS", "CRR: 10.00"], 0, 2600.0)
    assert rd2 is not None
    assert rd2.runs == 120
    assert rd2.wickets == 2
    assert rd2.legal_balls == 72


def test_player_batting_filter_excludes_dismissal_and_other_batters():
    cfg = load_config(Path(__file__).resolve().parents[1] / "config" / "neutral.yaml")
    mi, balls = _sample_cricheroes_match()
    cands = extract_highlight_candidates(
        mi, balls, cfg, player_filter="Partha Choudhary", role_filter="batting"
    )
    assert [c.ball_event.over_ball for c in cands] == ["5.1", "12.1", "18.2"]
    assert [c.event_type for c in cands] == ["four", "six", "fifty"]


def test_neutral_config_strips_gscc_branding(tmp_path: Path):
    cfg = load_config(Path(__file__).resolve().parents[1] / "config" / "neutral.yaml")
    assert cfg.neutral is True
    assert cfg.has_club_logo() is False
    assert cfg.is_gscc_team("GSCC Tigers") is False
    assert cfg.sponsor_cta.enabled is False

    mi, _ = _sample_cricheroes_match()
    assert _gscc_perspective(mi, cfg) == "other"

    clips = [
        ClipSpec(1, True, "ok", "high", 0, 1200.0, 1180.0, 1185.0, 1190.0, "four", 1, "5.1", "FOUR!", "Partha Choudhary finds the boundary!", "5* (3) off Gaurav", "Shaitaan XI 53/1 (5.1 ov)", 55, player_key="partha choudhary"),
        ClipSpec(2, True, "ok", "high", 0, 2400.0, 2380.0, 2385.0, 2390.5, "six", 1, "12.1", "MAXIMUM 6", "Partha Choudhary launches it for 6!", "29* (18) off Hitesh Kumar", "Shaitaan XI 120/2 (12.1 ov)", 80, player_key="partha choudhary"),
    ]
    who, matched, stat_cols, summary = resolve_potm_profile(
        mi, clips, cfg, player_override="Partha Choudhary", role="batting"
    )
    assert who == "Partha Choudhary"
    assert len(matched) == 2
    assert len(stat_cols) == 2
    assert stat_cols[1]["label"] == "STRIKE RATE"

    manifest = ProjectManifest(
        version=1,
        match_info=mi,
        video_parts=[VideoPart(0, str(tmp_path / "src.mp4"), source_url="https://youtu.be/vc50laQteis")],
        music_choice="none",
        mode="both",
        clips=clips,
    )
    cap = build_caption(manifest, cfg, prefix_header=f"🏏 Batting Highlights: {who} ({summary})")
    assert "GSCC" not in cap
    assert "@goldenstate_cc" not in cap
    assert "goldenstatecc.org" not in cap
    assert "#CricketHighlights" in cap

    outro_data = hf_cards.outro_card_data(mi, cfg, clips)
    assert outro_data["crests"] == []
    assert outro_data["standoutsHeading"] == "MATCH STANDOUTS"
    assert outro_data["isLoss"] is False
    assert outro_data["handle"] == ""

    potm_data = hf_cards.potm_card_data(
        mi, cfg, player_name=who, stat_cols=stat_cols, pill_text="BATTING HIGHLIGHTS"
    )
    assert potm_data["crests"] == []
    assert potm_data["fallbackCrest"] is None
    assert potm_data["pill"] == "BATTING HIGHLIGHTS"

    # Smoke-test Pillow renderers in neutral mode
    assert render_clip_top_overlay(mi, clips[0], cfg, tmp_path / "top.png").exists()
    assert render_clip_lower_card(mi, clips[0], cfg, tmp_path / "low.png").exists()
    assert render_potm_intro_card(mi, cfg, tmp_path / "potm.png", player_name=who, stat_cols=stat_cols, pill_text="BATTING HIGHLIGHTS").exists()
    assert render_outro_card(mi, cfg, tmp_path / "outro.png", clips=clips).exists()


def test_parse_download_range_and_innings_filter():
    from gscc_highlights.video_io import parse_download_range, parse_time_spec

    assert parse_time_spec("95m") == 5700.0
    assert parse_time_spec("1h35m") == 5700.0
    assert parse_time_spec("1:35:00") == 5700.0
    assert parse_download_range("0-95m") == (0.0, 5700.0)
    assert parse_download_range("5400-end") == (5400.0, None)
    assert parse_download_range("1:25:00-3:10:00") == (5100.0, 11400.0)

    cfg = load_config(Path(__file__).resolve().parents[1] / "config" / "neutral.yaml")
    mi, balls = _sample_cricheroes_match()
    balls.append(
        BallEvent(2, 5, 2, 1, "2.1", "AZ Strikers", "Shaitaan XI", "Karthik Pm", "Harsha", runs_off_bat=6, total_runs_ball=6, is_six=True, score_runs_after=22, score_wickets_after=0, batter_runs_after=12, batter_balls_after=8)
    )
    inn1 = extract_highlight_candidates(mi, balls, cfg, mode="both", innings_filter=1)
    inn2 = extract_highlight_candidates(mi, balls, cfg, mode="both", innings_filter=2)
    assert all(c.ball_event.innings_number == 1 for c in inn1)
    assert [c.ball_event.over_ball for c in inn2] == ["2.1"]

