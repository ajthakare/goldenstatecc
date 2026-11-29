"""Command-line interface for GSCC Cricket Highlights Reel Generator."""

from __future__ import annotations

import argparse
import json
import re
import sys
from dataclasses import asdict
from pathlib import Path

from rich.console import Console
from rich.table import Table

from gscc_highlights.audio import list_music_tracks, prompt_music_choice, resolve_music_path
from gscc_highlights.captions import write_caption
from gscc_highlights.clip_refiner import refine_clips
from gscc_highlights.config import ClubConfig, load_config
from gscc_highlights.filmstrip import generate_all_filmstrips
from gscc_highlights.framing import resolve_framing, set_manual_framing
from gscc_highlights.models import BallEvent, MatchInfo, ProjectManifest, TickerReading
from gscc_highlights.paths import consolidate, guard_output_path, resolve_match_dir, stray_warning
from gscc_highlights.ncca_parser import (
    NCCA_MANUAL_INSTRUCTIONS,
    NccaCloudflareBlockedError,
    NccaFetchError,
    load_ncca_source,
)
from gscc_highlights.preview import generate_preview_sheet
from gscc_highlights.recap import (
    VALID_BG_MODES,
    RecapPerformer,
    extract_recap_performers_from_ncca,
    parse_innings_spec,
    parse_performer_spec,
    write_recap_caption,
)
from gscc_highlights.renderer import render_blitz_reel, render_potm_reel, render_recap_reel, render_reel
from gscc_highlights.selector import (
    effective_max_duration_sec,
    enforce_budget_on_clips,
    extract_highlight_candidates,
)
from gscc_highlights.ticker_locator import TickerBoxes, locate_ticker
from gscc_highlights.ticker_ocr import (
    align_highlights_to_readings,
    build_ticker_only_match_and_balls,
    scan_video_ticker,
)
from gscc_highlights.video_io import fetch_youtube_title, ingest_videos, parse_download_range, probe_video

console = Console()


def _load_cli_config(args: argparse.Namespace) -> ClubConfig:
    if args.config:
        return load_config(args.config)
    if getattr(args, "neutral", False):
        from gscc_highlights.config import find_repo_root

        neutral_yaml = find_repo_root() / "config" / "neutral.yaml"
        if neutral_yaml.exists():
            return load_config(neutral_yaml)
    return load_config(None)


def _slugify(text: str) -> str:
    return re.sub(r"[^a-zA-Z0-9]+", "_", text.lower()).strip("_")[:64] or "gscc_match"


def _cmd_music(args: argparse.Namespace) -> int:
    cfg = _load_cli_config(args)
    tracks = list_music_tracks(cfg)
    console.print(f"[bold yellow]Available music tracks in {cfg.resolve(cfg.music_dir)}:[/bold yellow]")
    for i, t in enumerate(tracks, start=1):
        tag = " [green](default)[/green]" if t.name == cfg.default_music else ""
        console.print(f"  {i}. {t.name}{tag}")
    console.print("  0. none (ground audio only — ideal for Instagram native trending audio)")
    return 0


def _print_clips_table(
    manifest: ProjectManifest,
    max_dur: float,
    intro: float,
    outro: float,
    innings_break: float = 0.0,
) -> None:
    table = Table(title=f"Selected Clips — {manifest.match_info.title}")
    table.add_column("#", justify="right", style="cyan")
    table.add_column("On", justify="center")
    table.add_column("Status")
    table.add_column("Over", justify="right")
    table.add_column("Badge", style="yellow")
    table.add_column("Window (s)", justify="right")
    table.add_column("Dur", justify="right")
    table.add_column("Score / Why")
    table.add_column("Headline")

    enabled_clips = [c for c in manifest.clips if c.enabled]
    enabled_total = sum(c.duration_sec for c in enabled_clips)
    has_break = any(p.innings_number == 1 and n.innings_number == 2 for p, n in zip(enabled_clips, enabled_clips[1:]))
    break_dur = innings_break if has_break else 0.0

    for c in manifest.clips:
        win = f"{c.start_sec:.1f}-{c.end_sec:.1f}" if c.status != "missing_in_video" else "MISSING"
        star = "*" if c.must_keep else ""
        why = c.selection_reason or (c.note[:42] if c.note and not c.enabled else "")
        score_why = f"{c.priority}{star}" + (f" • {why}" if why else "")
        table.add_row(
            str(c.clip_id),
            "YES" if c.enabled else "no",
            f"{c.status} ({c.confidence})",
            c.over_ball,
            c.badge,
            win,
            f"{c.duration_sec:.1f}s",
            score_why,
            c.headline,
        )
    console.print(table)
    est = enabled_total + intro + break_dur + outro
    break_str = f" + break {break_dur:.1f}s" if break_dur > 0 else ""
    inn1 = [c for c in enabled_clips if c.innings_number == 1]
    inn2 = [c for c in enabled_clips if c.innings_number == 2]
    wkts = sum(1 for c in enabled_clips if c.event_type == "wicket")
    cut_cnt = sum(1 for c in manifest.clips if c.status == "cut_for_budget")
    console.print(
        f"[bold]Estimated reel length:[/bold] {est:.1f}s "
        f"(intro {intro:.1f}s + {len(enabled_clips)} clips{break_str} + outro {outro:.1f}s, cap {max_dur:.0f}s)"
    )
    parts = []
    if inn1:
        parts.append(f"Inn 1: {len(inn1)} ({sum(c.duration_sec for c in inn1):.1f}s)")
    if inn2:
        parts.append(f"Inn 2: {len(inn2)} ({sum(c.duration_sec for c in inn2):.1f}s)")
    parts.append(f"Wickets: {wkts}")
    if cut_cnt:
        parts.append(f"Cut for budget: {cut_cnt} (use `tweak --enable <id>` to restore)")
    console.print(f"[dim]Balance: {'  •  '.join(parts)}[/dim]")


def _prompt_ncca_fallback(
    exc: Exception,
    cfg: ClubConfig,
    ncca_url: str | None = None,
) -> tuple[MatchInfo, list[BallEvent]] | None:
    """Interactively ask user for NCCA Excel/HTML (with instructions) or Ticker-Only mode."""
    console.print(f"\n[bold yellow]Could not automatically fetch NCCA ball-by-ball data:[/bold yellow]\n{exc}\n")
    console.print("[bold]How would you like to proceed?[/bold]")
    console.print(
        "  [cyan]1.[/cyan] Provide NCCA Export Excel ([bold].xlsx[/bold]) — recommended\n"
        "     [dim]How: Open the NCCA match link in your browser -> 'Info' tab -> click 'Export Excel'[/dim]"
    )
    console.print(
        "  [cyan]2.[/cyan] Provide saved NCCA Ball-by-Ball HTML ([bold].html[/bold])\n"
        "     [dim]How: Open the NCCA match link in your browser -> 'Ball by Ball' tab -> wait for deliveries -> press Cmd+S (Ctrl+S)[/dim]"
    )
    console.print(
        "  [cyan]3.[/cyan] Run in [bold]Ticker-Only OCR mode[/bold] "
        "[dim](automatic from YouTube video ticker; no NCCA file needed)[/dim]"
    )
    console.print("  [cyan]0.[/cyan] Cancel")

    while True:
        choice = input("\nSelect option [1/2/3/0] (default 3): ").strip() or "3"
        if choice == "0":
            raise SystemExit(2)
        if choice == "3":
            console.print("[cyan]Continuing in 100% automatic Ticker-Only OCR mode...[/cyan]")
            return None
        if choice in {"1", "2"}:
            kind = "Excel (.xlsx)" if choice == "1" else "HTML (.html)"
            raw_path = input(f"Enter path to NCCA {kind} file (or blank to go back): ").strip().strip("'\"")
            if not raw_path:
                continue
            p = Path(raw_path).expanduser().resolve()
            if not p.exists():
                console.print(f"[red]File not found:[/red] {p}")
                continue
            try:
                loaded = (
                    load_ncca_source(cfg, ncca_excel=p)
                    if choice == "1"
                    else load_ncca_source(cfg, ncca_file=p, ncca_url=ncca_url)
                )
            except Exception as load_exc:
                console.print(f"[red]Failed to parse {p.name}:[/red] {load_exc}")
                continue
            if not loaded or not loaded[1]:
                console.print(
                    f"[yellow]No ball-by-ball deliveries were found in {p.name}.[/yellow] "
                    "Make sure the Ball-by-Ball tab finished loading before saving (or try Export Excel)."
                )
                continue
            console.print(f"[green]Loaded {len(loaded[1])} deliveries from {p.name}.[/green]")
            return loaded
        console.print("[yellow]Please enter 1, 2, 3, or 0.[/yellow]")


def _run_prepare(args: argparse.Namespace) -> tuple[Path, ProjectManifest]:
    cfg = _load_cli_config(args)
    youtube_urls: list[str] = list(args.youtube or [])
    local_videos: list[Path] = [Path(p).expanduser().resolve() for p in (args.video or [])]
    if not youtube_urls and not local_videos:
        raise SystemExit("Please pass at least one --youtube URL or --video local MP4 path.")

    # Step 1: Always pick/validate music FIRST!
    if args.music is not None:
        music_choice = args.music
        resolve_music_path(music_choice, cfg)
    elif args.non_interactive or not sys.stdin.isatty():
        music_choice = cfg.default_music
        resolve_music_path(music_choice, cfg)
    else:
        music_choice = prompt_music_choice(cfg)

    console.print(f"[bold gold1]Music selected:[/bold gold1] {music_choice}")

    # Step 2: Load NCCA source if provided (direct HTTP + browser automation; interactive/graceful fallback)
    ncca_loaded = None
    if args.ncca or args.ncca_file or args.ncca_excel or args.ncca_json:
        try:
            ncca_loaded = load_ncca_source(
                cfg,
                ncca_url=args.ncca,
                ncca_file=Path(args.ncca_file) if args.ncca_file else None,
                ncca_excel=Path(args.ncca_excel) if args.ncca_excel else None,
                ncca_json=Path(args.ncca_json) if args.ncca_json else None,
                allow_browser=getattr(args, "browser_ncca", True),
            )
            if ncca_loaded is not None and not ncca_loaded[1]:
                raise NccaFetchError(
                    "NCCA source loaded, but contained 0 ball-by-ball deliveries.\n"
                    f"{NCCA_MANUAL_INSTRUCTIONS}",
                    reason="empty_ball_by_ball",
                )
            if ncca_loaded is not None:
                console.print(
                    f"[green]Loaded NCCA scorecard & ball-by-ball commentary ({len(ncca_loaded[1])} deliveries).[/green]"
                )
        except NccaCloudflareBlockedError as exc:
            ncca_loaded = None
            if not args.non_interactive and sys.stdin.isatty():
                ncca_loaded = _prompt_ncca_fallback(exc, cfg, ncca_url=args.ncca)
            else:
                console.print(f"[bold yellow]Notice:[/bold yellow] {exc}")
                if not args.allow_ticker_fallback:
                    raise SystemExit(2)
                console.print("[cyan]Continuing in 100% automatic Ticker-Only OCR mode...[/cyan]")

    # Determine match directory slug
    if ncca_loaded is not None:
        match_info, balls = ncca_loaded
        title_hint = args.title or match_info.title
        if args.title:
            match_info.title = args.title
        slug = match_info.slug
    else:
        title_hint = args.title or (
            fetch_youtube_title(youtube_urls[0], args.cookies_from_browser)
            if youtube_urls
            else local_videos[0].stem.replace("_", " ")
        )
        slug = _slugify(title_hint)

    match_dir = cfg.workspace_root / slug
    match_dir.mkdir(parents=True, exist_ok=True)

    # Step 3: Download / Probe Videos (supports multi-part streams & partial single-innings ranges)
    dl_range_raw = getattr(args, "download_range", None)
    dl_range = parse_download_range(dl_range_raw) if dl_range_raw else None
    end_time_val = getattr(args, "end_time", None)
    if dl_range is None and end_time_val is not None:
        dl_range = (max(0.0, float(args.start_time or 0.0)), float(end_time_val))

    innings_filter = getattr(args, "innings", None)
    player_filter = getattr(args, "player", None)
    role_filter = getattr(args, "role", "all") or "all"
    stop_after_inn1 = innings_filter == 1
    if not stop_after_inn1 and ncca_loaded is not None:
        pre_mode = args.mode or ("both" if (match_info.is_derby or player_filter) else cfg.default_mode)
        pre_cands = extract_highlight_candidates(
            match_info, balls, cfg, mode=pre_mode, player_filter=player_filter, role_filter=role_filter, innings_filter=innings_filter
        )
        if pre_cands and all(c.ball_event.innings_number == 1 for c in pre_cands):
            stop_after_inn1 = True

    console.print(f"[bold]Ingesting video(s) into {match_dir}...[/bold]")
    video_parts = ingest_videos(
        youtube_urls=youtube_urls,
        local_videos=local_videos,
        workspace_dir=match_dir,
        cookies_from_browser=args.cookies_from_browser,
        explicit_start_offset=args.start_time,
        explicit_end_offset=end_time_val,
        download_range=dl_range,
    )
    for vp in video_parts:
        end_lbl = f" to {vp.end_offset_sec:.0f}s" if vp.end_offset_sec is not None else ""
        trim_lbl = f", source offset +{vp.source_trim_offset_sec:.0f}s" if vp.source_trim_offset_sec > 0 else ""
        console.print(
            f"  Part {vp.index + 1}: {Path(vp.local_path).name} "
            f"({vp.width}x{vp.height}, {vp.duration_sec / 60:.1f} min, scan from {vp.start_offset_sec:.0f}s{end_lbl}{trim_lbl})"
        )

    # Step 4: Locate Ticker & Run Local Zero-Quota OCR Scan (cached in ocr_readings.json!)
    boxes_by_video: dict[int, TickerBoxes] = {}
    all_readings: list[TickerReading] = []
    ocr_cache_file = match_dir / "ocr_readings.json"

    for vp in video_parts:
        console.print(f"[bold]Locating score ticker on Part {vp.index + 1}...[/bold]")
        boxes = locate_ticker(
            Path(vp.local_path),
            start_offset_sec=vp.start_offset_sec,
            manual_box=args.ticker_box,
        )
        boxes_by_video[vp.index] = boxes
        console.print(
            f"  Center scorebox: {boxes.center_box} "
            f"({'auto-detected' if boxes.detected else 'proportional default'})"
        )

    if ocr_cache_file.exists() and not args.rescan_ocr:
        cached = json.loads(ocr_cache_file.read_text(encoding="utf-8"))
        all_readings = [TickerReading(**r) for r in cached]
        console.print(f"[green]Reused {len(all_readings)} cached OCR score states from {ocr_cache_file.name}.[/green]")
    else:
        for vp in video_parts:
            console.print(f"[bold]Scanning score transitions locally via Apple Vision OCR (zero LLM quota)...[/bold]")

            def _prog(ts: float, dur: float, ocrs: int, parsed: int) -> None:
                pct = min(100.0, (ts / max(1.0, dur)) * 100.0)
                console.print(f"    {pct:5.1f}% ({ts / 60:.1f}/{dur / 60:.1f} min) — OCR calls: {ocrs}, parsed: {parsed}")

            rds = scan_video_ticker(
                vp,
                boxes_by_video[vp.index],
                cfg,
                progress_cb=_prog,
                stop_after_innings_1=stop_after_inn1,
            )
            console.print(f"  Captured {len(rds)} unique score states on Part {vp.index + 1}.")
            all_readings.extend(rds)
        ocr_cache_file.write_text(json.dumps([asdict(r) for r in all_readings], indent=2), encoding="utf-8")

    # Step 5: Build or Align Highlights
    if ncca_loaded is None:
        match_info, balls = build_ticker_only_match_and_balls(
            all_readings, video_parts, boxes_by_video, title_hint, cfg, mode=args.mode
        )
        if args.title:
            match_info.title = args.title

    mode = args.mode or ("both" if (match_info.is_derby or player_filter) else cfg.default_mode)
    cap_sec = effective_max_duration_sec(cfg, is_derby=match_info.is_derby, override=args.max_duration)
    candidates = extract_highlight_candidates(
        match_info,
        balls,
        cfg,
        mode=mode,
        player_filter=player_filter,
        role_filter=role_filter,
        innings_filter=innings_filter,
    )

    # Align ALL candidates first (in-memory) so missing/bulk-jump balls never steal budget from real clips!
    clips = align_highlights_to_readings(candidates, all_readings, match_info, cfg)
    kept_pre, trimmed_pre, cut_pre = enforce_budget_on_clips(
        clips,
        cfg,
        max_duration_sec=cap_sec,
        is_derby=match_info.is_derby,
        mutate=True,
    )
    derby_note = " (GSCC derby cap)" if (match_info.is_derby and args.max_duration is None) else ""
    console.print(
        f"[bold]Found {len(candidates)} qualifying highlights ({mode}); "
        f"selected {len(kept_pre)} in-video clips within <= {cap_sec:.0f}s{derby_note}"
        + (f" ({len(cut_pre)} saved as cut_for_budget)" if cut_pre else "")
        + (f" (gently trimmed {len(trimmed_pre)} boundary clips)" if trimmed_pre else "")
        + ".[/bold]"
    )

    console.print("[bold]Refining exact delivery & cheer timing (compensating for live scorer lag)...[/bold]")
    refine_clips([c for c in clips if c.enabled], video_parts, boxes_by_video, cfg)

    # Post-refinement budget check (in case refined clips slightly exceed cap -> gentle trim first!)
    kept_post, trimmed_post, cut_post = enforce_budget_on_clips(
        clips,
        cfg,
        max_duration_sec=cap_sec,
        is_derby=match_info.is_derby,
        mutate=True,
    )
    if trimmed_post:
        console.print(
            f"[cyan]Gently trimmed {len(trimmed_post)} boundary clip(s) post-refinement to stay under {cap_sec:.0f}s.[/cyan]"
        )
    if cut_post:
        console.print(
            f"[yellow]Cut {len(cut_post)} additional clip(s) post-refinement to stay under {cap_sec:.0f}s.[/yellow]"
        )

    manifest = ProjectManifest(
        version=1,
        match_info=match_info,
        video_parts=video_parts,
        music_choice=music_choice,
        mode=mode,
        clips=clips,
    )
    clips_json = match_dir / "clips.json"
    manifest.save(clips_json)

    preview_path = generate_preview_sheet(manifest, match_dir / "preview_sheet.jpg", cfg)
    _print_clips_table(
        manifest,
        cap_sec,
        cfg.intro_sec,
        cfg.outro_sec,
        cfg.innings_break_sec,
    )
    console.print(f"\n[bold green]Saved manifest:[/bold green] {clips_json}")
    console.print(f"[bold green]Saved preview sheet:[/bold green] {preview_path}")
    return match_dir, manifest


def _cmd_prepare(args: argparse.Namespace) -> int:
    _run_prepare(args)
    return 0


def _resolve_match_dir(raw_arg: str, cfg: ClubConfig) -> Path:
    """Resolve a match workspace (canonical utils/social/workspace/<slug> unless an existing explicit path is given)."""
    path, warn = resolve_match_dir(raw_arg, cfg)
    if warn:
        console.print(f"[yellow]{warn}[/yellow]")
    return path


def _guarded_output(raw: str | None, cfg: ClubConfig) -> Path | None:
    """Keep every reel in the single output folder (redirects stray in-repo output paths)."""
    path, warn = guard_output_path(cfg, raw)
    if warn:
        console.print(f"[yellow]{warn}[/yellow]")
    return path


def _cmd_tweak(args: argparse.Namespace) -> int:
    cfg = _load_cli_config(args)
    match_dir = _resolve_match_dir(args.match_dir, cfg)
    clips_json = match_dir / "clips.json"
    manifest = ProjectManifest.load(clips_json)
    clip_map = {c.clip_id: c for c in manifest.clips}
    part_map = {vp.index: vp for vp in manifest.video_parts}

    for item in args.shift or []:
        cid_s, delta_s = item.split("=", 1)
        cid, delta = int(cid_s), float(delta_s)
        c = clip_map[cid]
        vp = part_map.get(c.source_video_index)
        max_t = vp.duration_sec if vp else 1e9
        c.start_sec = round(max(0.0, c.start_sec + delta), 2)
        c.end_sec = round(min(max_t, max(c.start_sec + 1.0, c.end_sec + delta)), 2)
        c.status = "ok"
        c.confidence = "high"

    for item in args.trim or []:
        cid_s, rng = item.split("=", 1)
        st_s, en_s = rng.split(":", 1)
        c = clip_map[int(cid_s)]
        c.start_sec = round(max(0.0, float(st_s)), 2)
        c.end_sec = round(max(c.start_sec + 1.0, float(en_s)), 2)
        c.status = "ok"
        c.confidence = "high"
        c.enabled = True

    for cid in args.drop or []:
        clip_map[int(cid)].enabled = False

    newly_enabled_cut = []
    for cid in args.enable or []:
        c = clip_map[int(cid)]
        was_cut = c.status == "cut_for_budget"
        c.enabled = True
        if c.status in {"bulk_jump", "cut_for_budget"}:
            c.status = "ok"
        if was_cut:
            if c.selection_reason.startswith("Cut:"):
                c.selection_reason = ""
            elif " • Cut:" in c.selection_reason:
                c.selection_reason = c.selection_reason.split(" • Cut:", 1)[0]
            if c.ticker_flip_sec is not None:
                newly_enabled_cut.append(c)

    if newly_enabled_cut:
        existing_parts = [vp for vp in manifest.video_parts if Path(vp.local_path).exists()]
        if existing_parts:
            console.print(f"[cyan]Refining {len(newly_enabled_cut)} restored clip(s)...[/cyan]")
            refine_clips(newly_enabled_cut, existing_parts, {}, cfg)

    for item in args.headline or []:
        cid_s, text = item.split("=", 1)
        clip_map[int(cid_s)].headline = text.strip()

    for item in args.subtext or []:
        cid_s, text = item.split("=", 1)
        clip_map[int(cid_s)].subtext = text.strip()

    for item in args.badge or []:
        cid_s, text = item.split("=", 1)
        clip_map[int(cid_s)].badge = text.strip()

    mi = manifest.match_info
    if args.title is not None:
        mi.title = args.title.strip()
    if args.result is not None:
        mi.result_text = args.result.strip()
    if args.potm is not None:
        mi.player_of_match = args.potm.strip()
    if args.performer:
        mi.top_performers = [p.strip() for p in args.performer if p.strip()]
    if args.series is not None:
        mi.series = args.series.strip()
    if args.date is not None:
        mi.date = args.date.strip()
    if args.venue is not None:
        mi.venue = args.venue.strip()
    if args.youtube_url is not None and manifest.video_parts:
        manifest.video_parts[0].source_url = args.youtube_url.strip()

    if args.music is not None:
        resolve_music_path(args.music, cfg)
        manifest.music_choice = args.music

    manifest.save(clips_json)
    preview_path = generate_preview_sheet(manifest, match_dir / "preview_sheet.jpg", cfg)
    cap_sec = effective_max_duration_sec(cfg, is_derby=manifest.match_info.is_derby)
    _print_clips_table(manifest, cap_sec, cfg.intro_sec, cfg.outro_sec, cfg.innings_break_sec)
    console.print(f"[green]Updated {clips_json} and refreshed {preview_path}[/green]")
    return 0


def _cmd_reselect(args: argparse.Namespace) -> int:
    """Re-run Selection v2 on an existing workspace's clips.json (e.g. for a 90s or 178s cut)."""
    cfg = _load_cli_config(args)
    match_dir = _resolve_match_dir(args.match_dir, cfg)
    clips_json = match_dir / "clips.json"
    manifest = ProjectManifest.load(clips_json)

    prev_cut_ids = {c.clip_id for c in manifest.clips if c.status == "cut_for_budget"}
    cap_sec = effective_max_duration_sec(
        cfg,
        is_derby=manifest.match_info.is_derby,
        override=args.max_duration,
    )
    kept, trimmed, cut = enforce_budget_on_clips(
        manifest.clips,
        cfg,
        max_duration_sec=cap_sec,
        is_derby=manifest.match_info.is_derby,
        include_cut_for_budget=True,
        mutate=True,
    )

    restored = [c for c in kept if c.clip_id in prev_cut_ids and c.ticker_flip_sec is not None]
    if restored:
        existing_parts = [vp for vp in manifest.video_parts if Path(vp.local_path).exists()]
        if existing_parts:
            console.print(f"[cyan]Refining {len(restored)} restored clip(s)...[/cyan]")
            refine_clips(restored, existing_parts, {}, cfg)
            # Re-verify cap after refining restored clips
            kept, trimmed, cut = enforce_budget_on_clips(
                manifest.clips,
                cfg,
                max_duration_sec=cap_sec,
                is_derby=manifest.match_info.is_derby,
                include_cut_for_budget=False,
                mutate=True,
            )

    manifest.save(clips_json)
    preview_path = generate_preview_sheet(manifest, match_dir / "preview_sheet.jpg", cfg)
    _print_clips_table(manifest, cap_sec, cfg.intro_sec, cfg.outro_sec, cfg.innings_break_sec)
    console.print(
        f"[green]Reselected {len(kept)} clips for <= {cap_sec:.0f}s "
        f"(gently trimmed {len(trimmed)}, cut {len(cut)}) -> {clips_json} & {preview_path}[/green]"
    )
    return 0


def _cmd_framing(args: argparse.Namespace) -> int:
    """Show / re-detect / override the per-match video framing (crop window applied to every clip)."""
    from gscc_highlights.video_io import get_ffmpeg_paths

    cfg = _load_cli_config(args)
    match_dir = _resolve_match_dir(args.match_dir, cfg)
    manifest = ProjectManifest.load(match_dir / "clips.json")
    if args.height is not None or args.center is not None:
        fr = set_manual_framing(match_dir, cfg, args.height, args.center)
    else:
        ffmpeg, _ = get_ffmpeg_paths()
        enabled = [c for c in manifest.clips if c.enabled]
        fr = resolve_framing(manifest, enabled, match_dir, cfg, ffmpeg, mode="auto", force=bool(args.reanalyze))
    console.print(
        f"[bold]Framing[/bold] mode={fr.mode} band={fr.video_height}px centre={fr.crop_center_x:.2f} "
        f"visible-width={fr.crop_fraction:.0%}  {fr.note}"
    )
    preview = match_dir / "framing_preview.jpg"
    if preview.exists():
        console.print(f"Preview: {preview}")
    return 0


def _cmd_render(args: argparse.Namespace) -> int:
    cfg = _load_cli_config(args)
    match_dir = _resolve_match_dir(args.match_dir, cfg)
    manifest = ProjectManifest.load(match_dir / "clips.json")

    out_path = _guarded_output(args.output, cfg)
    hq_enabled = getattr(args, "hq", True)
    hq_url = getattr(args, "hq_url", None)
    cookies = getattr(args, "cookies_from_browser", None)
    hq_label = " + 1440p/1080p HQ clip fetch" if hq_enabled else ""
    console.print(f"[bold]Rendering v6 9:16 Instagram Reel (per-clip cache{hq_label})...[/bold]")
    final_mp4 = render_reel(
        manifest=manifest,
        match_dir=match_dir,
        config=cfg,
        output_path=out_path,
        music_override=args.music,
        no_cache=args.no_cache,
        framing_mode=getattr(args, "framing", None),
        hq_clips=hq_enabled,
        hq_url_override=hq_url,
        cookies_from_browser=cookies,
    )
    probed = probe_video(final_mp4)
    size_mb = final_mp4.stat().st_size / (1024 * 1024)
    stem = final_mp4.stem[:-5] if final_mp4.stem.endswith("_reel") else final_mp4.stem
    cover_jpg = final_mp4.with_name(f"{stem}_cover.jpg")
    cover_line = f"\n  Cover JPG:  {cover_jpg}" if cover_jpg.exists() else ""
    cap_sec = effective_max_duration_sec(cfg, is_derby=manifest.match_info.is_derby)
    console.print(
        f"\n[bold green]Reel ready![/bold green] {final_mp4}\n"
        f"  Resolution: {probed.width}x{probed.height} @ {probed.fps:.0f}fps\n"
        f"  Duration:   {probed.duration_sec:.1f}s (<= {cap_sec:.0f}s)\n"
        f"  Size:       {size_mb:.1f} MB{cover_line}"
    )

    caption_path = write_caption(manifest, cfg, final_mp4)
    console.print(f"  Caption:    {caption_path}")

    if getattr(args, "pack", False):
        console.print("\n[bold cyan]Rendering Matchday Pack (30s Explore Blitz + POTM Player Reel)...[/bold cyan]")
        blitz_mp4 = render_blitz_reel(
            manifest,
            match_dir,
            cfg,
            music_override=args.music,
            no_cache=args.no_cache,
            framing_mode=getattr(args, "framing", None),
            hq_clips=hq_enabled,
            hq_url_override=hq_url,
            cookies_from_browser=cookies,
        )
        blitz_cap = write_caption(manifest, cfg, blitz_mp4, prefix_header=f"⚡ Top 5 Moments — {manifest.match_info.title}!")
        b_probe = probe_video(blitz_mp4)
        console.print(f"  [green]Blitz 30s Reel:[/green] {blitz_mp4} ({b_probe.duration_sec:.1f}s) | Caption: {blitz_cap}")

        potm_photo = Path(args.potm_photo) if getattr(args, "potm_photo", None) else None
        potm_mp4, potm_cov, potm_who, potm_sum = render_potm_reel(
            manifest,
            match_dir,
            cfg,
            photo_path=potm_photo,
            player_override=getattr(args, "potm_player", None),
            music_override=args.music,
            no_cache=args.no_cache,
            framing_mode=getattr(args, "framing", None),
            hq_clips=hq_enabled,
            hq_url_override=hq_url,
            cookies_from_browser=cookies,
        )
        potm_cap = write_caption(
            manifest,
            cfg,
            potm_mp4,
            prefix_header=f"🏅 Player of the Match: {potm_who} ({potm_sum}) — {manifest.match_info.title}!",
        )
        p_probe = probe_video(potm_mp4)
        console.print(
            f"  [green]POTM Reel:[/green]      {potm_mp4} ({p_probe.duration_sec:.1f}s)\n"
            f"  [green]POTM Cover:[/green]     {potm_cov}\n"
            f"  [green]POTM Caption:[/green]   {potm_cap}"
        )

    if args.cleanup:
        for vp in manifest.video_parts:
            p = Path(vp.local_path)
            if p.parent == match_dir and p.name.startswith("source_part_"):
                p.unlink(missing_ok=True)
                console.print(f"  Cleaned raw source: {p.name}")
    return 0


def _cmd_caption(args: argparse.Namespace) -> int:
    """(Re)write the Instagram caption + hashtags for a match without re-rendering."""
    cfg = _load_cli_config(args)
    match_dir = _resolve_match_dir(args.match_dir, cfg)
    manifest = ProjectManifest.load(match_dir / "clips.json")
    out = _guarded_output(args.output, cfg) or cfg.output_root / f"{manifest.match_info.slug}_reel.mp4"
    path = write_caption(manifest, cfg, out)
    console.print(path.read_text(encoding="utf-8"))
    console.print(f"[bold green]Saved:[/bold green] {path}")
    return 0


def _cmd_consolidate(args: argparse.Namespace) -> int:
    """Merge stray workspace/ + output/ folders into the single canonical ones (dry-run unless --apply)."""
    cfg = _load_cli_config(args)
    plan, conflicts = consolidate(cfg, apply=bool(args.apply))
    if not plan and not conflicts:
        console.print(f"[green]Nothing to do: only {cfg.workspace_root} and {cfg.output_root} exist.[/green]")
        return 0
    verb = "Moved" if args.apply else "Would move"
    for src, dst in plan:
        console.print(f"  {verb}: {src}  ->  {dst}")
    for c in conflicts:
        console.print(f"  [yellow]Conflict (left in place, canonical copy kept): {c}[/yellow]")
    if not args.apply:
        console.print("\n[bold]Dry-run only.[/bold] Re-run with --apply once no render/prepare is running.")
    return 0


def _cmd_filmstrips(args: argparse.Namespace) -> int:
    cfg = _load_cli_config(args)
    match_dir = _resolve_match_dir(args.match_dir, cfg)
    manifest = ProjectManifest.load(match_dir / "clips.json")
    win_ov: tuple[float, float] | None = None
    if args.window:
        a, b = args.window.split(":", 1)
        win_ov = (float(a), float(b))
    paths = generate_all_filmstrips(
        manifest,
        match_dir,
        clip_ids=args.clip,
        window_override=win_ov,
        num_frames=args.frames,
        zoom_pitch=bool(getattr(args, "zoom_pitch", False)) and not bool(args.full_frame),
    )
    console.print(f"[green]Generated {len(paths)} action filmstrip(s) in {match_dir / 'filmstrips'}[/green]")
    for p in paths:
        console.print(f"  {p}")
    return 0


def _cmd_run(args: argparse.Namespace) -> int:
    match_dir, _ = _run_prepare(args)
    render_ns = argparse.Namespace(
        config=args.config,
        match_dir=str(match_dir),
        music=args.music,
        output=args.output,
        no_cache=False,
        cleanup=args.cleanup,
    )
    return _cmd_render(render_ns)


def _cmd_blitz(args: argparse.Namespace) -> int:
    cfg = _load_cli_config(args)
    match_dir = _resolve_match_dir(args.match_dir, cfg)
    manifest = ProjectManifest.load(match_dir / "clips.json")
    out_path = _guarded_output(args.output, cfg)
    console.print(f"[bold]Rendering Top-{args.top} Explore Blitz Reel (~30s)...[/bold]")
    mp4 = render_blitz_reel(
        manifest,
        match_dir,
        cfg,
        output_path=out_path,
        top_n=args.top,
        music_override=args.music,
        no_cache=args.no_cache,
        hq_clips=getattr(args, "hq", True),
    )
    probed = probe_video(mp4)
    cap_path = write_caption(manifest, cfg, mp4, prefix_header=f"⚡ Top {args.top} Moments — {manifest.match_info.title}!")
    console.print(f"[bold green]Blitz Reel ready![/bold green] {mp4} ({probed.duration_sec:.1f}s)\n  Caption: {cap_path}")
    return 0


def _cmd_potm(args: argparse.Namespace) -> int:
    cfg = _load_cli_config(args)
    match_dir = _resolve_match_dir(args.match_dir, cfg)
    manifest = ProjectManifest.load(match_dir / "clips.json")
    out_path = _guarded_output(args.output, cfg)
    photo_p = Path(args.photo) if args.photo else None
    console.print("[bold]Rendering Player Spotlight Reel + Photo Cover...[/bold]")
    mp4, cov, who, summary = render_potm_reel(
        manifest,
        match_dir,
        cfg,
        photo_path=photo_p,
        player_override=args.player,
        role=getattr(args, "role", "all") or "all",
        max_clips=getattr(args, "max_clips", 8),
        pill_text=getattr(args, "pill", None),
        tighten=not bool(getattr(args, "no_tighten", False)),
        output_path=out_path,
        music_override=args.music,
        no_cache=args.no_cache,
        hq_clips=getattr(args, "hq", True),
    )
    probed = probe_video(mp4)
    role_norm = (getattr(args, "role", "all") or "all").strip().lower()
    if role_norm == "batting":
        cap_hdr = f"🏏 Batting Highlights: {who} ({summary}) — {manifest.match_info.title}!"
    elif role_norm == "bowling":
        cap_hdr = f"🔥 Bowling Highlights: {who} ({summary}) — {manifest.match_info.title}!"
    else:
        cap_hdr = f"🏅 Player of the Match: {who} ({summary}) — {manifest.match_info.title}!"
    cap_path = write_caption(
        manifest,
        cfg,
        mp4,
        prefix_header=cap_hdr,
    )
    console.print(
        f"[bold green]Player Reel ready![/bold green] {mp4} ({probed.duration_sec:.1f}s)\n"
        f"  Player:    {who} ({summary})\n"
        f"  Cover JPG: {cov}\n"
        f"  Caption:   {cap_path}"
    )
    return 0


def _cmd_recap(args: argparse.Namespace) -> int:
    """Render a No-Video Matchday Recap Reel from NCCA scorecard and/or manual performer stats + photos."""
    cfg = _load_cli_config(args)

    # 1) Load base MatchInfo & BallEvents from existing match_dir, NCCA source, or pure manual CLI flags
    mi: MatchInfo | None = None
    events: list[BallEvent] = []

    if args.match_dir:
        m_dir_cand = _resolve_match_dir(args.match_dir, cfg)
        if (m_dir_cand / "clips.json").exists():
            mi = ProjectManifest.load(m_dir_cand / "clips.json").match_info
        if (m_dir_cand / "ncca_match.json").exists() and not any((args.ncca, args.ncca_excel, args.ncca_file, args.ncca_json)):
            mi_j, events = load_ncca_source(
                ncca_url=None, ncca_file=None, ncca_excel=None, ncca_json=str(m_dir_cand / "ncca_match.json"), config=cfg
            )
            if mi is None:
                mi = mi_j

    if any((args.ncca, args.ncca_excel, args.ncca_file, args.ncca_json)):
        mi_src, events = load_ncca_source(
            ncca_url=args.ncca,
            ncca_file=args.ncca_file,
            ncca_excel=args.ncca_excel,
            ncca_json=args.ncca_json,
            config=cfg,
        )
        mi = mi_src

    if mi is None:
        gscc_tm = args.gscc_team or "GSCC"
        opp_tm = args.opponent or "Opponent"
        title_str = args.title or (f"{gscc_tm} vs {opp_tm}" if args.opponent else gscc_tm)
        mi = MatchInfo(
            slug=_slugify(title_str),
            title=title_str,
            gscc_team=gscc_tm,
            opponent_team=args.opponent or "",
            is_derby=bool(args.opponent and cfg.is_gscc_team(gscc_tm) and cfg.is_gscc_team(args.opponent)),
        )

    # Apply explicit metadata overrides
    if args.gscc_team:
        mi.gscc_team = args.gscc_team
    if args.opponent:
        mi.opponent_team = args.opponent
    if args.title:
        mi.title = args.title
        mi.slug = _slugify(args.title)
    elif not mi.slug or mi.slug == "gscc_match":
        mi.slug = _slugify(mi.title or f"{mi.gscc_team}_recap")
    if args.result:
        mi.result_text = args.result
    if args.series:
        mi.series = args.series
    if args.date:
        mi.date = args.date
    if args.venue:
        mi.venue = args.venue
    if args.innings:
        mi.innings = [parse_innings_spec(spec, idx + 1, cfg) for idx, spec in enumerate(args.innings)]

    # 2) Build ordered RecapPerformer list: Slide 1 = MVP, Slide 2..N = Other Top Performers
    photo_map: dict[str, Path] = {}
    for kv in args.performer_photo or []:
        if "=" not in kv:
            raise ValueError(f"--performer-photo '{kv}' must be 'Player Name=/path/to/photo.jpg'")
        k_nm, v_ph = kv.split("=", 1)
        photo_map[k_nm.strip()] = Path(v_ph.strip()).expanduser().resolve()

    mvp_photo_p = Path(args.mvp_photo).expanduser().resolve() if args.mvp_photo else None

    performers: list[RecapPerformer] = []
    if args.mvp or args.performer:
        # Explicit CLI performer specs (can still auto-enrich missing stats from NCCA if available!)
        ncca_pool = (
            extract_recap_performers_from_ncca(mi, events, cfg, photo_map=photo_map, max_others=10)
            if (events or mi.top_performers)
            else []
        )

        def _enrich_from_pool(p: RecapPerformer) -> RecapPerformer:
            pl = p.name.lower()
            match_p = next((np_i for np_i in ncca_pool if np_i.name.lower() == pl or pl in np_i.name.lower() or np_i.name.lower() in pl), None)
            if match_p is not None and not p.has_batting and not p.has_bowling:
                p.bat_runs, p.bat_balls, p.bat_not_out = match_p.bat_runs, match_p.bat_balls, match_p.bat_not_out
                p.bat_fours, p.bat_sixes = match_p.bat_fours, match_p.bat_sixes
                p.bowl_overs, p.bowl_maidens = match_p.bowl_overs, match_p.bowl_maidens
                p.bowl_runs, p.bowl_wickets = match_p.bowl_runs, match_p.bowl_wickets
            if p.photo_path is None:
                for k_nm, ph_p in photo_map.items():
                    if k_nm.lower() in pl or pl in k_nm.lower():
                        p.photo_path = ph_p
                        break
            return p

        if args.mvp:
            mvp_p = _enrich_from_pool(parse_performer_spec(args.mvp, is_mvp=True))
            if mvp_photo_p is not None:
                mvp_p.photo_path = mvp_photo_p
            performers.append(mvp_p)
        elif ncca_pool:
            ncca_pool[0].is_mvp = True
            if mvp_photo_p is not None:
                ncca_pool[0].photo_path = mvp_photo_p
            performers.append(ncca_pool[0])

        for p_spec in args.performer or []:
            op = _enrich_from_pool(parse_performer_spec(p_spec, is_mvp=(len(performers) == 0)))
            performers.append(op)
    else:
        performers = extract_recap_performers_from_ncca(
            mi,
            events,
            cfg,
            mvp_photo=mvp_photo_p,
            photo_map=photo_map,
            max_others=args.max_performers - 1,
        )

    if not performers:
        raise SystemExit("No performers found. Pass --mvp 'Name | 50 (30) 4x4, 3x6 | /path/photo.jpg' or an NCCA scorecard.")

    performers[0].is_mvp = True
    if not mi.player_of_match:
        mi.player_of_match = performers[0].name

    work_dir = _resolve_match_dir(args.match_dir, cfg) if args.match_dir else (cfg.workspace_root / f"{mi.slug}_recap")
    out_path = _guarded_output(args.output, cfg)

    eff_bg = (args.bg_mode or cfg.recap_bg_mode).lower()
    console.print(
        f"[bold]Rendering No-Video Matchday Recap Reel ({len(performers)} performer slide(s) + Scorecard, bg-mode={eff_bg})...[/bold]"
    )
    mp4, cov, slides = render_recap_reel(
        mi,
        performers,
        work_dir,
        cfg,
        output_path=out_path,
        bg_mode=args.bg_mode,
        music_choice=args.music,
        export_slides=True if args.slides else None,
        no_cache=args.no_cache,
    )
    probed = probe_video(mp4)
    cap_path = write_recap_caption(mi, performers, cfg, mp4)
    console.print(
        f"\n[bold green]Matchday Recap Reel ready![/bold green] {mp4}\n"
        f"  Resolution: {probed.width}x{probed.height} @ {probed.fps:.0f}fps\n"
        f"  Duration:   {probed.duration_sec:.1f}s\n"
        f"  MVP:        {performers[0].name} ({performers[0].summary_line})\n"
        f"  Cover JPG:  {cov}\n"
        f"  Caption:    {cap_path}"
    )
    if slides:
        console.print(f"  Slides ({len(slides)}): {', '.join(str(s.name) for s in slides)}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="gscc-highlights",
        description="Local zero-quota-burn Instagram Reels highlights generator for GSCC.",
    )
    p.add_argument("--config", default=None, help="Optional path to custom club.yaml")
    p.add_argument("--neutral", action="store_true", help="Use clean neutral broadcast branding (config/neutral.yaml, no GSCC logos/handles/CTA)")
    sub = p.add_subparsers(dest="command", required=True)

    def _add_ingest_args(sp: argparse.ArgumentParser) -> None:
        sp.add_argument("--youtube", action="append", help="YouTube match URL (repeatable for multi-part streams)")
        sp.add_argument("--video", action="append", help="Local MP4 video path (repeatable for multi-part streams)")
        sp.add_argument("--ncca", default=None, help="NCCA match results URL")
        sp.add_argument("--ncca-file", default=None, help="Browser-saved NCCA Ball-by-Ball HTML file")
        sp.add_argument("--ncca-excel", default=None, help="NCCA Export Excel (.xlsx) scorecard file")
        sp.add_argument("--ncca-json", default=None, help="Structured NCCA/CricHeroes match JSON file")
        sp.add_argument("--mode", choices=["gscc-only", "both"], default=None, help="Highlight scope (default: gscc-only, auto 'both' on GSCC derbies)")
        sp.add_argument("--player", default=None, help="Filter highlights to a single player (e.g. 'Partha Choudhary')")
        sp.add_argument("--role", choices=["all", "batting", "bowling"], default="all", help="Event scope when filtering (default: all)")
        sp.add_argument("--innings", type=int, choices=[1, 2], default=None, help="Limit highlights & OCR scan to a single innings (1 or 2)")
        sp.add_argument("--music", default=None, help="Music track name in assets/music/, custom audio file path, or 'none'")
        sp.add_argument("--start-time", type=float, default=None, help="Override scan start offset in seconds")
        sp.add_argument("--end-time", type=float, default=None, help="Optional end offset in seconds (also trims YouTube download when supported)")
        sp.add_argument(
            "--download-range",
            default=None,
            help="Download only a time slice of the YouTube stream (e.g. '0-95m', '0-5700', '1:25:00-end'); auto-falls back if stream is post-live",
        )
        sp.add_argument("--ticker-box", default=None, help="Manual center scorebox override 'x,y,w,h'")
        sp.add_argument("--max-duration", type=float, default=None, help="Override max reel duration (default 178s; 240s on GSCC derbies)")
        sp.add_argument("--title", default=None, help="Override match title shown on intro/header")
        sp.add_argument("--cookies-from-browser", default=None, help="Browser name for yt-dlp cookies (e.g. chrome, safari)")
        sp.add_argument("--non-interactive", action="store_true", help="Skip interactive music prompt (uses --music or default)")
        sp.add_argument("--rescan-ocr", action="store_true", help="Force re-running OCR scan even if ocr_readings.json exists")
        sp.add_argument(
            "--browser-ncca",
            action=argparse.BooleanOptionalAction,
            default=True,
            help="Automatically launch local Chrome via puppeteer-core when --ncca returns a client-rendered shell (default: true)",
        )
        sp.add_argument(
            "--allow-ticker-fallback",
            action=argparse.BooleanOptionalAction,
            default=True,
            help="Automatically fall back to Ticker-Only OCR mode if NCCA fetch fails in non-interactive mode (default: true)",
        )

    sp_prep = sub.add_parser("prepare", help="Analyze video(s) + NCCA and create clips.json + preview_sheet.jpg")
    _add_ingest_args(sp_prep)
    sp_prep.set_defaults(func=_cmd_prepare)

    sp_tweak = sub.add_parser("tweak", help="Quickly shift, trim, drop clips, or update match scorecard metadata")
    sp_tweak.add_argument("match_dir", help="Path to workspace/<match_slug> directory")
    sp_tweak.add_argument("--shift", action="append", help="Shift clip by seconds: ID=DELTA (e.g. 4=-8)")
    sp_tweak.add_argument("--trim", action="append", help="Set exact clip bounds: ID=START:END")
    sp_tweak.add_argument("--drop", action="append", type=int, help="Disable clip ID")
    sp_tweak.add_argument("--enable", action="append", type=int, help="Enable clip ID")
    sp_tweak.add_argument("--headline", action="append", help="Override headline: ID=New Headline")
    sp_tweak.add_argument("--subtext", action="append", help="Override subtext: ID=New Subtext")
    sp_tweak.add_argument("--badge", action="append", help="Override badge: ID=MAXIMUM 6")
    sp_tweak.add_argument("--title", default=None, help="Override match title on Intro/Top Bar")
    sp_tweak.add_argument("--result", default=None, help="Override match result on Full-Time Scorecard")
    sp_tweak.add_argument("--potm", default=None, help="Override Player of the Match on Full-Time Scorecard")
    sp_tweak.add_argument(
        "--performer",
        action="append",
        help="Set GSCC Standout performer on Outro (repeatable, e.g. 'Sharan C 77 (47)')",
    )
    sp_tweak.add_argument("--series", default=None, help="Override tournament/series label")
    sp_tweak.add_argument("--date", default=None, help="Override match date label")
    sp_tweak.add_argument("--venue", default=None, help="Override venue label")
    sp_tweak.add_argument("--youtube-url", default=None, help="Attach/override source YouTube URL on Part 1 for HQ 1440p/1080p clip fetch")
    sp_tweak.add_argument("--music", default=None, help="Change music choice")
    sp_tweak.set_defaults(func=_cmd_tweak)

    sp_resel = sub.add_parser("reselect", help="Re-run Selection v2 on an existing workspace (e.g. --max-duration 90 or 178)")
    sp_resel.add_argument("match_dir", help="Match slug or path to workspace/<match_slug>")
    sp_resel.add_argument("--max-duration", type=float, default=None, help="Target max duration in seconds (default 178s; 240s on GSCC derbies)")
    sp_resel.set_defaults(func=_cmd_reselect)

    sp_ren = sub.add_parser("render", help="Render 9:16 Instagram Reel MP4 from workspace/<match_slug>/clips.json")
    sp_ren.add_argument("match_dir", help="Path to workspace/<match_slug> directory")
    sp_ren.add_argument("--music", default=None, help="Override music track / custom path / 'none'")
    sp_ren.add_argument("--output", default=None, help="Custom output MP4 path")
    sp_ren.add_argument("--no-cache", action="store_true", help="Re-encode all clips ignoring per-clip cache")
    sp_ren.add_argument(
        "--framing",
        choices=["auto", "full"],
        default=None,
        help="Video framing: 'auto' = detect action position once per match and use a bigger cropped band (default from config), 'full' = whole 16:9 frame",
    )
    sp_ren.add_argument(
        "--hq",
        action=argparse.BooleanOptionalAction,
        default=True,
        help="Automatically fetch selected clips at 1080p/1440p from YouTube when local proxy is 720p (default: true)",
    )
    sp_ren.add_argument("--hq-url", default=None, help="Override YouTube URL for 1080p/1440p HQ clip fetch")
    sp_ren.add_argument("--cookies-from-browser", default=None, help="Browser cookies for HQ YouTube fetch (e.g. chrome, safari)")
    sp_ren.add_argument("--pack", action="store_true", help="Also render the 30s Explore Blitz reel and 25s POTM Player Spotlight reel")
    sp_ren.add_argument("--potm-photo", default=None, help="Player photo path for the POTM HyperFrames hero card & cover when using --pack")
    sp_ren.add_argument("--potm-player", default=None, help="Override player name for the POTM spotlight reel when using --pack")
    sp_ren.add_argument("--cleanup", action="store_true", help="Delete cached source_part_*.mp4 after successful render")
    sp_ren.set_defaults(func=_cmd_render)

    sp_blitz = sub.add_parser("blitz", help="Render a punchy ~30s Top-5 Explore Blitz reel from cached clips.json")
    sp_blitz.add_argument("match_dir", help="Match slug or path to workspace/<match_slug>")
    sp_blitz.add_argument("--top", type=int, default=5, help="Number of top moments to include (default: 5)")
    sp_blitz.add_argument("--music", default=None, help="Override music track / custom path / 'none'")
    sp_blitz.add_argument("--output", default=None, help="Custom output MP4 path")
    sp_blitz.add_argument("--no-cache", action="store_true", help="Ignore cached segments")
    sp_blitz.add_argument("--hq", action=argparse.BooleanOptionalAction, default=True, help="Enable 1080p/1440p HQ clip fetch")
    sp_blitz.set_defaults(func=_cmd_blitz)

    sp_potm = sub.add_parser("potm", help="Render a Player Spotlight / POTM reel + HyperFrames player-photo cover")
    sp_potm.add_argument("match_dir", help="Match slug or path to workspace/<match_slug>")
    sp_potm.add_argument("--photo", default=None, help="Path to player photo (featured on HyperFrames hero card + Cover JPG)")
    sp_potm.add_argument("--player", default=None, help="Override player name (defaults to MatchInfo.player_of_match / top standout)")
    sp_potm.add_argument("--role", choices=["all", "batting", "bowling"], default="all", help="Filter spotlight clips by role (default: all)")
    sp_potm.add_argument("--max-clips", type=int, default=8, help="Max clips in spotlight reel (0 = all matching clips, default: 8)")
    sp_potm.add_argument("--pill", default=None, help="Override intro pill label (e.g. 'BATTING HIGHLIGHTS')")
    sp_potm.add_argument("--no-tighten", action="store_true", help="Keep exact visually-trimmed clip windows without auto-tightening")
    sp_potm.add_argument("--music", default=None, help="Override music track / custom path / 'none'")
    sp_potm.add_argument("--output", default=None, help="Custom output MP4 path")
    sp_potm.add_argument("--no-cache", action="store_true", help="Ignore cached segments")
    sp_potm.add_argument("--hq", action=argparse.BooleanOptionalAction, default=True, help="Enable 1080p/1440p HQ clip fetch")
    sp_potm.set_defaults(func=_cmd_potm)

    sp_recap = sub.add_parser(
        "recap",
        help="Render a No-Video Matchday Recap Reel (MVP + 1 slide per Top Performer + Scorecard) from photos & stats/NCCA",
    )
    sp_recap.add_argument("--match-dir", default=None, help="Optional existing workspace slug/dir to reuse NCCA/match metadata")
    sp_recap.add_argument("--ncca", default=None, help="Optional live NCCA match URL")
    sp_recap.add_argument("--ncca-excel", default=None, help="Optional NCCA Export Excel (.xlsx) scorecard")
    sp_recap.add_argument("--ncca-file", default=None, help="Optional browser-saved NCCA HTML file")
    sp_recap.add_argument("--ncca-json", default=None, help="Optional structured NCCA JSON file")
    sp_recap.add_argument("--gscc-team", default=None, help="GSCC squad name (e.g. 'GSCC Tigers', 'GSCC Bulls', 'GSCC ThunderCats', 'GSCC Bears')")
    sp_recap.add_argument("--opponent", default=None, help="Opponent team name")
    sp_recap.add_argument("--title", default=None, help="Override match title")
    sp_recap.add_argument("--result", default=None, help="Match result (e.g. 'GSCC Tigers won by 3 Wickets')")
    sp_recap.add_argument("--series", default=None, help="Series / division label")
    sp_recap.add_argument("--date", default=None, help="Match date label")
    sp_recap.add_argument("--venue", default=None, help="Match venue label")
    sp_recap.add_argument(
        "--innings",
        action="append",
        default=None,
        help="Repeatable manual innings score (e.g. 'All Stars Lions & Cubs: 145/10 (19.2)')",
    )
    sp_recap.add_argument(
        "--mvp",
        default=None,
        help="Slide 1 MVP spec: 'Name | 50 (30) 4x4, 3x6 | 4-1-30-4 | /path/photo.jpg [| fullbleed|blur-bg|cutout]'",
    )
    sp_recap.add_argument("--mvp-photo", default=None, help="Photo path for Slide 1 MVP (when auto-loading MVP from NCCA)")
    sp_recap.add_argument(
        "--performer",
        action="append",
        default=None,
        help="Repeatable Top Performer slide spec: 'Name | stats | /optional/photo.jpg [| fullbleed|blur-bg|cutout]'",
    )
    sp_recap.add_argument(
        "--performer-photo",
        action="append",
        default=None,
        help="Repeatable 'Player Name=/path/to/photo.jpg' mapping when auto-extracting performers from NCCA",
    )
    sp_recap.add_argument("--max-performers", type=int, default=3, help="Max total performer slides including MVP when auto-extracting (default: 3)")
    sp_recap.add_argument(
        "--bg-mode",
        choices=list(VALID_BG_MODES),
        default=None,
        help="Photo background treatment: 'fullbleed' (#1 default, smart face-aware), 'blur-bg' (#2 DSLR bokeh), or 'cutout' (#3 3D studio)",
    )
    sp_recap.add_argument("--music", default=None, help="Music track name, custom file path, or 'none' (default: default_hype_beat.wav)")
    sp_recap.add_argument("--slides", action="store_true", help="Also export individual swipeable Carousel Slide JPGs alongside the Reel MP4")
    sp_recap.add_argument("--output", default=None, help="Custom output MP4 path")
    sp_recap.add_argument("--no-cache", action="store_true", help="Ignore cached recap segments and re-render fresh")
    sp_recap.set_defaults(func=_cmd_recap)

    sp_run = sub.add_parser("run", help="One-command prepare + render end-to-end")
    _add_ingest_args(sp_run)
    sp_run.add_argument("--output", default=None, help="Custom output MP4 path")
    sp_run.add_argument("--cleanup", action="store_true", help="Delete cached source_part_*.mp4 after render")
    sp_run.set_defaults(func=_cmd_run)

    sp_fs = sub.add_parser("filmstrips", help="Generate 16-frame pitch-focused action filmstrips to pinpoint exact delivery & shot/wicket times")
    sp_fs.add_argument("match_dir", help="Path to workspace/<match_slug> directory")
    sp_fs.add_argument("--clip", action="append", type=int, help="Specific clip ID(s) to generate (default: all)")
    sp_fs.add_argument("--window", default=None, help="Optional tight zoom window START:END in seconds (for 0.5s-1s precision)")
    sp_fs.add_argument("--frames", type=int, default=16, help="Frames per filmstrip (default: 16)")
    sp_fs.add_argument("--full-frame", action="store_true", help="Show full 16:9 frame including bowler edges & ticker (default)")
    sp_fs.add_argument("--zoom-pitch", action="store_true", help="Gently crop sky/ticker band for tighter straight-on cameras")
    sp_fs.set_defaults(func=_cmd_filmstrips)

    sp_fr = sub.add_parser("framing", help="Show, re-detect (--reanalyze) or manually override (--height/--center) the per-match video crop")
    sp_fr.add_argument("match_dir", help="Path to workspace/<match_slug> directory")
    sp_fr.add_argument("--reanalyze", action="store_true", help="Force re-running action-position detection")
    sp_fr.add_argument("--height", type=int, default=None, help="Manual video band height: 608 (full frame), 680, 740 or 800")
    sp_fr.add_argument("--center", type=float, default=None, help="Manual crop centre 0..1 of source width (0.5 = middle)")
    sp_fr.set_defaults(func=_cmd_framing)

    sp_cap = sub.add_parser("caption", help="Write the Instagram caption + hashtags (<slug>_caption.txt) without re-rendering")
    sp_cap.add_argument("match_dir", help="Match slug or path to workspace/<match_slug>")
    sp_cap.add_argument("--output", default=None, help="Reel MP4 path the caption should sit next to (default: output/<slug>_reel.mp4)")
    sp_cap.set_defaults(func=_cmd_caption)

    sp_con = sub.add_parser("consolidate", help="Merge stray workspace/ and output/ folders into utils/social/workspace and utils/social/output (dry-run unless --apply)")
    sp_con.add_argument("--apply", action="store_true", help="Actually move files (default is a dry-run)")
    sp_con.set_defaults(func=_cmd_consolidate)

    sp_mus = sub.add_parser("music", help="List available music tracks in assets/music/")
    sp_mus.set_defaults(func=_cmd_music)

    return p


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.func is not _cmd_consolidate:
        try:
            warning = stray_warning(load_config(args.config))
        except Exception:  # never let a guard break a render
            warning = None
        if warning:
            console.print(f"[bold yellow]{warning}[/bold yellow]")
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
