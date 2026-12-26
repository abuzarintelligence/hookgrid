import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.resolve(__dirname, '..');

// Zero-dependency .env loader so server runs even without node_modules/dotenv
export function loadEnvFile(envPath = path.join(ROOT_DIR, '.env')) {
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

loadEnvFile();

export const CONFIG = {
  ROOT_DIR,
  PORT: parseInt(process.env.MCP_PORT || process.env.PORT || '3456', 10),
  HOST: process.env.MCP_HOST || '127.0.0.1',
  NGROK_AUTHTOKEN: process.env.NGROK_AUTHTOKEN || process.env.NGROK_AUTH_TOKEN || '',
  NGROK_DOMAIN: (process.env.NGROK_DOMAIN || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, ''),
  DATA_DIR: path.resolve(ROOT_DIR, process.env.DATA_DIR || './data'),
  PYTHON_BIN: process.env.PYTHON_BIN || 'python3',
  WHISPER_MODEL: process.env.WHISPER_MODEL || 'base',
  MAX_WORKERS_OVERRIDE: process.env.MAX_WORKERS ? parseInt(process.env.MAX_WORKERS, 10) : null,
  CACHE_TTL_MS: parseInt(process.env.CACHE_TTL_MS || String(6 * 60 * 60 * 1000), 10), // 6 hours
};

export function ensureDataDirs() {
  const dirs = [
    CONFIG.DATA_DIR,
    path.join(CONFIG.DATA_DIR, 'audits'),
    path.join(CONFIG.DATA_DIR, 'downloads'),
    path.join(CONFIG.DATA_DIR, 'thumbnails'),
  ];
  for (const d of dirs) {
    fs.mkdirSync(d, { recursive: true });
  }
}
