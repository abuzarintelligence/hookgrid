import fs from 'fs';
import path from 'path';
import { CONFIG, ensureDataDirs } from '../config.js';

const DB_PATH = path.join(CONFIG.DATA_DIR, 'db.json');

const DEFAULT_DB = {
  version: 2,
  audits: {},          // video_id -> audit summary & file paths
  jobs: {},            // job_id -> async watcher job state
  cache: {},           // cache_key -> { expires_at, data }
  watchlist: {},       // channel_url -> { channel_url, label, added_at, last_checked, seen_video_ids, last_vph_map }
  niche_snapshots: {}, // niche_key -> saved niche research snapshots
};

class JsonStore {
  constructor() {
    ensureDataDirs();
    this.db = this._load();
  }

  _load() {
    try {
      if (fs.existsSync(DB_PATH)) {
        const raw = fs.readFileSync(DB_PATH, 'utf8');
        const parsed = JSON.parse(raw);
        return {
          version: parsed.version || 2,
          audits: parsed.audits || {},
          jobs: parsed.jobs || {},
          cache: parsed.cache || {},
          watchlist: parsed.watchlist || {},
          niche_snapshots: parsed.niche_snapshots || {},
        };
      }
    } catch {
      // Fall back to fresh DB if corrupted
    }
    return structuredClone(DEFAULT_DB);
  }

  _save() {
    ensureDataDirs();
    const tmpPath = `${DB_PATH}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.db, null, 2), 'utf8');
    fs.renameSync(tmpPath, DB_PATH);
  }

  // --- Audits (preventing re-watching the same video) ---
  getAudit(videoId) {
    return this.db.audits[videoId] || null;
  }

  saveAudit(videoId, auditRecord) {
    this.db.audits[videoId] = {
      ...auditRecord,
      video_id: videoId,
      updated_at: new Date().toISOString(),
    };
    this._save();
    return this.db.audits[videoId];
  }

  listAudits({ limit = 50, channel = null } = {}) {
    let items = Object.values(this.db.audits);
    if (channel) {
      const q = channel.toLowerCase();
      items = items.filter((a) => (a.channel || '').toLowerCase().includes(q));
    }
    items.sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''));
    return items.slice(0, limit);
  }

  deleteAudit(videoId) {
    if (this.db.audits[videoId]) {
      delete this.db.audits[videoId];
      this._save();
      return true;
    }
    return false;
  }

  // --- Competitor Watchlist ---
  upsertWatchlistChannel(channelUrl, data) {
    const existing = this.db.watchlist[channelUrl] || {};
    this.db.watchlist[channelUrl] = {
      ...existing,
      ...data,
      channel_url: channelUrl,
      updated_at: new Date().toISOString(),
    };
    this._save();
    return this.db.watchlist[channelUrl];
  }

  removeWatchlistChannel(channelUrl) {
    if (this.db.watchlist[channelUrl]) {
      delete this.db.watchlist[channelUrl];
      this._save();
      return true;
    }
    return false;
  }

  listWatchlist() {
    return Object.values(this.db.watchlist);
  }

  // --- Niche Snapshots ---
  saveNicheSnapshot(nicheKey, snapshot) {
    this.db.niche_snapshots[nicheKey.toLowerCase()] = {
      ...snapshot,
      niche_key: nicheKey.toLowerCase(),
      saved_at: new Date().toISOString(),
    };
    this._save();
    return this.db.niche_snapshots[nicheKey.toLowerCase()];
  }

  listNicheSnapshots() {
    return Object.values(this.db.niche_snapshots);
  }

  // --- Async Watcher Jobs ---
  createJob(job) {
    this.db.jobs[job.job_id] = {
      ...job,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    this._save();
    return this.db.jobs[job.job_id];
  }

  updateJob(jobId, patch) {
    if (!this.db.jobs[jobId]) return null;
    this.db.jobs[jobId] = {
      ...this.db.jobs[jobId],
      ...patch,
      updated_at: new Date().toISOString(),
    };
    this._save();
    return this.db.jobs[jobId];
  }

  getJob(jobId) {
    return this.db.jobs[jobId] || null;
  }

  listJobs(limit = 30) {
    return Object.values(this.db.jobs)
      .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''))
      .slice(0, limit);
  }

  // --- Research Cache ---
  getCache(key) {
    const entry = this.db.cache[key];
    if (!entry) return null;
    if (entry.expires_at && Date.now() > entry.expires_at) {
      delete this.db.cache[key];
      this._save();
      return null;
    }
    return entry.data;
  }

  setCache(key, data, ttlMs = CONFIG.CACHE_TTL_MS) {
    this.db.cache[key] = {
      expires_at: Date.now() + ttlMs,
      cached_at: new Date().toISOString(),
      data,
    };
    this._save();
  }
}

export const store = new JsonStore();
