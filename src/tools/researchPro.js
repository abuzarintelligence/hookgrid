import fs from 'fs';
import { store } from '../db/jsonStore.js';
import { parallelMap } from '../utils/resources.js';
import { extractVideoId, normalizeVideoUrl, runYtDlp, computeVideoMetrics } from '../utils/ytdlp.js';
import { keywordResearch, parallelSearch, findOutliers, seoAudit } from './youtubeResearch.js';

function fmtTs(sec) {
  const s = Math.max(0, Number(sec || 0));
  const m = Math.floor(s / 60);
  const rem = (s % 60).toFixed(1).padStart(4, '0');
  return `${String(m).padStart(2, '0')}:${rem}`;
}

/**
 * Idea Success Probability & "Why" Scorer for LLMs.
 * Evaluates a proposed topic/title against real market signals so the caller LLM
 * can justify every idea with a probability % and concrete reasons.
 */
export async function scoreVideoIdea({
  topic_or_title,
  target_channel_subscribers = 10000,
  format = 'long_form',
  seed_videos = null,
}) {
  let videos = [];
  let kwData = null;

  if (Array.isArray(seed_videos) && seed_videos.length > 0) {
    videos = seed_videos;
  } else {
    const [kw, searchRes] = await Promise.all([
      keywordResearch({ keyword: topic_or_title, depth: 'standard' }),
      parallelSearch({
        queries: [topic_or_title],
        limit_per_query: 15,
        shorts_only: format === 'shorts',
        long_form_only: format === 'long_form',
      }),
    ]);
    kwData = kw;
    videos = searchRes.videos || [];
  }

  const viewsList = videos.map((v) => Number(v.views || 0)).sort((a, b) => a - b);
  const medianViews = viewsList.length ? viewsList[Math.floor(viewsList.length / 2)] : 0;
  const avgVph = videos.length
    ? videos.reduce((acc, v) => acc + Number(v.vph || 0), 0) / videos.length
    : 0;

  // Small-channel / breakout signal: videos where views > 2x subscribers OR channel <= 2x target subs
  const breakoutCount = videos.filter((v) => {
    const subs = Number(v.channel_subscribers || 0);
    const views = Number(v.views || 0);
    if (subs <= 0) return views >= 10000;
    return views >= subs * 2 || subs <= Math.max(25000, target_channel_subscribers * 2);
  }).length;
  const breakoutRate = videos.length ? breakoutCount / videos.length : 0;

  const subsList = videos
    .map((v) => Number(v.channel_subscribers || 0))
    .filter((s) => s > 0)
    .sort((a, b) => a - b);
  const medianCompetitorSubs = subsList.length ? subsList[Math.floor(subsList.length / 2)] : 0;

  // Component scores (0-100)
  const demandScore = kwData
    ? kwData.scores.search_volume_proxy
    : Math.min(100, Math.round(Math.log10(Math.max(10, medianViews)) * 16));

  const subRatio = target_channel_subscribers > 0
    ? medianCompetitorSubs / Math.max(100, target_channel_subscribers)
    : 10;
  const competitionHeadroom = Math.max(
    5,
    Math.min(100, Math.round(85 - Math.log10(Math.max(1, subRatio)) * 22 + breakoutRate * 25))
  );
  const momentumScore = Math.min(100, Math.round(Math.log10(Math.max(1, avgVph + 1)) * 24));
  const breakoutScore = Math.min(100, Math.round(breakoutRate * 115));

  const seo = await seoAudit({
    target_keyword: topic_or_title.split(/\s+/).slice(0, 4).join(' '),
    draft_title: topic_or_title,
  });

  const probabilityPct = Math.max(
    5,
    Math.min(
      95,
      Math.round(
        demandScore * 0.28 +
        competitionHeadroom * 0.24 +
        breakoutScore * 0.23 +
        momentumScore * 0.15 +
        seo.seo_score * 0.10
      )
    )
  );

  const whyBreakdown = [
    `Demand signal is ${demandScore}/100 (median top-result views: ${medianViews.toLocaleString()}).`,
    `Small-channel breakout rate is ${Math.round(breakoutRate * 100)}% (${breakoutCount}/${videos.length} ranking videos beat their subscriber baseline).`,
    `Competition headroom is ${competitionHeadroom}/100 (median competitor size: ${medianCompetitorSubs.toLocaleString()} subs vs your ${target_channel_subscribers.toLocaleString()}).`,
    `Topic velocity averages ${avgVph.toFixed(1)} VPH across top results.`,
    `Title packaging/SEO baseline scored ${seo.seo_score}/100 (Grade ${seo.grade}).`,
  ];

  const riskFactors = [];
  if (demandScore < 40) riskFactors.push('Low search/viewer demand in top results.');
  if (competitionHeadroom < 40) riskFactors.push('Dominated by much larger channels; requires a sharper outlier angle.');
  if (breakoutRate < 0.25) riskFactors.push('Few smaller channels are breaking through on this exact framing.');
  if (seo.seo_score < 65) riskFactors.push('Title lacks strong curiosity/number hook or clear keyword placement.');

  return {
    topic_or_title,
    format,
    target_channel_subscribers,
    success_probability_pct: probabilityPct,
    confidence: videos.length >= 10 ? 'high' : videos.length >= 5 ? 'medium' : 'low',
    verdict:
      probabilityPct >= 72
        ? 'High-Probability Winner'
        : probabilityPct >= 52
          ? 'Viable with Strong Packaging'
          : 'High Risk / Needs Narrower Angle',
    component_scores: {
      demand: demandScore,
      competition_headroom: competitionHeadroom,
      breakout_rate: breakoutScore,
      vph_momentum: momentumScore,
      title_packaging: seo.seo_score,
    },
    market_evidence: {
      videos_analyzed: videos.length,
      median_views: medianViews,
      median_competitor_subscribers: medianCompetitorSubs,
      avg_vph: Number(avgVph.toFixed(2)),
      small_channel_breakout_pct: Math.round(breakoutRate * 100),
    },
    why_breakdown: whyBreakdown,
    risk_factors: riskFactors,
    related_viewer_questions: kwData?.viewer_questions?.slice(0, 8) || [],
  };
}

/**
 * Find channels that CONSISTENTLY produce outliers (inspired by mcp-youtube findConsistentOutlierChannels).
 */
export async function consistentOutlierChannels({
  keyword,
  limit = 15,
  min_outlier_score = 2.0,
  min_outliers_per_channel = 2,
}) {
  const outRes = await findOutliers({
    keyword,
    limit,
    min_outlier_score: 1.5,
  });

  const uniqueChannelUrls = Array.from(
    new Set((outRes.outliers || []).map((v) => v.channel_url).filter(Boolean))
  ).slice(0, 10);

  const channelChecks = await parallelMap(
    uniqueChannelUrls,
    async (chUrl) => {
      const chOut = await findOutliers({
        channel_url: chUrl,
        limit: 20,
        min_outlier_score,
      });
      return {
        channel_url: chUrl,
        channel_median_views: chOut.channel_median_views,
        consistent_outliers_count: chOut.outliers_found,
        top_outliers: (chOut.outliers || []).slice(0, 4),
      };
    },
    'network'
  );

  const qualified = channelChecks
    .filter((r) => r.ok && r.value.consistent_outliers_count >= min_outliers_per_channel)
    .map((r) => r.value)
    .sort((a, b) => b.consistent_outliers_count - a.consistent_outliers_count);

  return {
    keyword,
    channels_scanned: uniqueChannelUrls.length,
    min_outlier_score,
    min_outliers_per_channel,
    consistent_channels_found: qualified.length,
    channels: qualified,
  };
}

/**
 * One-call smart Niche Deep Research orchestrator + persistent snapshot in db.json.
 */
export async function nicheDeepResearch({ niche, format = 'all' }) {
  const [kw, outliers, searchRes] = await Promise.all([
    keywordResearch({ keyword: niche, depth: 'deep' }),
    findOutliers({
      keyword: niche,
      limit: 15,
      min_outlier_score: 2.0,
      shorts_only: format === 'shorts',
      long_form_only: format === 'long_form',
    }),
    parallelSearch({
      queries: [niche, `${niche} explained`, `best ${niche}`],
      limit_per_query: 10,
      shorts_only: format === 'shorts',
      long_form_only: format === 'long_form',
      sort_by: 'vph',
    }),
  ]);

  const videos = searchRes.videos || [];
  const shortsCount = videos.filter((v) => v.is_short).length;
  const breakoutCount = videos.filter(
    (v) => v.channel_subscribers && v.views >= v.channel_subscribers * 2
  ).length;

  const snapshot = {
    niche,
    format,
    keyword_scores: kw.scores,
    market_stats: kw.market_stats,
    format_mix: {
      total_unique_videos: videos.length,
      shorts: shortsCount,
      long_form: videos.length - shortsCount,
      breakout_videos_2x_subs: breakoutCount,
    },
    viewer_questions: kw.viewer_questions.slice(0, 15),
    related_keywords: kw.matching_and_related_keywords.slice(0, 25),
    top_tags: kw.top_ranking_tags.slice(0, 20),
    top_outliers: (outliers.outliers || []).slice(0, 8),
    highest_vph_videos: videos.slice(0, 8),
  };

  store.saveNicheSnapshot(niche, snapshot);
  return snapshot;
}

/**
 * Extract YouTube Retention Heatmap (Most Replayed), SponsorBlock segments, and Description Links.
 */
export async function retentionAndMonetization({ video_url }) {
  const id = extractVideoId(video_url);
  const url = normalizeVideoUrl(video_url);

  const [{ stdout }, sbRes] = await Promise.all([
    runYtDlp(['--dump-single-json', '--no-download', '--no-warnings', url]),
    id
      ? fetch(`https://sponsor.ajay.app/api/skipSegments?videoID=${encodeURIComponent(id)}`)
          .then((r) => (r.ok ? r.json() : []))
          .catch(() => [])
      : Promise.resolve([]),
  ]);

  const meta = JSON.parse(stdout);
  const heatmap = Array.isArray(meta.heatmap) ? meta.heatmap : [];

  const sortedByPeak = [...heatmap].sort((a, b) => (b.value || 0) - (a.value || 0));
  const sortedByDip = [...heatmap].sort((a, b) => (a.value || 0) - (b.value || 0));

  const replayPeaks = sortedByPeak.slice(0, 5).map((h) => ({
    start_sec: h.start_time,
    end_sec: h.end_time,
    timestamp: `${fmtTs(h.start_time)}–${fmtTs(h.end_time)}`,
    intensity_0_1: Number((h.value || 0).toFixed(3)),
  }));

  const dropoffValleys = sortedByDip.slice(0, 5).map((h) => ({
    start_sec: h.start_time,
    end_sec: h.end_time,
    timestamp: `${fmtTs(h.start_time)}–${fmtTs(h.end_time)}`,
    intensity_0_1: Number((h.value || 0).toFixed(3)),
  }));

  const desc = meta.description || '';
  const urls = Array.from(new Set(desc.match(/https?:\/\/[^\s)>\]]+/g) || []));

  const sponsorSegments = Array.isArray(sbRes)
    ? sbRes.map((s) => ({
        category: s.category,
        start_sec: s.segment?.[0],
        end_sec: s.segment?.[1],
        timestamp: `${fmtTs(s.segment?.[0])}–${fmtTs(s.segment?.[1])}`,
      }))
    : [];

  return {
    video_id: id || meta.id,
    title: meta.title,
    duration_sec: meta.duration,
    heatmap_available: heatmap.length > 0,
    heatmap_points_count: heatmap.length,
    top_replay_peaks: replayPeaks,
    biggest_dropoff_valleys: dropoffValleys,
    sponsorblock_segments: sponsorSegments,
    description_links_count: urls.length,
    description_links: urls.slice(0, 30),
  };
}

/**
 * Compare 2+ watched video audits side-by-side to extract an exact Editing & Pacing Blueprint.
 */
export function compareWatchAudits({ video_ids }) {
  const rows = [];
  for (const rawId of video_ids) {
    const id = extractVideoId(rawId) || rawId;
    const audit = store.getAudit(id);
    if (!audit || !audit.audit_json_path || !fs.existsSync(audit.audit_json_path)) {
      rows.push({ video_id: id, error: 'Audit not found. Run yt_watch_video first.' });
      continue;
    }
    const full = JSON.parse(fs.readFileSync(audit.audit_json_path, 'utf8'));
    const durMin = Math.max(0.05, (full.video_info?.duration_sec || 0) / 60);
    const cuts = full.visual_analysis?.scene_cuts_count || 0;
    const sfx = full.audio_analysis?.summary?.sfx_events_count || 0;
    const segs = full.transcription?.segments || [];
    const avgWpm = segs.length
      ? Number((segs.reduce((a, s) => a + (s.wpm || 0), 0) / segs.length).toFixed(1))
      : null;

    rows.push({
      video_id: id,
      title: full.title || id,
      duration_sec: full.video_info?.duration_sec || 0,
      cuts_count: cuts,
      cuts_per_minute: Number((cuts / durMin).toFixed(2)),
      avg_shot_length_sec: cuts > 0 ? Number(((durMin * 60) / cuts).toFixed(2)) : null,
      sfx_count: sfx,
      sfx_per_minute: Number((sfx / durMin).toFixed(2)),
      overall_rms_dbfs: full.audio_analysis?.summary?.overall_rms_dbfs,
      dynamic_range_db: full.audio_analysis?.summary?.dynamic_range_db,
      pitch_hz_mean: full.audio_analysis?.summary?.pitch_hz_mean,
      pitch_hz_std: full.audio_analysis?.summary?.pitch_hz_std,
      vocal_expressiveness: full.audio_analysis?.summary?.vocal_expressiveness,
      avg_wpm: avgWpm,
    });
  }

  const valid = rows.filter((r) => !r.error);
  const avg = (key) => {
    const vals = valid.map((r) => r[key]).filter((v) => typeof v === 'number');
    return vals.length ? Number((vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(2)) : null;
  };

  return {
    videos_compared: rows.length,
    valid_audits: valid.length,
    blueprint_averages: {
      cuts_per_minute: avg('cuts_per_minute'),
      avg_shot_length_sec: avg('avg_shot_length_sec'),
      sfx_per_minute: avg('sfx_per_minute'),
      overall_rms_dbfs: avg('overall_rms_dbfs'),
      pitch_hz_std: avg('pitch_hz_std'),
      avg_wpm: avg('avg_wpm'),
    },
    per_video: rows,
  };
}

/**
 * Manage persistent Competitor Watchlist in data/db.json.
 */
export function watchlistManage({ action, channel_url = null, label = null }) {
  if (action === 'list') {
    return { total: store.listWatchlist().length, channels: store.listWatchlist() };
  }
  if (!channel_url) throw new Error('channel_url is required for add/remove.');
  if (action === 'add') {
    const entry = store.upsertWatchlistChannel(channel_url, {
      label: label || channel_url,
      added_at: new Date().toISOString(),
      seen_video_ids: [],
    });
    return { added: true, entry };
  }
  if (action === 'remove') {
    const removed = store.removeWatchlistChannel(channel_url);
    return { removed, channel_url };
  }
  throw new Error(`Unsupported action: ${action}`);
}

/**
 * Scan all watchlisted competitor channels in parallel and report only new uploads & VPH spikes.
 */
export async function watchlistCheck({ limit_per_channel = 10 }) {
  const channels = store.listWatchlist();
  if (channels.length === 0) {
    return { channels_checked: 0, message: 'Watchlist is empty. Add channels via yt_watchlist_manage.' };
  }

  const results = await parallelMap(
    channels,
    async (ch) => {
      const cleanUrl = ch.channel_url.endsWith('/videos')
        ? ch.channel_url
        : `${ch.channel_url.replace(/\/$/, '')}/videos`;
      const { stdout } = await runYtDlp([
        '--dump-json',
        '--flat-playlist',
        '--playlist-end',
        String(limit_per_channel),
        '--no-download',
        '--no-warnings',
        cleanUrl,
      ]);
      const videos = stdout
        .split(/\r?\n/)
        .filter((l) => l.trim().startsWith('{'))
        .map((l) => computeVideoMetrics(JSON.parse(l)));

      const prevSeen = new Set(ch.seen_video_ids || []);
      const newUploads = videos.filter((v) => v.id && !prevSeen.has(v.id));
      const allIds = Array.from(new Set([...prevSeen, ...videos.map((v) => v.id).filter(Boolean)]));

      store.upsertWatchlistChannel(ch.channel_url, {
        last_checked: new Date().toISOString(),
        seen_video_ids: allIds.slice(-100),
      });

      return {
        channel_url: ch.channel_url,
        label: ch.label,
        new_uploads_count: newUploads.length,
        new_uploads: newUploads,
        latest_top_vph: [...videos].sort((a, b) => (b.vph || 0) - (a.vph || 0)).slice(0, 3),
      };
    },
    'network'
  );

  return {
    channels_checked: channels.length,
    updates: results.map((r, i) =>
      r.ok ? r.value : { channel_url: channels[i].channel_url, error: r.error }
    ),
  };
}
