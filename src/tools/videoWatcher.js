import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { CONFIG, ensureDataDirs } from '../config.js';
import { store } from '../db/jsonStore.js';
import { getDynamicConcurrency } from '../utils/resources.js';
import { extractVideoId, normalizeVideoUrl, runYtDlp } from '../utils/ytdlp.js';

const execFileAsync = promisify(execFile);

const activeWorkers = new Set();

/**
 * Starts an async Video Watcher job and immediately returns job_id (or cached audit).
 */
export async function watchVideo({
  video_url = null,
  local_video_path = null,
  force_rewatch = false,
  frame_interval_sec = 2.0,
  whisper_model = CONFIG.WHISPER_MODEL,
}) {
  if (!video_url && !local_video_path) {
    throw new Error('Provide either video_url or local_video_path.');
  }

  ensureDataDirs();

  const videoId = local_video_path
    ? `local_${path.basename(local_video_path, path.extname(local_video_path)).replace(/[^A-Za-z0-9_-]/g, '_')}`
    : extractVideoId(video_url) || crypto.createHash('md5').update(video_url).digest('hex').slice(0, 11);

  const canonicalUrl = video_url ? normalizeVideoUrl(video_url) : '';

  // 1. Check JSON DB cache so we never re-watch the same video unnecessarily
  if (!force_rewatch) {
    const existing = store.getAudit(videoId);
    if (existing && existing.facts_path && fs.existsSync(existing.facts_path)) {
      return {
        status: 'cached',
        already_watched: true,
        video_id: videoId,
        message: 'Video already audited in JSON database. Returning cached audit (pass force_rewatch=true to re-run).',
        audit: existing,
      };
    }
  }

  const jobId = `watch_${videoId}_${crypto.randomBytes(4).toString('hex')}`;
  const job = store.createJob({
    job_id: jobId,
    video_id: videoId,
    url: canonicalUrl,
    local_video_path: local_video_path || null,
    status: 'queued',
    progress: 0,
    stage: 'queued',
    concurrency_limit: getDynamicConcurrency('heavy_video'),
    error: null,
    result: null,
  });

  // Fire and forget async background execution
  setImmediate(() => {
    runWatcherJob({
      jobId,
      videoId,
      canonicalUrl,
      localVideoPath: local_video_path,
      frameIntervalSec: frame_interval_sec,
      whisperModel: whisper_model,
    }).catch(() => {});
  });

  return {
    status: 'queued',
    already_watched: false,
    job_id: job.job_id,
    video_id: videoId,
    message: 'Video watcher job started. Poll yt_watch_status with this job_id to track progress and retrieve facts.md + contact sheets.',
  };
}

async function runWatcherJob({
  jobId,
  videoId,
  canonicalUrl,
  localVideoPath,
  frameIntervalSec,
  whisperModel,
}) {
  activeWorkers.add(jobId);
  const auditDir = path.join(CONFIG.DATA_DIR, 'audits', videoId);
  fs.mkdirSync(auditDir, { recursive: true });

  try {
    let videoPath = localVideoPath;
    let title = path.basename(localVideoPath || videoId);

    if (!videoPath) {
      store.updateJob(jobId, { status: 'running', progress: 15, stage: 'downloading_video' });
      const dlTemplate = path.join(CONFIG.DATA_DIR, 'downloads', `${videoId}.%(ext)s`);
      await runYtDlp(
        [
          '-f', 'bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/best[height<=720][ext=mp4]/best',
          '--merge-output-format', 'mp4',
          '--write-info-json',
          '-o', dlTemplate,
          '--no-warnings',
          canonicalUrl,
        ],
        { timeout: 300000 }
      );
      const dlFiles = fs.readdirSync(path.join(CONFIG.DATA_DIR, 'downloads'));
      const mp4 = dlFiles.find((f) => f.startsWith(`${videoId}.`) && !f.endsWith('.json'));
      if (!mp4) throw new Error('Downloaded video file not found.');
      videoPath = path.join(CONFIG.DATA_DIR, 'downloads', mp4);

      const infoJson = path.join(CONFIG.DATA_DIR, 'downloads', `${videoId}.info.json`);
      if (fs.existsSync(infoJson)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(infoJson, 'utf8'));
          title = parsed.title || title;
        } catch {}
      }
    }

    store.updateJob(jobId, {
      status: 'running',
      progress: 45,
      stage: 'analyzing_frames_sfx_voice_whisper',
    });

    const watcherScript = path.join(CONFIG.ROOT_DIR, 'python', 'watcher.py');
    const { stdout } = await execFileAsync(
      CONFIG.PYTHON_BIN,
      [
        watcherScript,
        '--video-id', videoId,
        '--video-path', videoPath,
        '--out-dir', auditDir,
        '--url', canonicalUrl,
        '--title', title,
        '--interval-sec', String(frameIntervalSec),
        '--whisper-model', whisperModel,
      ],
      { timeout: 600000, maxBuffer: 32 * 1024 * 1024 }
    );

    const pyResult = JSON.parse(stdout.trim().split('\n').pop());
    const auditRecord = store.saveAudit(videoId, {
      video_id: videoId,
      url: canonicalUrl,
      title,
      facts_path: pyResult.facts_path,
      audit_json_path: pyResult.audit_json_path,
      contact_sheets: pyResult.contact_sheets,
      frames_extracted: pyResult.frames_extracted,
      scene_cuts_count: pyResult.scene_cuts_count,
      sfx_events_count: pyResult.sfx_events_count,
    });

    store.updateJob(jobId, {
      status: 'completed',
      progress: 100,
      stage: 'completed',
      result: auditRecord,
    });
  } catch (err) {
    store.updateJob(jobId, {
      status: 'failed',
      progress: 100,
      stage: 'failed',
      error: err?.message || String(err),
    });
  } finally {
    activeWorkers.delete(jobId);
  }
}

export function getWatchStatus({ job_id }) {
  const job = store.getJob(job_id);
  if (!job) {
    return { found: false, job_id, message: 'Job ID not found.' };
  }
  return { found: true, ...job };
}

export function getWatchAudit({ video_id_or_url, include_contact_sheets = true, include_full_json = false }) {
  const videoId = extractVideoId(video_id_or_url) || video_id_or_url;
  const audit = store.getAudit(videoId);
  if (!audit) {
    return { found: false, video_id: videoId, message: 'No cached audit found. Run yt_watch_video first.' };
  }

  const factsMd = audit.facts_path && fs.existsSync(audit.facts_path)
    ? fs.readFileSync(audit.facts_path, 'utf8')
    : null;

  const contactSheetsBase64 = [];
  if (include_contact_sheets && Array.isArray(audit.contact_sheets)) {
    for (const p of audit.contact_sheets) {
      if (fs.existsSync(p)) {
        contactSheetsBase64.push({
          filename: path.basename(p),
          mime_type: 'image/jpeg',
          base64: fs.readFileSync(p).toString('base64'),
        });
      }
    }
  }

  let fullJson = null;
  if (include_full_json && audit.audit_json_path && fs.existsSync(audit.audit_json_path)) {
    fullJson = JSON.parse(fs.readFileSync(audit.audit_json_path, 'utf8'));
  }

  return {
    found: true,
    audit,
    facts_md: factsMd,
    contact_sheets_images: contactSheetsBase64,
    full_audit_json: fullJson,
  };
}

export function listAudits({ limit = 50, channel = null } = {}) {
  return {
    total: store.listAudits({ limit: 1000 }).length,
    audits: store.listAudits({ limit, channel }),
  };
}

export function getWatchFrames({
  video_id_or_url,
  start_index = 0,
  limit = 10,
  only_scene_cuts = false,
  only_sfx_frames = false,
}) {
  const videoId = extractVideoId(video_id_or_url) || video_id_or_url;
  const audit = store.getAudit(videoId);
  if (!audit || !audit.audit_json_path || !fs.existsSync(audit.audit_json_path)) {
    return { found: false, video_id: videoId, message: 'No watched audit found. Run yt_watch_video first.' };
  }

  const full = JSON.parse(fs.readFileSync(audit.audit_json_path, 'utf8'));
  let frames = full.visual_analysis?.frames_sample || [];
  if (only_scene_cuts) frames = frames.filter((f) => f.is_scene_cut);
  if (only_sfx_frames) frames = frames.filter((f) => Array.isArray(f.sfx_badges) && f.sfx_badges.length > 0);

  const totalMatching = frames.length;
  const sliced = frames.slice(start_index, start_index + limit);
  const framesDir = path.join(CONFIG.DATA_DIR, 'audits', videoId, 'frames');

  const images = [];
  for (const f of sliced) {
    const fname = `frame_${String(f.sample_idx + 1).padStart(5, '0')}.jpg`;
    const fpath = path.join(framesDir, fname);
    if (fs.existsSync(fpath)) {
      images.push({
        meta: f,
        filename: fname,
        mime_type: 'image/jpeg',
        base64: fs.readFileSync(fpath).toString('base64'),
      });
    }
  }

  return {
    found: true,
    video_id: videoId,
    total_matching_frames: totalMatching,
    start_index,
    returned_count: images.length,
    has_more: start_index + images.length < totalMatching,
    frames: images,
  };
}

export function saveWatchFacts({
  video_id_or_url,
  llm_facts_markdown,
  structured_notes = null,
}) {
  const videoId = extractVideoId(video_id_or_url) || video_id_or_url;
  const audit = store.getAudit(videoId);
  if (!audit) {
    return { found: false, video_id: videoId, message: 'No watched audit found. Run yt_watch_video first.' };
  }

  const auditDir = path.join(CONFIG.DATA_DIR, 'audits', videoId);
  fs.mkdirSync(auditDir, { recursive: true });
  const llmFactsPath = path.join(auditDir, 'llm_facts.md');
  fs.writeFileSync(llmFactsPath, llm_facts_markdown, 'utf8');

  // Append caller LLM insights to facts.md if not already appended
  if (audit.facts_path && fs.existsSync(audit.facts_path)) {
    const existingFacts = fs.readFileSync(audit.facts_path, 'utf8');
    const marker = '## 5. Caller LLM Visual & Narrative Analysis';
    const baseFacts = existingFacts.includes(marker)
      ? existingFacts.slice(0, existingFacts.indexOf(marker)).trimEnd()
      : existingFacts.trimEnd();
    fs.writeFileSync(
      audit.facts_path,
      `${baseFacts}\n\n${marker}\n\n${llm_facts_markdown}\n`,
      'utf8'
    );
  }

  const updated = store.saveAudit(videoId, {
    ...audit,
    llm_facts_path: llmFactsPath,
    llm_structured_notes: structured_notes,
    llm_analyzed_at: new Date().toISOString(),
  });

  return {
    found: true,
    saved: true,
    video_id: videoId,
    llm_facts_path: llmFactsPath,
    facts_path: updated.facts_path,
  };
}
