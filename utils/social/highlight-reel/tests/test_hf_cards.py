"""HyperFrames card data builders (pure Python, no Node/Chrome needed) + caption link."""

from __future__ import annotations

from gscc_highlights.captions import build_caption
from gscc_highlights.config import SponsorEntry, load_config
from gscc_highlights.hf_cards import (
    break_card_data,
    intro_card_data,
    outro_card_data,
    potm_card_data,
    template_fingerprint,
)
from gscc_highlights.models import ClipSpec, InningsSummary, MatchInfo, ProjectManifest, VideoPart
from gscc_highlights.overlays import resolve_potm_profile


def _info() -> MatchInfo:
    return MatchInfo(
        slug="falcons_bears",
        title="California Falcons vs GSCC Bears",
        series="NCCA Winter T20 26-27",
        date="Nov 14, 2026",
        result_text="GSCC Bears won by 8 wickets",
        player_of_match="Sharan C",
        gscc_team="GSCC Bears",
        opponent_team="California Falcons",
        innings=[
            InningsSummary(1, "California Falcons", "GSCC Bears", 159, 9, "20"),
            InningsSummary(2, "GSCC Bears", "California Falcons", 165, 2, "12.1", is_gscc_batting=True),
        ],
        top_performers=["Sharan C 64* (25)", "Abhimanyu K 52 (22)", "Harsh P 3/22 (4 ov)"],
    )


def test_intro_data_has_hook_and_hides_generic_series():
    cfg = load_config()
    d = intro_card_data(_info(), cfg)
    assert d["teamA"] == "CALIFORNIA FALCONS" and d["teamB"] == "GSCC BEARS"
    assert d["hook"] == "WON BY 8 WICKETS"
    assert len(d["crests"]) == 2
    info = _info()
    info.series = "NCCA"
    assert "NCCA" not in intro_card_data(info, cfg)["meta"]


def test_break_data_chase_maths_and_opponent_monogram():
    cfg = load_config()
    d = break_card_data(_info(), cfg, None)
    assert d["score"] == "159/9"
    assert d["target"].endswith("160")
    assert "RRR 8.00" in d["chase"]
    assert d["crest"] is None and d["monogram"] == "CF"  # opponent never gets the GSCC crest


def test_outro_data_outcome_first_with_context_and_standouts():
    cfg = load_config()
    d = outro_card_data(_info(), cfg, None)
    assert d["headline"] == "WON BY 8 WICKETS"
    assert "47 balls to spare" in d["context"]
    assert d["status"] == "FULL TIME"
    assert [i["winner"] for i in d["innings"]] == [False, True]
    assert d["standouts"][0]["role"] == "BAT" and d["standouts"][2]["role"] == "BOWL"
    assert d["potm"]["prominent"] is True


def test_template_fingerprint_is_stable():
    assert template_fingerprint() == template_fingerprint()


def test_outro_template_positions_footer_dynamically_below_stack():
    from gscc_highlights.hf_cards import TEMPLATE_DIR

    html = (TEMPLATE_DIR / "templates" / "outro.html").read_text(encoding="utf-8")
    assert "stack.offsetTop + stack.offsetHeight" in html
    assert "#foot { top: 1400px;" not in html


def test_caption_has_full_match_link_and_no_moments_line():
    cfg = load_config()
    vp = VideoPart(index=0, local_path="/tmp/x.mp4", source_url="https://youtu.be/abc123?t=900")
    manifest = ProjectManifest(version=1, match_info=_info(), video_parts=[vp], music_choice="none", mode="gscc-only", clips=[])
    text = build_caption(manifest, cfg)
    assert "▶️ Full match: https://youtu.be/abc123" in text and "t=900" not in text
    assert "In this reel" not in text
    assert text.startswith("🏆 GSCC Bears beat California Falcons by 8 wickets!")


def test_all_out_score_and_batting_code_monogram_on_break_and_outro():
    cfg = load_config()
    info = MatchInfo(
        slug="all_stars_tigers",
        title="All Stars Lions & Cubs vs GSCC Tigers",
        series="2026 Winter T20 WB-D2",
        date="Nov 15, 2026",
        result_text="GSCC Tigers won by 3 Wickets",
        player_of_match="Shraddhan Jain",
        gscc_team="GSCC Tigers",
        opponent_team="All Stars Lions & Cubs",
        innings=[
            InningsSummary(1, "All Stars Lions & Cubs", "GSCC Tigers", 145, 10, "19.2", batting_code="ALC", is_gscc_bowling=True),
            InningsSummary(2, "GSCC Tigers", "All Stars Lions & Cubs", 146, 7, "19", batting_code="GST", is_gscc_batting=True),
        ],
    )
    br = break_card_data(info, cfg, None)
    assert br["monogram"] == "ALC"
    assert br["score"] == "145"
    assert "ALL OUT" in br["meta"]

    ou = outro_card_data(info, cfg, None)
    assert ou["innings"][0]["initials"] == "ALC"
    assert ou["innings"][0]["score"] == "145"
    assert "ALL OUT" in ou["innings"][0]["sub"]
    assert ou["innings"][1]["score"] == "146/7"


def test_v6_templates_use_96px_fullscreen_safe_inset_and_540px_top_center():
    from gscc_highlights.hf_cards import TEMPLATE_DIR

    br_html = (TEMPLATE_DIR / "templates" / "break.html").read_text(encoding="utf-8")
    ou_html = (TEMPLATE_DIR / "templates" / "outro.html").read_text(encoding="utf-8")
    in_html = (TEMPLATE_DIR / "templates" / "intro.html").read_text(encoding="utf-8")
    pm_html = (TEMPLATE_DIR / "templates" / "potm.html").read_text(encoding="utf-8")

    # Upper hero zones (y < 960) span left=96px, width=888px -> dead-centered on 540px & safe on 19.5:9 full-screen phones
    assert "left: 96px;" in in_html and "width: 888px;" in in_html
    assert "left: 96px;" in br_html and "width: 888px;" in br_html and "width: 812px;" in br_html
    assert "left: 96px;" in ou_html and "width: 888px;" in ou_html and "width: 812px;" in ou_html
    assert "left: 96px;" in pm_html and "width: 888px;" in pm_html
    assert "fit(nm," in ou_html
    assert "fitTeamLine" in in_html


def test_squad_subbrand_themes_and_pride_in_defeat_loss_framing():
    cfg = load_config()
    assert cfg.squad_theme("GSCC Tigers")[0].upper() == "#F59E0B"
    assert cfg.squad_theme("GSCC Bulls")[0].upper() == "#EF4444"
    assert cfg.squad_theme("GSCC ThunderCats")[0].upper() == "#C084FC"
    assert cfg.squad_theme("GSCC Bears")[0].upper() == "#4ADE80"

    loss_info = _info()
    loss_info.result_text = "California Falcons won by 7 wickets"
    loss_info.innings[0] = InningsSummary(1, "GSCC Bears", "California Falcons", 158, 10, "19.4", is_gscc_batting=True)
    loss_info.innings[1] = InningsSummary(2, "California Falcons", "GSCC Bears", 159, 3, "18.2")

    ou = outro_card_data(loss_info, cfg, None)
    assert ou["isLoss"] is True
    assert ou["status"] == "FULL TIME  •  TOUGH FIGHT"
    assert ou["headline"] == "SHARAN C 64* LEADS THE FIGHT"
    assert ou["context"] == "California Falcons won by 7 wickets"
    assert ou["colors"]["squad_accent"].upper() == "#4ADE80"
    assert ou["watermark"] is not None
    assert ou["sponsorCta"]["enabled"] is True

    in_d = intro_card_data(loss_info, cfg, None)
    assert "LOST BY" not in in_d["hook"]
    assert "SHARAN C" in in_d["hook"]

    manifest = ProjectManifest(version=1, match_info=loss_info, video_parts=[], music_choice="none", mode="gscc-only", clips=[])
    cap = build_caption(manifest, cfg)
    assert "158 all out (19.4)" in cap and "158/10" not in cap
    assert "Tough fight from GSCC Bears (Sharan C 64* (25))" in cap
    assert "Partner with GSCC" in cap


def test_sponsor_slots_override_interim_cta_across_cards_and_caption():
    cfg = load_config()
    cfg.platinum_sponsor = SponsorEntry(
        name="Dimple Sheth",
        subtitle="Bay Area Real Estate",
        handle="@dimplesheth",
        logo_path="assets/logos/gscc_logo.png",
    )
    info = _info()
    in_d = intro_card_data(info, cfg)
    br_d = break_card_data(info, cfg, None)
    ou_d = outro_card_data(info, cfg, None)
    assert in_d["platinum"]["name"] == "Dimple Sheth" and in_d["platinum"]["logo"] is not None
    assert br_d["platinum"]["name"] == "Dimple Sheth"
    assert ou_d["platinum"]["name"] == "Dimple Sheth"

    manifest = ProjectManifest(version=1, match_info=info, video_parts=[], music_choice="none", mode="gscc-only", clips=[])
    cap = build_caption(manifest, cfg)
    assert "🤝 Presented by Dimple Sheth (@dimplesheth)" in cap
    assert "Partner with GSCC in 2027!" not in cap


def test_potm_profile_resolver_and_card_data_with_photo(tmp_path):
    from PIL import Image

    cfg = load_config()
    photo = tmp_path / "shraddhan.jpg"
    Image.new("RGB", (400, 500), (120, 40, 30)).save(photo)

    info = MatchInfo(
        slug="tigers_win",
        title="All Stars vs GSCC Tigers",
        series="2026 Winter T20 WB-D2",
        result_text="GSCC Tigers won by 3 Wickets",
        player_of_match="Shraddhan Jain",
        gscc_team="GSCC Tigers",
        opponent_team="All Stars",
        top_performers=["Shraddhan Jain 4/13 (4 ov)", "Ritesh Agrawal 50 (31)"],
    )
    clips = [
        ClipSpec(1, True, "ok", "high", 0, 10.0, 5.0, 2.0, 7.0, "wicket", 1, "8.5", "WICKET!", "Shraddhan J strikes!", "Ramesh B c Rahul R b Shraddhan J 76 (35)", "All Stars 96/2", 85),
        ClipSpec(2, True, "ok", "high", 0, 20.0, 15.0, 12.0, 17.0, "wicket", 1, "10.2", "BOWLED!", "Shraddhan Jain cleans up Naksh!", "Naksh P b Shraddhan Jain 8 (5)", "All Stars 104/4", 88),
        # Boundary by teammate off opponent bowler named Shraddhan? Ensure opponent bowler isn't matched on batting clip:
        ClipSpec(3, True, "ok", "high", 0, 30.0, 25.0, 22.0, 27.0, "six", 2, "11.5", "BACK-TO-BACK 6!", "Ritesh Agrawal launches it for 6!", "40* (21) off Shraddhan Other", "GSCC Tigers 109/5", 86),
    ]
    who, matched, stats, summary = resolve_potm_profile(info, clips, cfg)
    assert who == "Shraddhan Jain"
    assert [c.clip_id for c in matched] == [1, 2]
    assert stats[0]["big"] == "4/13"
    assert "4/13" in summary

    pdata = potm_card_data(info, cfg, player_name=who, stat_cols=stats, photo_path=photo, kicker="2 HIGHLIGHTS UP NEXT")
    assert pdata["photo"] == photo
    assert pdata["playerName"] == "Shraddhan Jain"
