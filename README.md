# YouTube Research & Video Watcher MCP

A 100% free-tool, zero-API-key, zero-internal-LLM Model Context Protocol (MCP) server for YouTube niche/competitor/SEO research (VidIQ & TubeBuddy parity) and deep async Video Watching.

## Quick Start

1. Install Node & Python dependencies (when online):
   ```bash
   npm install
   pip install -r requirements.txt
   ```
2. Copy `.env.example` to `.env` (optional: add `NGROK_AUTHTOKEN` to expose a public ngrok URL automatically).
3. Start the MCP server:
   ```bash
   npm run mcp
   ```
   - Local Streamable HTTP: `http://127.0.0.1:3456/mcp`
   - Local SSE: `http://127.0.0.1:3456/sse`
   - Health & Tool List: `http://127.0.0.1:3456/health`
   - Public ngrok URL: printed automatically if `NGROK_AUTHTOKEN` is set in `.env`

## MCP Tools (15 Tools)

### VidIQ & TubeBuddy Research Parity
- `yt_parallel_search`: Multi-query parallel YouTube search with dynamic concurrency, deduplication, duration/Shorts filters, and VPH/engagement sorting.
- `yt_keyword_research`: Search volume proxy, competition score, opportunity score (0–100), YouTube autocomplete expansion, viewer questions, and top ranking tags.
- `yt_find_outliers`: Computes channel median baselines in parallel and ranks viral outlier videos (`views / channel_median_views`) + VPH.
- `yt_video_stats`: 88+ field metadata, VPH, engagement rate, view-to-sub ratio, chapters, tags, and subtitle tracks.
- `yt_channel_audit` & `yt_compare_competitors`: Channel performance curves, format mix (Shorts vs Long-form), top/underperforming videos, and side-by-side competitor comparison.
- `yt_seo_audit`: Deterministic 0–100 SEO scorecard (grade A–D) for live videos or draft titles/descriptions/tags.
- `yt_comment_insights`: Anonymized comment mining into Questions, Content Requests, Objections, and Praise.
- `yt_get_transcript`: Timestamped `[HH:MM:SS]` subtitle extraction.
- `yt_get_thumbnails`: Thumbnail download + visual metrics + base64 image for caller LLM inspection.

### Async Video Watcher Pipeline
- `yt_watch_video`: Returns a `job_id` immediately (or returns cached audit from `data/db.json` if already watched).
- `yt_watch_status`: Poll job progress and stage.
- `yt_get_watch_audit`: Returns `facts.md`, optional `audit.json`, and labeled 4x4 **contact sheet images** (with timestamps, frame #, `[CUT]`, and `[SFX]` badges) as native MCP image blocks.
- `yt_list_audits`: List all cached video audits in the JSON database.
- `yt_system_resources`: Inspect live CPU, RAM, and dynamic parallelism limits.
