import fs from 'fs';
import path from 'path';
import { CONFIG } from './config.js';
import { store } from './db/jsonStore.js';
import {
  scoreVideoIdea,
  consistentOutlierChannels,
  nicheDeepResearch,
  retentionAndMonetization,
  compareWatchAudits,
  watchlistManage,
  watchlistCheck,
} from './tools/researchPro.js';
import {
  getVideoStats,
  parallelSearch,
  keywordResearch,
  findOutliers,
  channelAudit,
  compareCompetitors,
  seoAudit,
  commentInsights,
  getTranscript,
  getThumbnails,
  getChannelThumbnailGrid,
} from './tools/youtubeResearch.js';
import {
  watchVideo,
  getWatchStatus,
  getWatchAudit,
  listAudits,
  getWatchFrames,
  saveWatchFacts,
} from './tools/videoWatcher.js';
import { getResourceSnapshot, getDynamicConcurrency } from './utils/resources.js';

export const MCP_TOOLS = [
  {
    name: 'yt_parallel_search',
    description:
      'Run multiple YouTube searches in parallel with dynamic concurrency, deduplication, duration/Shorts/view filters, and VidIQ-style VPH & engagement sorting.',
    inputSchema: {
      type: 'object',
      properties: {
        queries: { type: 'array', items: { type: 'string' }, description: 'List of search queries to run in parallel.' },
        limit_per_query: { type: 'number', default: 12 },
        min_views: { type: 'number', default: 0 },
        min_duration_sec: { type: 'number', default: 0 },
        max_duration_sec: { type: 'number', default: 0 },
        shorts_only: { type: 'boolean', default: false },
        long_form_only: { type: 'boolean', default: false },
        sort_by: { type: 'string', enum: ['relevance', 'views', 'vph', 'engagement'], default: 'relevance' },
        flat: { type: 'boolean', default: false },
      },
      required: ['queries'],
    },
  },
  {
    name: 'yt_keyword_research',
    description:
      'VidIQ Keyword Inspector + TubeBuddy Keyword Explorer parity: computes search volume proxy, competition score, opportunity score (0-100), matching/related keywords, viewer questions, and top ranking tags.',
    inputSchema: {
      type: 'object',
      properties: {
        keyword: { type: 'string' },
        depth: { type: 'string', enum: ['standard', 'deep'], default: 'standard' },
      },
      required: ['keyword'],
    },
  },
  {
    name: 'yt_find_outliers',
    description:
      'VidIQ Outliers parity: finds viral videos outperforming their channel median baseline (Outlier Score = views / channel_median_views), plus VPH and Shorts/Long-form filters.',
    inputSchema: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: 'Niche or topic keyword (omit if using channel_url).' },
        channel_url: { type: 'string', description: 'Optional channel URL to find outliers within a single channel.' },
        limit: { type: 'number', default: 15 },
        min_outlier_score: { type: 'number', default: 2.0 },
        max_subscribers: { type: 'number', default: 0 },
        shorts_only: { type: 'boolean', default: false },
        long_form_only: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'yt_video_stats',
    description:
      'Fetch full 88-field YouTube video metadata (no API key) plus VPH, engagement rate, like ratio, view-to-sub ratio, tags, chapters, and available subtitle tracks.',
    inputSchema: {
      type: 'object',
      properties: {
        video_url: { type: 'string', description: 'YouTube URL or 11-character video ID.' },
        use_cache: { type: 'boolean', default: true },
      },
      required: ['video_url'],
    },
  },
  {
    name: 'yt_channel_audit',
    description:
      'VidIQ Channel Audit + TubeBuddy Channelytics: analyzes recent uploads, median/average views, Shorts vs Long-form mix, top/underperforming videos, and winning tags.',
    inputSchema: {
      type: 'object',
      properties: {
        channel_url: { type: 'string' },
        sample_size: { type: 'number', default: 20 },
      },
      required: ['channel_url'],
    },
  },
  {
    name: 'yt_compare_competitors',
    description:
      'Compare multiple competitor YouTube channels side-by-side in parallel (median views, engagement, format mix, top tags).',
    inputSchema: {
      type: 'object',
      properties: {
        channel_urls: { type: 'array', items: { type: 'string' } },
        sample_size: { type: 'number', default: 15 },
      },
      required: ['channel_urls'],
    },
  },
  {
    name: 'yt_seo_audit',
    description:
      'TubeBuddy SEO Studio + VidIQ Scorecard: scores a live video or draft title/description/tags against a target keyword (0-100, grade A-D).',
    inputSchema: {
      type: 'object',
      properties: {
        target_keyword: { type: 'string' },
        video_url: { type: 'string' },
        draft_title: { type: 'string' },
        draft_description: { type: 'string' },
        draft_tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['target_keyword'],
    },
  },
  {
    name: 'yt_comment_insights',
    description:
      'VidIQ Comment Insights: extracts comments without API key, anonymizes identities, and groups them into Questions, Content Requests, Objections, and Praise.',
    inputSchema: {
      type: 'object',
      properties: {
        video_url: { type: 'string' },
        max_comments: { type: 'number', default: 80 },
      },
      required: ['video_url'],
    },
  },
  {
    name: 'yt_get_transcript',
    description:
      'Extract official or auto-generated YouTube captions/transcript with [HH:MM:SS] timestamps (free, no API key).',
    inputSchema: {
      type: 'object',
      properties: {
        video_url: { type: 'string' },
        lang: { type: 'string', default: 'en' },
      },
      required: ['video_url'],
    },
  },
  {
    name: 'yt_get_thumbnails',
    description:
      'Download video thumbnail, compute brightness/contrast/colorfulness/resolution metrics, and return the image for caller LLM visual inspection.',
    inputSchema: {
      type: 'object',
      properties: {
        video_url: { type: 'string' },
      },
      required: ['video_url'],
    },
  },
  {
    name: 'yt_watch_video',
    description:
      'Full async Video Watcher: returns a job_id immediately (or cached audit if already watched). Downloads video, extracts frames & labeled contact sheets, runs faster-whisper base transcription, analyzes pitch/volume/energy contours, maps SFX transients to exact frames, and writes LLM-ready facts.md.',
    inputSchema: {
      type: 'object',
      properties: {
        video_url: { type: 'string', description: 'YouTube video URL or ID.' },
        local_video_path: { type: 'string', description: 'Optional local video path for offline analysis.' },
        force_rewatch: { type: 'boolean', default: false },
        frame_interval_sec: { type: 'number', default: 2.0 },
        whisper_model: { type: 'string', default: 'base' },
      },
    },
  },
  {
    name: 'yt_watch_status',
    description: 'Check the status, progress, and stage of an async yt_watch_video job_id.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string' },
      },
      required: ['job_id'],
    },
  },
  {
    name: 'yt_get_watch_audit',
    description:
      'Retrieve the completed video audit (facts.md, optional full audit JSON, and labeled contact sheet images) for a watched video.',
    inputSchema: {
      type: 'object',
      properties: {
        video_id_or_url: { type: 'string' },
        include_contact_sheets: { type: 'boolean', default: true },
        include_full_json: { type: 'boolean', default: false },
      },
      required: ['video_id_or_url'],
    },
  },
  {
    name: 'yt_channel_thumbnail_grid',
    description:
      'Extract up to 16 thumbnails from a YouTube channel (or list of video URLs), build labeled 4x4 contact sheet grid(s), and send the grid image(s) directly to the MCP caller for visual CTR/style analysis.',
    inputSchema: {
      type: 'object',
      properties: {
        channel_url: { type: 'string', description: 'YouTube channel URL.' },
        video_urls: { type: 'array', items: { type: 'string' }, description: 'Optional explicit list of video URLs/IDs.' },
        limit: { type: 'number', default: 16, description: 'Number of thumbnails per call (16 fills one 4x4 grid).' },
        offset: { type: 'number', default: 0, description: 'Pagination offset for fetching additional 4x4 grids.' },
      },
    },
  },
  {
    name: 'yt_get_watch_frames',
    description:
      'Send individual extracted video frames (frame-by-frame) as native MCP image blocks to the caller LLM for detailed visual analysis, with pagination and scene-cut/SFX filters.',
    inputSchema: {
      type: 'object',
      properties: {
        video_id_or_url: { type: 'string' },
        start_index: { type: 'number', default: 0 },
        limit: { type: 'number', default: 10 },
        only_scene_cuts: { type: 'boolean', default: false },
        only_sfx_frames: { type: 'boolean', default: false },
      },
      required: ['video_id_or_url'],
    },
  },
  {
    name: 'yt_save_watch_facts',
    description:
      'Store the MCP caller LLM\'s visual/narrative/hook analysis back into the JSON database and facts.md for future retrieval.',
    inputSchema: {
      type: 'object',
      properties: {
        video_id_or_url: { type: 'string' },
        llm_facts_markdown: { type: 'string' },
        structured_notes: { type: 'object' },
      },
      required: ['video_id_or_url', 'llm_facts_markdown'],
    },
  },
  {
    name: 'yt_list_audits',
    description: 'List all previously watched and cached video audits in the JSON database.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', default: 50 },
        channel: { type: 'string' },
      },
    },
  },
  {
    name: 'yt_score_video_idea',
    description:
      'Calculate a data-backed Success Probability (0-100%), Confidence, Risk Factors, and "Why" Breakdown for a proposed video topic/title based on demand, competition headroom, small-channel breakout rate, VPH velocity, and title packaging.',
    inputSchema: {
      type: 'object',
      properties: {
        topic_or_title: { type: 'string' },
        target_channel_subscribers: { type: 'number', default: 10000 },
        format: { type: 'string', enum: ['long_form', 'shorts'], default: 'long_form' },
        seed_videos: { type: 'array', items: { type: 'object' }, description: 'Optional pre-fetched video stats array for offline/custom scoring.' },
      },
      required: ['topic_or_title'],
    },
  },
  {
    name: 'yt_consistent_outlier_channels',
    description:
      'Find channels in a niche that CONSISTENTLY produce 2x+ outlier videos (not one-hit wonders) by baselining each channel\'s recent catalog in parallel.',
    inputSchema: {
      type: 'object',
      properties: {
        keyword: { type: 'string' },
        limit: { type: 'number', default: 15 },
        min_outlier_score: { type: 'number', default: 2.0 },
        min_outliers_per_channel: { type: 'number', default: 2 },
      },
      required: ['keyword'],
    },
  },
  {
    name: 'yt_niche_deep_research',
    description:
      'One-call smart niche orchestrator: runs deep keyword expansion, outlier detection, VPH ranking, Shorts vs Long-form mix, small-channel breakout stats, and persists a niche snapshot to db.json.',
    inputSchema: {
      type: 'object',
      properties: {
        niche: { type: 'string' },
        format: { type: 'string', enum: ['all', 'long_form', 'shorts'], default: 'all' },
      },
      required: ['niche'],
    },
  },
  {
    name: 'yt_retention_and_monetization',
    description:
      'Extract YouTube Most Replayed retention heatmap peaks/valleys, free SponsorBlock segments, and description affiliate/funnel links.',
    inputSchema: {
      type: 'object',
      properties: {
        video_url: { type: 'string' },
      },
      required: ['video_url'],
    },
  },
  {
    name: 'yt_compare_watch_audits',
    description:
      'Compare 2+ watched video audits side-by-side to extract an exact Editing & Pacing Blueprint (cuts/min, avg shot length, SFX/min, RMS dBFS, pitch variance, WPM).',
    inputSchema: {
      type: 'object',
      properties: {
        video_ids: { type: 'array', items: { type: 'string' } },
      },
      required: ['video_ids'],
    },
  },
  {
    name: 'yt_watchlist_manage',
    description: 'Add, remove, or list competitor channels in the persistent JSON watchlist.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'remove', 'list'] },
        channel_url: { type: 'string' },
        label: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'yt_watchlist_check',
    description: 'Scan all watchlisted competitor channels in parallel and report only new uploads and top VPH videos since the last check.',
    inputSchema: {
      type: 'object',
      properties: {
        limit_per_channel: { type: 'number', default: 10 },
      },
    },
  },
  {
    name: 'yt_system_resources',
    description: 'Inspect current CPU, RAM, load average, and dynamic parallelism limits.',
    inputSchema: { type: 'object', properties: {} },
  },
];

export async function executeMcpTool(name, args = {}) {
  switch (name) {
    case 'yt_parallel_search':
      return formatJsonContent(await parallelSearch(args));
    case 'yt_keyword_research':
      return formatJsonContent(await keywordResearch(args));
    case 'yt_find_outliers':
      return formatJsonContent(await findOutliers(args));
    case 'yt_video_stats':
      return formatJsonContent(await getVideoStats(args.video_url, { useCache: args.use_cache ?? true }));
    case 'yt_channel_audit':
      return formatJsonContent(await channelAudit(args));
    case 'yt_compare_competitors':
      return formatJsonContent(await compareCompetitors(args));
    case 'yt_seo_audit':
      return formatJsonContent(await seoAudit(args));
    case 'yt_comment_insights':
      return formatJsonContent(await commentInsights(args));
    case 'yt_get_transcript':
      return formatJsonContent(await getTranscript(args));
    case 'yt_get_thumbnails': {
      const res = await getThumbnails(args);
      const { image_base64, mime_type, ...meta } = res;
      return {
        content: [
          { type: 'text', text: JSON.stringify(meta, null, 2) },
          { type: 'image', data: image_base64, mimeType: mime_type },
        ],
      };
    }
    case 'yt_watch_video':
      return formatJsonContent(await watchVideo(args));
    case 'yt_watch_status':
      return formatJsonContent(getWatchStatus(args));
    case 'yt_get_watch_audit': {
      const res = getWatchAudit(args);
      if (!res.found) return formatJsonContent(res);
      const content = [
        { type: 'text', text: res.facts_md || JSON.stringify(res.audit, null, 2) },
      ];
      if (res.full_audit_json) {
        content.push({ type: 'text', text: JSON.stringify(res.full_audit_json, null, 2) });
      }
      for (const img of res.contact_sheets_images || []) {
        content.push({ type: 'image', data: img.base64, mimeType: img.mime_type });
      }
      return { content };
    }
    case 'yt_channel_thumbnail_grid': {
      const res = await getChannelThumbnailGrid(args);
      const { grid_images, ...meta } = res;
      const content = [
        { type: 'text', text: JSON.stringify(meta, null, 2) },
      ];
      for (const g of grid_images || []) {
        content.push({ type: 'image', data: g.base64, mimeType: g.mime_type });
      }
      return { content };
    }
    case 'yt_get_watch_frames': {
      const res = getWatchFrames(args);
      if (!res.found) return formatJsonContent(res);
      const { frames, ...summary } = res;
      const content = [
        { type: 'text', text: JSON.stringify({ ...summary, frame_metadata: frames.map((f) => f.meta) }, null, 2) },
      ];
      for (const f of frames) {
        content.push({ type: 'image', data: f.base64, mimeType: f.mime_type });
      }
      return { content };
    }
    case 'yt_save_watch_facts':
      return formatJsonContent(saveWatchFacts(args));
    case 'yt_list_audits':
      return formatJsonContent(listAudits(args));
    case 'yt_score_video_idea':
      return formatJsonContent(await scoreVideoIdea(args));
    case 'yt_consistent_outlier_channels':
      return formatJsonContent(await consistentOutlierChannels(args));
    case 'yt_niche_deep_research':
      return formatJsonContent(await nicheDeepResearch(args));
    case 'yt_retention_and_monetization':
      return formatJsonContent(await retentionAndMonetization(args));
    case 'yt_compare_watch_audits':
      return formatJsonContent(compareWatchAudits(args));
    case 'yt_watchlist_manage':
      return formatJsonContent(watchlistManage(args));
    case 'yt_watchlist_check':
      return formatJsonContent(await watchlistCheck(args));
    case 'yt_system_resources':
      return formatJsonContent({
        resources: getResourceSnapshot(),
        dynamic_concurrency: {
          network: getDynamicConcurrency('network'),
          cpu: getDynamicConcurrency('cpu'),
          heavy_video: getDynamicConcurrency('heavy_video'),
        },
      });
    default:
      throw new Error(`Unknown MCP tool: ${name}`);
  }
}

function formatJsonContent(data) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
  };
}

export const MCP_PROMPTS = [
  {
    name: 'niche_finder_playbook',
    description: 'Step-by-step workflow to discover high-opportunity niches, consistent outlier channels, and score topic success probability.',
    arguments: [{ name: 'niche', description: 'Target niche or topic', required: true }],
  },
  {
    name: 'idea_probability_pitch',
    description: 'Evaluate 3-5 video ideas using yt_score_video_idea and justify each with probability %, demand, competition, and risks.',
    arguments: [
      { name: 'topic', description: 'Seed topic', required: true },
      { name: 'channel_subs', description: 'Target channel subscriber count', required: false },
    ],
  },
  {
    name: 'outlier_video_teardown',
    description: 'Full retention, visual contact sheet, SFX, pitch/volume, and editing blueprint teardown of a winning video.',
    arguments: [{ name: 'video_url', description: 'YouTube video URL', required: true }],
  },
];

export function getMcpPrompt(name, args = {}) {
  if (name === 'niche_finder_playbook') {
    return {
      description: 'Niche Finder Playbook',
      messages: [{
        role: 'user',
        content: {
          type: 'text',
          text: `Run a complete niche discovery for "${args.niche || 'your niche'}": 1) Call yt_niche_deep_research, 2) Call yt_consistent_outlier_channels, 3) Mine viewer questions with yt_comment_insights on the top 2 outliers, 4) Score 3 specific video ideas with yt_score_video_idea and explain why each will or won't perform.`,
        },
      }],
    };
  }
  if (name === 'idea_probability_pitch') {
    return {
      description: 'Idea Probability Pitch',
      messages: [{
        role: 'user',
        content: {
          type: 'text',
          text: `Generate 5 video angles around "${args.topic || ''}" for a channel with ${args.channel_subs || 10000} subscribers. Call yt_score_video_idea on each angle and rank them by success_probability_pct with full why_breakdown and risk_factors.`,
        },
      }],
    };
  }
  if (name === 'outlier_video_teardown') {
    return {
      description: 'Outlier Video Teardown',
      messages: [{
        role: 'user',
        content: {
          type: 'text',
          text: `Teardown ${args.video_url || ''}: 1) Call yt_watch_video and poll yt_watch_status, 2) Call yt_retention_and_monetization for replay peaks & sponsors, 3) Call yt_get_watch_audit for facts.md and 4x4 contact sheets, 4) Save your hook & pacing findings via yt_save_watch_facts.`,
        },
      }],
    };
  }
  throw new Error(`Unknown prompt: ${name}`);
}

export function listMcpResources() {
  const resources = [
    {
      uri: 'mcp://youtube-research/playbook',
      name: 'Creator Research Playbook (PLAYBOOK.md)',
      mimeType: 'text/markdown',
    },
    {
      uri: 'mcp://youtube-research/db',
      name: 'Persistent JSON Database (audits, watchlist, niche snapshots)',
      mimeType: 'application/json',
    },
  ];
  for (const a of store.listAudits({ limit: 30 })) {
    resources.push({
      uri: `mcp://youtube-research/audits/${a.video_id}/facts`,
      name: `Watch Audit facts.md: ${a.title || a.video_id}`,
      mimeType: 'text/markdown',
    });
  }
  return resources;
}

export function readMcpResource(uri) {
  if (uri === 'mcp://youtube-research/playbook') {
    const p = path.join(CONFIG.ROOT_DIR, 'PLAYBOOK.md');
    return { contents: [{ uri, mimeType: 'text/markdown', text: fs.readFileSync(p, 'utf8') }] };
  }
  if (uri === 'mcp://youtube-research/db') {
    const p = path.join(CONFIG.DATA_DIR, 'db.json');
    return { contents: [{ uri, mimeType: 'application/json', text: fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '{}' }] };
  }
  const m = uri.match(/^mcp:\/\/youtube-research\/audits\/([^/]+)\/facts$/);
  if (m) {
    const audit = store.getAudit(m[1]);
    if (audit && audit.facts_path && fs.existsSync(audit.facts_path)) {
      return { contents: [{ uri, mimeType: 'text/markdown', text: fs.readFileSync(audit.facts_path, 'utf8') }] };
    }
  }
  throw new Error(`Resource not found: ${uri}`);
}
