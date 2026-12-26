# YouTube Research & Video Watcher MCP Playbook

This playbook guides LLM agents connected to the MCP on how to run high-signal YouTube niche research, topic probability scoring, outlier discovery, and deep video teardowns without wasted tool calls.

## 1. Niche Finding & Topic Discovery Workflow
1. **One-Call Deep Niche Scan**: Start with `yt_niche_deep_research(niche)` to get keyword demand/competition, autocomplete long-tails, viewer questions, small-channel breakout rate, Shorts vs. Long-form split, and top outlier videos in one shot.
2. **Spot Consistent Breakout Channels**: Call `yt_consistent_outlier_channels(keyword)` to find channels that *repeatedly* hit 2x+ outliers (not one-hit wonders).
3. **Mine Viewer Demand**: Run `yt_comment_insights` on the top 2–3 outlier videos to extract unanswered viewer **questions** and **content requests**.

## 2. Scoring Video Ideas & Calculating Success Probability
Before recommending a video topic to the user:
1. Call `yt_score_video_idea(topic_or_title, target_channel_subscribers, format)` to compute a data-backed **Success Probability (0–100%)** and **"Why" Breakdown** (demand volume, competition saturation, small-channel breakout rate, VPH momentum, and title-hook strength).
2. Run `yt_seo_audit` on the top 2–3 title candidates to ensure Grade A/B keyword placement and CTR hook triggers.
3. Always present the probability %, confidence level, and specific supporting metrics (median views, competitor sub sizes, VPH) so the user understands *why* an idea is strong or risky.

## 3. Deep Video & Retention Teardown Workflow
1. **Check Cache First**: Call `yt_list_audits` or `yt_watch_video` (cached audits return instantly without re-downloading).
2. **Async Watch**: Call `yt_watch_video(video_url)` -> poll `yt_watch_status(job_id)` -> retrieve `yt_get_watch_audit(video_id)`.
3. **Retention & Monetization**: Call `yt_retention_and_monetization(video_url)` to overlay YouTube's `mostReplayed` retention peaks and SponsorBlock/affiliate segments onto the `facts.md` timeline.
4. **Visual Inspection**: Use the 4×4 contact sheets from `yt_get_watch_audit` for macro pacing, and `yt_get_watch_frames(only_scene_cuts=true)` for frame-by-frame hook inspection.
5. **Blueprint Diffing & Persistence**: Use `yt_compare_watch_audits` across 3+ winning videos to extract exact cuts/min, SFX/min, and WPM targets, then save your synthesis with `yt_save_watch_facts`.

## 4. Competitor & Thumbnail Monitoring
- Add key competitors via `yt_watchlist_manage(action="add", channel_url=...)` and run `yt_watchlist_check` periodically to catch new uploads and VPH spikes.
- Call `yt_channel_thumbnail_grid(channel_url)` to visually inspect a channel's last 16 thumbnails in a single 4×4 grid.
