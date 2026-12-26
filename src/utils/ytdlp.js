import { execFile } from 'child_process';
import { promisify } from 'util';
import { CONFIG } from '../config.js';

const execFileAsync = promisify(execFile);

let cachedYtDlpCmd = null;

/**
 * Detects whether `yt-dlp` binary or `python3 -m yt_dlp` is available.
 */
export async function resolveYtDlp() {
  if (cachedYtDlpCmd) return cachedYtDlpCmd;
  try {
    await execFileAsync('yt-dlp', ['--version'], { timeout: 5000 });
    cachedYtDlpCmd = { bin: 'yt-dlp', prefixArgs: [] };
    return cachedYtDlpCmd;
  } catch {
    try {
      await execFileAsync(CONFIG.PYTHON_BIN, ['-m', 'yt_dlp', '--version'], { timeout: 5000 });
      cachedYtDlpCmd = { bin: CONFIG.PYTHON_BIN, prefixArgs: ['-m', 'yt_dlp'] };
      return cachedYtDlpCmd;
    } catch {
      return null;
    }
  }
}

export async function runYtDlp(args, { timeout = 90000, maxBuffer = 32 * 1024 * 1024 } = {}) {
  const cmd = await resolveYtDlp();
  if (!cmd) {
    throw new Error(
      'yt-dlp is not installed. Install it via `pip install yt-dlp` (no API key required).'
    );
  }
  const { stdout, stderr } = await execFileAsync(cmd.bin, [...cmd.prefixArgs, ...args], {
    timeout,
    maxBuffer,
  });
  return { stdout, stderr };
}

/**
 * Extracts canonical 11-char YouTube video ID from URL or raw ID.
 */
export function extractVideoId(input) {
  if (!input) return null;
  const trimmed = String(input).trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(trimmed)) return trimmed;
  try {
    const u = new URL(trimmed);
    if (u.hostname.includes('youtu.be')) {
      const id = u.pathname.replace(/^\//, '').split('/')[0];
      if (/^[A-Za-z0-9_-]{11}$/.test(id)) return id;
    }
    const v = u.searchParams.get('v');
    if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
    const shortsMatch = u.pathname.match(/\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})/);
    if (shortsMatch) return shortsMatch[1];
  } catch {
    // not a URL
  }
  return null;
}

export function normalizeVideoUrl(input) {
  const id = extractVideoId(input);
  return id ? `https://www.youtube.com/watch?v=${id}` : input;
}

/**
 * Computes VidIQ-style derived metrics from yt-dlp video metadata.
 */
export function computeVideoMetrics(meta) {
  const views = Number(meta.view_count || 0);
  const likes = Number(meta.like_count || 0);
  const comments = Number(meta.comment_count || 0);
  const subscribers = Number(meta.channel_follower_count || 0);
  const durationSec = Number(meta.duration || 0);

  let hoursSincePublish = null;
  let vph = null;
  if (meta.upload_date && /^\d{8}$/.test(meta.upload_date)) {
    const y = Number(meta.upload_date.slice(0, 4));
    const m = Number(meta.upload_date.slice(4, 6)) - 1;
    const d = Number(meta.upload_date.slice(6, 8));
    const pubMs = Date.UTC(y, m, d);
    hoursSincePublish = Math.max(1, (Date.now() - pubMs) / (1000 * 60 * 60));
    vph = Number((views / hoursSincePublish).toFixed(2));
  } else if (meta.timestamp) {
    hoursSincePublish = Math.max(1, (Date.now() - meta.timestamp * 1000) / (1000 * 60 * 60));
    vph = Number((views / hoursSincePublish).toFixed(2));
  }

  const engagementRate = views > 0 ? Number((((likes + comments) / views) * 100).toFixed(3)) : 0;
  const likeRatio = views > 0 ? Number(((likes / views) * 100).toFixed(3)) : 0;
  const viewToSubRatio = subscribers > 0 ? Number((views / subscribers).toFixed(3)) : null;

  return {
    id: meta.id,
    url: meta.webpage_url || (meta.id ? `https://www.youtube.com/watch?v=${meta.id}` : null),
    title: meta.title || null,
    channel: meta.channel || meta.uploader || null,
    channel_id: meta.channel_id || null,
    channel_url: meta.channel_url || meta.uploader_url || null,
    channel_subscribers: subscribers || null,
    upload_date: meta.upload_date || null,
    duration_sec: durationSec,
    is_short: durationSec > 0 && durationSec <= 61,
    views,
    likes,
    comments,
    vph,
    hours_since_publish: hoursSincePublish ? Math.round(hoursSincePublish) : null,
    engagement_rate_pct: engagementRate,
    like_ratio_pct: likeRatio,
    view_to_sub_ratio: viewToSubRatio,
    tags: Array.isArray(meta.tags) ? meta.tags : [],
    categories: Array.isArray(meta.categories) ? meta.categories : [],
    chapters: Array.isArray(meta.chapters) ? meta.chapters : [],
    thumbnail: meta.thumbnail || null,
    description: meta.description || '',
    fps: meta.fps || null,
    resolution: meta.resolution || (meta.width && meta.height ? `${meta.width}x${meta.height}` : null),
  };
}
