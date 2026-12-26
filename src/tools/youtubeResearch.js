import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { CONFIG, ensureDataDirs } from '../config.js';
import { store } from '../db/jsonStore.js';
import { parallelMap, getDynamicConcurrency } from '../utils/resources.js';
import {
  runYtDlp,
  extractVideoId,
  normalizeVideoUrl,
  computeVideoMetrics,
} from '../utils/ytdlp.js';

const execFileAsync = promisify(execFile);

/**
 * Helper: fetch single video full metadata (88+ fields) with caching.
 */
export async function getVideoStats(videoUrlOrId, { useCache = true } = {}) {
  const id = extractVideoId(videoUrlOrId);
  const url = normalizeVideoUrl(videoUrlOrId);
  const cacheKey = `video_stats:${id || url}`;
  if (useCache) {
    const cached = store.getCache(cacheKey);
    if (cached) return { ...cached, cached: true };
  }

  const { stdout } = await runYtDlp([
    '--dump-single-json',
    '--no-download',
    '--no-warnings',
    url,
  ]);
  const meta = JSON.parse(stdout);
  const metrics = computeVideoMetrics(meta);
  const result = {
    ...metrics,
    formats_count: Array.isArray(meta.formats) ? meta.formats.length : 0,
    subtitles_available: Object.keys(meta.subtitles || {}),
    auto_captions_available: Object.keys(meta.automatic_captions || {}),
    thumbnails: (meta.thumbnails || []).slice(-5),
  };
  store.setCache(cacheKey, result);
  return { ...result, cached: false };
}

/**
 * Helper: search YouTube for a single query using yt-dlp ytsearchN:
 */
async function searchSingleQuery(query, limit = 15, { flat = false } = {}) {
  const cacheKey = `search:${query.toLowerCase()}:${limit}:${flat ? 'flat' : 'full'}`;
  const cached = store.getCache(cacheKey);
  if (cached) return cached;

  const args = [
    '--dump-json',
    '--no-download',
    '--no-warnings',
    '--ignore-errors',
  ];
  if (flat) args.push('--flat-playlist');
  args.push(`ytsearch${limit}:${query}`);

  const { stdout } = await runYtDlp(args, { timeout: 120000 });
  const items = stdout
    .split(/\r?\n/)
    .filter((l) => l.trim().startsWith('{'))
    .map((l) => {
      try {
        return computeVideoMetrics(JSON.parse(l));
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  store.setCache(cacheKey, items, 3 * 60 * 60 * 1000);
  return items;
}

/**
 * Parallel multi-query YouTube search with deduplication, filtering, and ranking.
 */
export async function parallelSearch({
  queries,
  limit_per_query = 12,
  min_views = 0,
  min_duration_sec = 0,
  max_duration_sec = 0,
  shorts_only = false,
  long_form_only = false,
  sort_by = 'relevance',
  flat = false,
}) {
  const queryList = Array.isArray(queries) ? queries : [queries];
  const concurrencyUsed = Math.min(queryList.length, getDynamicConcurrency('network'));

  const batchResults = await parallelMap(
    queryList,
    async (q) => ({
      query: q,
      videos: await searchSingleQuery(q, limit_per_query, { flat }),
    }),
    'network'
  );

  const byId = new Map();
  const perQuerySummary = [];

  for (const r of batchResults) {
    if (!r.ok) {
      perQuerySummary.push({ error: r.error });
      continue;
    }
    const { query, videos } = r.value;
    perQuerySummary.push({ query, raw_count: videos.length });
    for (const v of videos) {
      if (!v.id) continue;
      if (!byId.has(v.id)) {
        byId.set(v.id, { ...v, matched_queries: [query] });
      } else {
        byId.get(v.id).matched_queries.push(query);
      }
    }
  }

  let merged = Array.from(byId.values()).filter((v) => {
    if (min_views > 0 && (v.views || 0) < min_views) return false;
    if (min_duration_sec > 0 && (v.duration_sec || 0) < min_duration_sec) return false;
    if (max_duration_sec > 0 && (v.duration_sec || 0) > max_duration_sec) return false;
    if (shorts_only && !v.is_short) return false;
    if (long_form_only && v.is_short) return false;
    return true;
  });

  if (sort_by === 'views') {
    merged.sort((a, b) => (b.views || 0) - (a.views || 0));
  } else if (sort_by === 'vph') {
    merged.sort((a, b) => (b.vph || 0) - (a.vph || 0));
  } else if (sort_by === 'engagement') {
    merged.sort((a, b) => (b.engagement_rate_pct || 0) - (a.engagement_rate_pct || 0));
  }

  return {
    queries: queryList,
    concurrency_used: concurrencyUsed,
    per_query: perQuerySummary,
    total_unique_videos: merged.length,
    videos: merged,
  };
}

/**
 * Free YouTube Autocomplete Suggest scraper (no API key).
 */
async function fetchYouTubeSuggest(term) {
  const url = `https://suggestqueries.google.com/complete/search?client=youtube&ds=yt&q=${encodeURIComponent(
    term
  )}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
  });
  const text = await res.text();
  // Response is JSONP: window.google.ac.h(["query",[["suggestion",0,...],...]])
  const start = text.indexOf('(');
  const end = text.lastIndexOf(')');
  if (start === -1 || end === -1) return [];
  const parsed = JSON.parse(text.slice(start + 1, end));
  return (parsed[1] || []).map((item) => item[0]).filter(Boolean);
}

/**
 * VidIQ Keyword Inspector + TubeBuddy Keyword Explorer parity.
 */
export async function keywordResearch({ keyword, depth = 'standard' }) {
  const cacheKey = `kw:${keyword.toLowerCase()}:${depth}`;
  const cached = store.getCache(cacheKey);
  if (cached) return { ...cached, cached: true };

  const prefixes =
    depth === 'deep'
      ? ['', 'how ', 'what ', 'why ', 'best ', 'top ', 'vs ', 'for beginners ', 'a', 'b', 'c', 'h', 't']
      : ['', 'how ', 'what ', 'why ', 'best ', 'for '];

  const suggestQueries = prefixes.map((p) => (p.length === 1 ? `${keyword} ${p}` : `${p}${keyword}`.trim()));

  const [suggestBatches, topVideos] = await Promise.all([
    parallelMap(suggestQueries, (q) => fetchYouTubeSuggest(q), 'network'),
    searchSingleQuery(keyword, 15, { flat: false }),
  ]);

  const allSuggestions = new Set();
  const questions = new Set();
  for (const b of suggestBatches) {
    if (!b.ok) continue;
    for (const s of b.value) {
      allSuggestions.add(s);
      if (/^(how|what|why|when|where|who|which|can|is|are|do|does|should)\b/i.test(s)) {
        questions.add(s);
      }
    }
  }

  // Compute demand & competition proxies from top ranking videos
  const viewsList = topVideos.map((v) => v.views || 0).sort((a, b) => a - b);
  const medianViews = viewsList.length ? viewsList[Math.floor(viewsList.length / 2)] : 0;
  const subsList = topVideos.map((v) => v.channel_subscribers || 0).filter((s) => s > 0).sort((a, b) => a - b);
  const medianSubs = subsList.length ? subsList[Math.floor(subsList.length / 2)] : 0;
  const avgVph = topVideos.length
    ? Number((topVideos.reduce((acc, v) => acc + (v.vph || 0), 0) / topVideos.length).toFixed(2))
    : 0;

  const kwLower = keyword.toLowerCase();
  const exactTitleMatches = topVideos.filter((v) =>
    (v.title || '').toLowerCase().includes(kwLower)
  ).length;

  // Deterministic 0-100 VidIQ-style scores
  const volumeScore = Math.min(
    100,
    Math.round(Math.log10(Math.max(10, medianViews)) * 14 + Math.min(16, allSuggestions.size * 0.5))
  );
  const competitionScore = Math.min(
    100,
    Math.round(
      Math.log10(Math.max(10, medianSubs)) * 12 +
        (topVideos.length > 0 ? (exactTitleMatches / topVideos.length) * 28 : 0)
    )
  );
  const opportunityScore = Math.max(
    0,
    Math.min(100, Math.round(volumeScore * 0.6 + (100 - competitionScore) * 0.4))
  );

  // Extract top tags & title words from ranking videos
  const tagCounts = new Map();
  for (const v of topVideos) {
    for (const t of v.tags || []) {
      const key = t.toLowerCase();
      tagCounts.set(key, (tagCounts.get(key) || 0) + 1);
    }
  }
  const topTags = Array.from(tagCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 25)
    .map(([tag, count]) => ({ tag, count }));

  const result = {
    keyword,
    scores: {
      search_volume_proxy: volumeScore,
      competition: competitionScore,
      opportunity_overall: opportunityScore,
      rating:
        opportunityScore >= 70
          ? 'Excellent'
          : opportunityScore >= 50
            ? 'Good'
            : opportunityScore >= 35
              ? 'Fair'
              : 'Saturated',
    },
    market_stats: {
      top_results_analyzed: topVideos.length,
      median_views: medianViews,
      median_channel_subscribers: medianSubs,
      avg_vph: avgVph,
      exact_title_match_ratio:
        topVideos.length > 0 ? Number((exactTitleMatches / topVideos.length).toFixed(2)) : 0,
    },
    matching_and_related_keywords: Array.from(allSuggestions).slice(0, 40),
    viewer_questions: Array.from(questions).slice(0, 20),
    top_ranking_tags: topTags,
    top_ranking_videos: topVideos.slice(0, 10),
  };

  store.setCache(cacheKey, result);
  return { ...result, cached: false };
}

/**
 * Fetches recent videos for a channel to compute its baseline median views.
 */
async function getChannelRecentVideos(channelUrl, limit = 15) {
  const cleanUrl = channelUrl.endsWith('/videos') ? channelUrl : `${channelUrl.replace(/\/$/, '')}/videos`;
  const cacheKey = `ch_recent:${cleanUrl}:${limit}`;
  const cached = store.getCache(cacheKey);
  if (cached) return cached;

  const { stdout } = await runYtDlp(
    [
      '--dump-json',
      '--flat-playlist',
      '--playlist-end',
      String(limit),
      '--no-download',
      '--no-warnings',
      cleanUrl,
    ],
    { timeout: 90000 }
  );

  const videos = stdout
    .split(/\r?\n/)
    .filter((l) => l.trim().startsWith('{'))
    .map((l) => {
      try {
        const j = JSON.parse(l);
        return {
          id: j.id,
          url: j.url || (j.id ? `https://www.youtube.com/watch?v=${j.id}` : null),
          title: j.title,
          views: Number(j.view_count || 0),
          duration_sec: Number(j.duration || 0),
          upload_date: j.upload_date || null,
        };
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  store.setCache(cacheKey, videos, 4 * 60 * 60 * 1000);
  return videos;
}

/**
 * VidIQ Outliers parity: find videos massively outperforming their channel's median baseline.
 */
export async function findOutliers({
  keyword,
  channel_url = null,
  limit = 15,
  min_outlier_score = 2.0,
  max_subscribers = 0,
  shorts_only = false,
  long_form_only = false,
}) {
  let candidates = [];
  if (channel_url) {
    const recent = await getChannelRecentVideos(channel_url, Math.max(20, limit));
    const viewsSorted = recent.map((v) => v.views).sort((a, b) => a - b);
    const median = viewsSorted.length ? Math.max(1, viewsSorted[Math.floor(viewsSorted.length / 2)]) : 1;
    candidates = recent
      .map((v) => ({
        ...v,
        channel_median_views: median,
        outlier_score: Number((v.views / median).toFixed(2)),
      }))
      .filter((v) => v.outlier_score >= min_outlier_score)
      .sort((a, b) => b.outlier_score - a.outlier_score);
    return {
      mode: 'channel',
      channel_url,
      channel_median_views: median,
      outliers_found: candidates.length,
      outliers: candidates,
    };
  }

  const searched = await searchSingleQuery(keyword, limit, { flat: false });
  const filtered = searched.filter((v) => {
    if (max_subscribers > 0 && (v.channel_subscribers || 0) > max_subscribers) return false;
    if (shorts_only && !v.is_short) return false;
    if (long_form_only && v.is_short) return false;
    return v.channel_url;
  });

  // Deduplicate channel URLs and fetch baselines in parallel
  const uniqueChannels = Array.from(new Set(filtered.map((v) => v.channel_url)));
  const baselines = new Map();
  const chResults = await parallelMap(
    uniqueChannels,
    async (chUrl) => ({
      chUrl,
      videos: await getChannelRecentVideos(chUrl, 15),
    }),
    'network'
  );

  for (const r of chResults) {
    if (!r.ok) continue;
    const vs = r.value.videos.map((x) => x.views).sort((a, b) => a - b);
    const median = vs.length ? Math.max(1, vs[Math.floor(vs.length / 2)]) : 1;
    baselines.set(r.value.chUrl, median);
  }

  const enriched = filtered
    .map((v) => {
      const median = baselines.get(v.channel_url) || Math.max(1, v.views);
      const outlierScore = Number((v.views / median).toFixed(2));
      return {
        ...v,
        channel_median_views: median,
        outlier_score: outlierScore,
      };
    })
    .filter((v) => v.outlier_score >= min_outlier_score)
    .sort((a, b) => b.outlier_score - a.outlier_score);

  return {
    mode: 'keyword',
    keyword,
    candidates_scanned: filtered.length,
    channels_baselined: baselines.size,
    outliers_found: enriched.length,
    outliers: enriched,
  };
}

/**
 * VidIQ Channel Audit + TubeBuddy Channelytics parity.
 */
export async function channelAudit({ channel_url, sample_size = 20 }) {
  const recent = await getChannelRecentVideos(channel_url, sample_size);
  const views = recent.map((v) => v.views).sort((a, b) => a - b);
  const totalViews = views.reduce((a, b) => a + b, 0);
  const medianViews = views.length ? views[Math.floor(views.length / 2)] : 0;
  const avgViews = views.length ? Math.round(totalViews / views.length) : 0;
  const shortsCount = recent.filter((v) => v.duration_sec > 0 && v.duration_sec <= 61).length;

  const sortedByViews = [...recent].sort((a, b) => b.views - a.views);
  // Enrich top 5 videos with full metadata in parallel for tag cloud & engagement
  const top5Full = await parallelMap(
    sortedByViews.slice(0, 5),
    (v) => getVideoStats(v.url),
    'network'
  );

  const tagCounts = new Map();
  let totalEng = 0;
  let engCount = 0;
  for (const r of top5Full) {
    if (!r.ok) continue;
    const v = r.value;
    if (v.engagement_rate_pct != null) {
      totalEng += v.engagement_rate_pct;
      engCount++;
    }
    for (const t of v.tags || []) {
      const k = t.toLowerCase();
      tagCounts.set(k, (tagCounts.get(k) || 0) + 1);
    }
  }

  return {
    channel_url,
    videos_sampled: recent.length,
    format_mix: {
      shorts: shortsCount,
      long_form: recent.length - shortsCount,
    },
    performance: {
      total_sample_views: totalViews,
      average_views: avgViews,
      median_views: medianViews,
      top_5_avg_engagement_pct: engCount ? Number((totalEng / engCount).toFixed(3)) : null,
    },
    top_videos: sortedByViews.slice(0, 5),
    underperforming_videos: sortedByViews.slice(-3).reverse(),
    top_tags_from_hits: Array.from(tagCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 20)
      .map(([tag, count]) => ({ tag, count })),
  };
}

/**
 * Compare multiple competitor channels in parallel.
 */
export async function compareCompetitors({ channel_urls, sample_size = 15 }) {
  const results = await parallelMap(
    channel_urls,
    (url) => channelAudit({ channel_url: url, sample_size }),
    'network'
  );
  return {
    channels_compared: channel_urls.length,
    audits: results.map((r, i) =>
      r.ok ? r.value : { channel_url: channel_urls[i], error: r.error }
    ),
  };
}

/**
 * TubeBuddy SEO Studio + VidIQ Scorecard deterministic audit.
 */
export async function seoAudit({
  video_url = null,
  target_keyword,
  draft_title = null,
  draft_description = null,
  draft_tags = null,
}) {
  let video = null;
  if (video_url) {
    video = await getVideoStats(video_url);
  }
  const title = draft_title ?? video?.title ?? '';
  const description = draft_description ?? video?.description ?? '';
  const tags = draft_tags ?? video?.tags ?? [];
  const kw = (target_keyword || '').toLowerCase().trim();

  const checks = [];
  let score = 0;

  // 1. Title keyword match (25 pts)
  const titleLower = title.toLowerCase();
  const titleHasExact = kw && titleLower.includes(kw);
  const titleStartsEarly = kw && titleLower.indexOf(kw) >= 0 && titleLower.indexOf(kw) <= 25;
  if (titleStartsEarly) {
    score += 25;
    checks.push({ check: 'title_keyword_placement', passed: true, points: 25, note: 'Target keyword appears early in title.' });
  } else if (titleHasExact) {
    score += 18;
    checks.push({ check: 'title_keyword_placement', passed: true, points: 18, note: 'Target keyword appears in title (could be earlier).' });
  } else {
    checks.push({ check: 'title_keyword_placement', passed: false, points: 0, note: 'Target keyword missing from title.' });
  }

  // 2. Title length (15 pts)
  const tLen = title.length;
  if (tLen >= 35 && tLen <= 68) {
    score += 15;
    checks.push({ check: 'title_length', passed: true, points: 15, note: `Optimal length (${tLen} chars).` });
  } else {
    score += 6;
    checks.push({ check: 'title_length', passed: false, points: 6, note: `Title length ${tLen} chars (aim for 35-68).` });
  }

  // 3. Description keyword & length (20 pts)
  const descLower = description.toLowerCase();
  const descHasKw = kw && descLower.includes(kw);
  const descHasChapters = /\b\d{1,2}:\d{2}\b/.test(description);
  let descPts = 0;
  if (descHasKw) descPts += 10;
  if (description.length >= 250) descPts += 5;
  if (descHasChapters) descPts += 5;
  score += descPts;
  checks.push({
    check: 'description_optimization',
    passed: descPts >= 15,
    points: descPts,
    note: `Length=${description.length} chars, keyword=${descHasKw}, timestamps=${descHasChapters}.`,
  });

  // 4. Tags coverage (20 pts)
  const tagsLower = tags.map((t) => String(t).toLowerCase());
  const tagHasKw = kw && tagsLower.some((t) => t.includes(kw));
  let tagPts = 0;
  if (tags.length >= 8) tagPts += 10;
  else if (tags.length >= 3) tagPts += 5;
  if (tagHasKw) tagPts += 10;
  score += tagPts;
  checks.push({
    check: 'tags_coverage',
    passed: tagPts >= 15,
    points: tagPts,
    note: `${tags.length} tags, target keyword in tags=${tagHasKw}.`,
  });

  // 5. High-CTR hook/number/curiosity signal (20 pts)
  const hasNumber = /\d/.test(title);
  const hasHookWord = /\b(why|how|secret|truth|never|stop|best|worst|insane|hidden|real|actually)\b/i.test(title);
  const hookPts = (hasNumber ? 10 : 0) + (hasHookWord ? 10 : 0);
  score += hookPts;
  checks.push({
    check: 'ctr_title_hooks',
    passed: hookPts >= 10,
    points: hookPts,
    note: `Has number=${hasNumber}, hook/curiosity word=${hasHookWord}.`,
  });

  return {
    target_keyword,
    video_id: video?.id || null,
    seo_score: score,
    grade: score >= 85 ? 'A' : score >= 70 ? 'B' : score >= 50 ? 'C' : 'D',
    checks,
    analyzed_metadata: { title, description_length: description.length, tags_count: tags.length },
  };
}

/**
 * VidIQ Comment Insights parity (privacy-anonymized, zero internal LLM).
 */
export async function commentInsights({ video_url, max_comments = 80 }) {
  const url = normalizeVideoUrl(video_url);
  const id = extractVideoId(video_url) || 'unknown';
  ensureDataDirs();
  const tmpPrefix = path.join(CONFIG.DATA_DIR, 'downloads', `comments_${id}_${Date.now()}`);

  await runYtDlp(
    [
      '--skip-download',
      '--write-comments',
      '--extractor-args',
      `youtube:max_comments=${max_comments},all,10`,
      '--write-info-json',
      '-o',
      tmpPrefix,
      '--no-warnings',
      url,
    ],
    { timeout: 120000 }
  );

  const infoPath = `${tmpPrefix}.info.json`;
  if (!fs.existsSync(infoPath)) {
    throw new Error('Could not retrieve comments info JSON from yt-dlp.');
  }
  const info = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
  fs.unlinkSync(infoPath);

  const rawComments = Array.isArray(info.comments) ? info.comments : [];
  const buckets = {
    questions: [],
    content_requests: [],
    objections_or_critiques: [],
    praise_and_hooks: [],
  };

  for (const c of rawComments) {
    const text = String(c.text || '').trim();
    if (!text) continue;
    const item = {
      text,
      likes: Number(c.like_count || 0),
      is_pinned: Boolean(c.is_pinned),
      is_hearted: Boolean(c.author_is_uploader),
    };
    if (/\?/.test(text) || /^(how|what|why|when|where|which|can you|could you)\b/i.test(text)) {
      buckets.questions.push(item);
    } else if (/\b(make a video|please do|next video|tutorial on|cover|part 2|part two|do one on)\b/i.test(text)) {
      buckets.content_requests.push(item);
    } else if (/\b(wrong|clickbait|boring|too fast|too slow|fake|misleading|actually|disagree|skip)\b/i.test(text)) {
      buckets.objections_or_critiques.push(item);
    } else {
      buckets.praise_and_hooks.push(item);
    }
  }

  for (const k of Object.keys(buckets)) {
    buckets[k].sort((a, b) => b.likes - a.likes);
    buckets[k] = buckets[k].slice(0, 20);
  }

  return {
    video_id: id,
    title: info.title || null,
    total_comments_fetched: rawComments.length,
    anonymized: true,
    buckets,
  };
}

/**
 * Extract transcript with [HH:MM:SS] timestamps (free, no API key).
 */
export async function getTranscript({ video_url, lang = 'en' }) {
  const url = normalizeVideoUrl(video_url);
  const id = extractVideoId(video_url) || 'unknown';
  ensureDataDirs();
  const outDir = path.join(CONFIG.DATA_DIR, 'downloads');
  const outPrefix = path.join(outDir, `sub_${id}_${Date.now()}`);

  await runYtDlp(
    [
      '--skip-download',
      '--write-subs',
      '--write-auto-subs',
      '--sub-langs',
      `${lang}.*,${lang}`,
      '--sub-format',
      'vtt',
      '-o',
      outPrefix,
      '--no-warnings',
      url,
    ],
    { timeout: 60000 }
  );

  const files = fs.readdirSync(outDir).filter((f) => f.startsWith(path.basename(outPrefix)) && f.endsWith('.vtt'));
  if (files.length === 0) {
    return {
      video_id: id,
      available: false,
      message: 'No official or auto-generated subtitles found. Use yt_watch_video to transcribe with faster-whisper.',
    };
  }

  const vttPath = path.join(outDir, files[0]);
  const vttText = fs.readFileSync(vttPath, 'utf8');
  for (const f of files) {
    try { fs.unlinkSync(path.join(outDir, f)); } catch {}
  }

  // Parse VTT into clean timestamped lines
  const lines = vttText.split(/\r?\n/);
  const segments = [];
  let curTime = null;
  let lastText = '';

  for (const line of lines) {
    const m = line.match(/^(\d{2}:\d{2}:\d{2})\.\d+\s+-->/);
    if (m) {
      curTime = m[1];
      continue;
    }
    const clean = line.replace(/<[^>]+>/g, '').trim();
    if (curTime && clean && !clean.startsWith('WEBVTT') && !clean.startsWith('Kind:') && !clean.startsWith('Language:')) {
      if (clean !== lastText) {
        segments.push({ timestamp: curTime, text: clean });
        lastText = clean;
      }
    }
  }

  return {
    video_id: id,
    available: true,
    language: lang,
    segment_count: segments.length,
    full_text: segments.map((s) => s.text).join(' '),
    timestamped_transcript: segments.map((s) => `[${s.timestamp}] ${s.text}`).join('\n'),
  };
}

/**
 * Download & analyze thumbnail visual metrics + return base64 for caller LLM vision.
 */
export async function getThumbnails({ video_url }) {
  const stats = await getVideoStats(video_url);
  if (!stats.thumbnail) {
    throw new Error('No thumbnail URL found for this video.');
  }
  ensureDataDirs();
  const outPath = path.join(CONFIG.DATA_DIR, 'thumbnails', `${stats.id}.jpg`);
  const res = await fetch(stats.thumbnail);
  if (!res.ok) throw new Error(`Failed to fetch thumbnail: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(outPath, buf);

  // Run lightweight Python PIL visual stats (brightness, contrast, colorfulness, resolution)
  const pyCode = `
import json, sys
from PIL import Image, ImageStat
import numpy as np
im = Image.open(sys.argv[1]).convert('RGB')
arr = np.asarray(im, dtype=np.float32)
stat = ImageStat.Stat(im)
r, g, b = arr[:,:,0], arr[:,:,1], arr[:,:,2]
rg = r - g
yb = 0.5*(r + g) - b
colorfulness = float(np.sqrt(np.std(rg)**2 + np.std(yb)**2) + 0.3*np.sqrt(np.mean(rg)**2 + np.mean(yb)**2))
luma = 0.299*r + 0.587*g + 0.114*b
print(json.dumps({
  "width": im.width,
  "height": im.height,
  "aspect_ratio": round(im.width / max(1, im.height), 2),
  "mean_brightness_0_255": round(float(np.mean(luma)), 1),
  "contrast_std": round(float(np.std(luma)), 1),
  "colorfulness_score": round(colorfulness, 1),
}))
`;
  const { stdout } = await execFileAsync(CONFIG.PYTHON_BIN, ['-c', pyCode, outPath]);
  const visualMetrics = JSON.parse(stdout);

  return {
    video_id: stats.id,
    title: stats.title,
    thumbnail_url: stats.thumbnail,
    local_path: outPath,
    visual_metrics: visualMetrics,
    image_base64: buf.toString('base64'),
    mime_type: 'image/jpeg',
  };
}

/**
 * Download up to 16 thumbnails (or paginated batches of 16) from a channel or video list,
 * build 4x4 labeled contact sheet grid(s), and return image(s) + metadata to the MCP caller.
 */
export async function getChannelThumbnailGrid({
  channel_url = null,
  video_urls = null,
  limit = 16,
  offset = 0,
}) {
  if (!channel_url && (!Array.isArray(video_urls) || video_urls.length === 0)) {
    throw new Error('Provide either channel_url or video_urls.');
  }

  ensureDataDirs();
  let videos = [];
  if (channel_url) {
    const recent = await getChannelRecentVideos(channel_url, offset + limit);
    videos = recent.slice(offset, offset + limit).map((v) => ({
      id: v.id,
      title: v.title || v.id,
      views: v.views || 0,
      url: v.url,
      thumbnail_url: `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`,
    }));
  } else {
    videos = video_urls.slice(offset, offset + limit).map((u) => {
      const id = extractVideoId(u) || u;
      return {
        id,
        title: id,
        views: null,
        url: normalizeVideoUrl(u),
        thumbnail_url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
      };
    });
  }

  // Download all thumbnails in parallel
  const dlResults = await parallelMap(
    videos,
    async (v, idx) => {
      const outPath = path.join(CONFIG.DATA_DIR, 'thumbnails', `${v.id}.jpg`);
      if (!fs.existsSync(outPath)) {
        const res = await fetch(v.thumbnail_url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        fs.writeFileSync(outPath, Buffer.from(await res.arrayBuffer()));
      }
      return {
        index: offset + idx + 1,
        id: v.id,
        title: v.title,
        views: v.views,
        path: outPath,
      };
    },
    'network'
  );

  const items = dlResults.filter((r) => r.ok).map((r) => r.value);
  if (items.length === 0) {
    throw new Error('Could not download any thumbnails for the requested channel/videos.');
  }

  const gridPrefix = path.join(
    CONFIG.DATA_DIR,
    'thumbnails',
    `grid_${Date.now()}`
  );

  const manifestPath = `${gridPrefix}_manifest.json`;
  fs.writeFileSync(manifestPath, JSON.stringify(items, null, 2), 'utf8');

  const pyCode = `
import json, sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

items = json.loads(Path(sys.argv[1]).read_text(encoding='utf-8'))
prefix = sys.argv[2]
cols, rows = 4, 4
tile_w, tile_h = 320, 180
per_grid = cols * rows
font = ImageFont.load_default()
sheets = []

for s_idx in range(0, len(items), per_grid):
    chunk = items[s_idx:s_idx + per_grid]
    canvas = Image.new('RGB', (cols * tile_w, rows * tile_h), (18, 18, 22))
    draw = ImageDraw.Draw(canvas)
    for j, it in enumerate(chunk):
        r_i, c_i = divmod(j, cols)
        x0, y0 = c_i * tile_w, r_i * tile_h
        try:
            im = Image.open(it['path']).convert('RGB').resize((tile_w, tile_h), Image.Resampling.LANCZOS)
            canvas.paste(im, (x0, y0))
        except Exception:
            pass
        views_str = f"{it['views']:,}" if isinstance(it.get('views'), int) else ""
        title_short = (it.get('title') or it['id'])[:26]
        label = f"#{it['index']} | {views_str} | {title_short}".strip(' |')
        draw.rectangle([x0, y0, x0 + tile_w, y0 + 20], fill=(0, 0, 0))
        draw.text((x0 + 6, y0 + 4), label, fill=(255, 230, 120), font=font)
    out_p = f"{prefix}_{(s_idx // per_grid) + 1}.jpg"
    canvas.save(out_p, quality=88)
    sheets.append(out_p)

print(json.dumps({"grids": sheets}))
`;

  const { stdout } = await execFileAsync(CONFIG.PYTHON_BIN, ['-c', pyCode, manifestPath, gridPrefix]);
  try { fs.unlinkSync(manifestPath); } catch {}
  const { grids } = JSON.parse(stdout);

  const gridImages = grids.map((gp) => ({
    filename: path.basename(gp),
    path: gp,
    mime_type: 'image/jpeg',
    base64: fs.readFileSync(gp).toString('base64'),
  }));

  return {
    channel_url,
    thumbnails_fetched: items.length,
    grid_count: gridImages.length,
    videos: items.map(({ path: _p, ...rest }) => rest),
    grid_images: gridImages,
  };
}
