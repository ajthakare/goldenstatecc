"""Tests for No-Video Matchday Recap Reel (`gscc-highlights recap`)."""

from __future__ import annotations

from pathlib import Path

from PIL import Image, ImageDraw

from gscc_highlights.audio import ensure_default_hype_beat
from gscc_highlights.config import load_config
from gscc_highlights.hf_cards import TEMPLATE_DIR
from gscc_highlights.models import BallEvent, InningsSummary, MatchInfo
from gscc_highlights.recap import (
    RECAP_CARD_W,
    RECAP_CARD_X,
    extract_recap_performers_from_ncca,
    parse_innings_spec,
    parse_performer_spec,
    prepare_recap_photo_layer,
    render_recap_player_png,
    render_recap_scorecard_png,
    write_recap_caption,
)
from gscc_highlights.renderer import render_recap_reel
from gscc_highlights.video_io import probe_video


def _make_sample_photo(path: Path, size: tuple[int, int] = (600, 800)) -> Path:
    im = Image.new("RGB", size, (46, 118, 210))
    d = ImageDraw.Draw(im)
    d.rectangle([0, int(size[1] * 0.55), size[0], size[1]], fill=(82, 138, 62))
    d.ellipse([int(size[0] * 0.36), int(size[1] * 0.16), int(size[0] * 0.64), int(size[1] * 0.42)], fill=(140, 29, 24))
    im.save(path, quality=92)
    return path


def test_parse_performer_and_innings_specs(tmp_path: Path):
    cfg = load_config()
    assert cfg.recap_bg_mode == "fullbleed"  # Mode 3 (#1 default)

    ph = _make_sample_photo(tmp_path / "rohit.jpg")
    ar = parse_performer_spec(f"Rohit Verma | 50 (30) 4x4, 3x6 | 4 - 1 - 30 - 4 | {ph} | blur-bg", is_mvp=True)
    assert ar.is_mvp is True
    assert ar.mode == "allrounder"
    assert ar.bat_runs == 50 and ar.bat_balls == 30 and ar.bat_fours == 4 and ar.bat_sixes == 3
    assert ar.strike_rate_str == "166.7"
    assert ar.bowl_overs == "4" and ar.bowl_maidens == 1 and ar.bowl_runs == 30 and ar.bowl_wickets == 4
    assert ar.economy_str == "7.50"
    assert ar.bowl_omrw_str == "4 - 1 - 30 - 4"
    assert ar.photo_path == ph.resolve()
    assert ar.bg_mode == "blur-bg"

    bat = parse_performer_spec("Sharan CK | 77* (47) 8 fours 4 sixes")
    assert bat.mode == "bat"
    assert bat.bat_headline == "77* (47)"
    assert bat.bat_fours == 8 and bat.bat_sixes == 4

    bowl = parse_performer_spec("Vinay Raghavan | 4/37 (3.2 ov, 1m)")
    assert bowl.mode == "bowl"
    assert bowl.bowl_omrw_str == "3.2 - 1 - 37 - 4"

    inn1 = parse_innings_spec("All Stars Lions & Cubs: 145 all out (19.2)", 1, cfg)
    inn2 = parse_innings_spec("GSCC ThunderCats 146/7 (19.0)", 2, cfg)
    assert inn1.runs == 145 and inn1.wickets == 10 and inn1.is_gscc_batting is False
    assert inn2.runs == 146 and inn2.wickets == 7 and inn2.is_gscc_batting is True and inn2.batting_code == "GSTH"


def test_extract_recap_performers_from_ncca_events(tmp_path: Path):
    cfg = load_config()
    mvp_ph = _make_sample_photo(tmp_path / "mvp.jpg")
    p2_ph = _make_sample_photo(tmp_path / "ritesh.jpg")

    mi = MatchInfo(
        slug="alc_vs_gst",
        title="All Stars vs GSCC Tigers",
        gscc_team="GSCC Tigers",
        opponent_team="All Stars",
        result_text="GSCC Tigers won by 3 Wickets",
        player_of_match="Shraddhan Jain",
        innings=[
            InningsSummary(1, "All Stars", "GSCC Tigers", 145, 10, "19.2", "ALC", False, True),
            InningsSummary(2, "GSCC Tigers", "All Stars", 146, 7, "19.0", "GST", True, False),
        ],
    )
    events: list[BallEvent] = []
    # Over 0: Shraddhan bowls a wicket maiden (6 legal balls, 0 runs, 2 wickets)!
    for b in range(1, 7):
        events.append(
            BallEvent(
                sequence_index=b,
                innings_number=1,
                over=0,
                ball=b,
                over_ball=f"0.{b}",
                batting_team="All Stars",
                bowling_team="GSCC Tigers",
                batter="Opp Batter",
                bowler="Shraddhan Jain",
                runs_off_bat=0,
                is_wicket=(b in (2, 5)),
                dismissal_text="b Shraddhan Jain" if b in (2, 5) else "",
            )
        )
    # Innings 2: Ritesh hits 4, 6, 4 (14 off 3 balls, not out)
    for idx, r in enumerate((4, 6, 4), start=1):
        events.append(
            BallEvent(
                sequence_index=10 + idx,
                innings_number=2,
                over=1,
                ball=idx,
                over_ball=f"1.{idx}",
                batting_team="GSCC Tigers",
                bowling_team="All Stars",
                batter="Ritesh Agrawal",
                bowler="Opp Bowler",
                runs_off_bat=r,
                is_four=(r == 4),
                is_six=(r == 6),
            )
        )

    perfs = extract_recap_performers_from_ncca(
        mi,
        events,
        cfg,
        mvp_photo=mvp_ph,
        photo_map={"Ritesh Agrawal": p2_ph},
        max_others=2,
    )
    assert len(perfs) == 2
    assert perfs[0].name == "Shraddhan Jain" and perfs[0].is_mvp is True
    assert perfs[0].bowl_omrw_str == "1 - 1 - 0 - 2"
    assert perfs[0].photo_path == mvp_ph
    assert perfs[1].name == "Ritesh Agrawal"
    assert perfs[1].bat_runs == 14 and perfs[1].bat_balls == 3
    assert perfs[1].bat_fours == 2 and perfs[1].bat_sixes == 1
    assert perfs[1].photo_path == p2_ph


def test_smart_photo_modes_symmetric_540px_templates_and_caption(tmp_path: Path):
    cfg = load_config()
    assert RECAP_CARD_X == 150 and RECAP_CARD_W == 780  # (150 + 930) / 2 == 540px symmetric spine!

    # Verify both HyperFrames recap templates lock to left: 150px; width: 780px
    for tpl_name in ("recap_player.html", "recap_scorecard.html"):
        html = (TEMPLATE_DIR / "templates" / tpl_name).read_text(encoding="utf-8")
        assert "left: 150px" in html and "width: 780px" in html

    mi = MatchInfo(
        slug="bears_recap",
        title="GSCC Bears vs Titans",
        gscc_team="GSCC Bears",
        opponent_team="Titans",
        result_text="Titans won by 12 Runs",
        innings=[
            InningsSummary(1, "Titans", "GSCC Bears", 168, 10, "19.4", "TIT", False, True),
            InningsSummary(2, "GSCC Bears", "Titans", 156, 8, "20.0", "GSBR", True, False),
        ],
    )
    landscape_ph = _make_sample_photo(tmp_path / "wide.jpg", size=(960, 540))
    for mode in ("fullbleed", "blur-bg", "cutout"):
        bg_im, _ = prepare_recap_photo_layer(landscape_ph, mi, cfg, bg_mode=mode, bg_stat="64")
        assert bg_im.size == (1080, 1920)

    # No-photo fallback also produces clean 1080x1920 studio poster
    bg_none, _ = prepare_recap_photo_layer(None, mi, cfg, bg_mode="fullbleed", bg_stat="4/28")
    assert bg_none.size == (1080, 1920)

    p1 = parse_performer_spec(f"Arjun Mehta | 64 (39) 6x4, 3x6 | {landscape_ph}", is_mvp=True)
    p2 = parse_performer_spec("Kiran Rao | 4 - 1 - 28 - 3")
    png1 = render_recap_player_png(mi, cfg, p1, tmp_path / "s1.png", slide_idx=0, total_player_slides=2)
    sc_png = render_recap_scorecard_png(mi, cfg, [p1, p2], tmp_path / "sc.png")
    assert Image.open(png1).size == (1080, 1920)
    assert Image.open(sc_png).size == (1080, 1920)

    cap = write_recap_caption(mi, [p1, p2], cfg, tmp_path / "bears_recap_reel.mp4")
    cap_txt = cap.read_text(encoding="utf-8")
    assert "168 all out (19.4)" in cap_txt
    assert "Arjun Mehta — 64 (39) [6×4, 3×6]" in cap_txt
    assert "Kiran Rao — 4 - 1 - 28 - 3" in cap_txt


def test_render_recap_reel_end_to_end_with_slides(tmp_path: Path):
    cfg = load_config()
    cfg.card_engine = "pillow"  # fast offline smoke check
    cfg.recap_mvp_sec = 2.0
    cfg.recap_performer_sec = 1.8
    cfg.recap_scorecard_sec = 2.2
    ensure_default_hype_beat(cfg)

    ph = _make_sample_photo(tmp_path / "hero.jpg")
    mi = MatchInfo(
        slug="tigers_recap_smoke",
        title="All Stars vs GSCC Tigers",
        gscc_team="GSCC Tigers",
        opponent_team="All Stars",
        result_text="GSCC Tigers won by 3 Wickets",
        innings=[
            InningsSummary(1, "All Stars", "GSCC Tigers", 145, 10, "19.2", "ALC", False, True),
            InningsSummary(2, "GSCC Tigers", "All Stars", 146, 7, "19.0", "GST", True, False),
        ],
    )
    performers = [
        parse_performer_spec(f"Rohit Verma | 50 (30) 4x4, 3x6 | 4-1-30-4 | {ph}", is_mvp=True),
        parse_performer_spec(f"Ritesh Agrawal | 50 (31) 4x4, 3x6 | {ph}"),
        parse_performer_spec("Vinay Raghavan | 4 - 0 - 37 - 4"),
    ]
    out_mp4 = tmp_path / "tigers_recap_reel.mp4"
    mp4, cov, slides = render_recap_reel(
        mi,
        performers,
        tmp_path / "ws_recap",
        cfg,
        output_path=out_mp4,
        bg_mode="fullbleed",
        export_slides=True,
    )
    assert mp4.exists() and cov.exists()
    assert len(slides) == 4 and all(s.exists() for s in slides)
    pr = probe_video(mp4)
    assert (pr.width, pr.height) == (1080, 1920)
    assert 7.2 <= pr.duration_sec <= 8.4
