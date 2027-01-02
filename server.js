const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const app = express();
const PORT = process.env.PORT || 7860;
const TMP_DIR = path.join(os.tmpdir(), 'novadm_ios');
const PUBLIC_DIR = fs.existsSync(path.join(__dirname, 'public'))
  ? path.join(__dirname, 'public')
  : path.join(__dirname, 'Public');

const MAX_JOBS = 30;
const JOB_TTL_MS = 20 * 60 * 1000; // 20 minutos en disco temporal
const MAX_TMP_BYTES = 450 * 1024 * 1024; // ~450 MB limite seguro para Render Free

if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR, { recursive: true });

app.set('trust proxy', 1);
app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.use(express.static(PUBLIC_DIR));

// Estado de herramientas del servidor
const toolStatus = {
  ytdlp: false,
  aria2c: false,
  ffmpeg: false,
  ytdlpVersion: ''
};

function checkCommand(cmd, args = ['--version']) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 15000 }, (err, stdout) => {
      if (err) return resolve({ ok: false, output: '' });
      resolve({ ok: true, output: (stdout || '').split('\n')[0].trim() });
    });
  });
}

async function detectTools() {
  const [yt, aria, ff] = await Promise.all([
    checkCommand('yt-dlp', ['--version']),
    checkCommand('aria2c', ['--version']),
    checkCommand('ffmpeg', ['-version'])
  ]);
  toolStatus.ytdlp = yt.ok;
  toolStatus.ytdlpVersion = yt.output;
  toolStatus.aria2c = aria.ok;
  toolStatus.ffmpeg = ff.ok;
  console.log('[NovaDM] Herramientas detectadas:', toolStatus);
}
detectTools();

// Limpia nombres de archivo para iOS Safari y Archivos
function sanitizeFilename(name, fallback = 'NovaDM_Archivo') {
  const cleaned = String(name || '')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 75)
    .replace(/[. ]+$/g, '');
  return cleaned || fallback;
}

function asciiFallbackName(filename) {
  const raw = String(filename || '');
  const ext = path.extname(raw);
  const base = ext ? raw.slice(0, -ext.length) : raw;
  const safeBase = base
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9 _-]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 55) || 'NovaDM_Archivo';
  return `${safeBase}${ext}`;
}

// Extrae la primera URL valida desde texto compartido por apps de iOS
function extractUrl(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const match = raw.trim().match(/https?:\/\/[^\s<>"']+/i);
  if (!match) return '';
  return match[0].replace(/[),.;]+$/, '');
}

// Proteccion basica contra SSRF (bloquea IPs locales / privadas)
function isSafeHttpUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host.endsWith('.local') ||
      host.startsWith('127.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

const MEDIA_PLATFORM_REGEX =
  /(youtube\.com|youtu\.be|music\.youtube\.com|tiktok\.com|instagram\.com|facebook\.com|fb\.watch|twitter\.com|x\.com|vimeo\.com|twitch\.tv|reddit\.com|redd\.it|soundcloud\.com|dailymotion\.com|pinterest\.|threads\.net|bilibili\.com|rumble\.com|kick\.com)/i;

function getCategoryFromExt(ext, mime = '') {
  const e = (ext || '').toLowerCase().replace(/^\./, '');
  const m = (mime || '').toLowerCase();
  if (['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', '3gp'].includes(e) || m.startsWith('video/')) {
    return 'video';
  }
  if (['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'opus'].includes(e) || m.startsWith('audio/')) {
    return 'audio';
  }
  if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz'].includes(e) || /zip|rar|tar|7z|compressed/.test(m)) {
    return 'compressed';
  }
  if (['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'csv', 'epub'].includes(e) || m.includes('pdf')) {
    return 'document';
  }
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'svg', 'bmp'].includes(e) || m.startsWith('image/')) {
    return 'image';
  }
  return 'other';
}

function getMimeFromExt(ext) {
  const map = {
    '.mp4': 'video/mp4',
    '.mov': 'video/quicktime',
    '.m4v': 'video/x-m4v',
    '.webm': 'video/webm',
    '.mp3': 'audio/mpeg',
    '.m4a': 'audio/mp4',
    '.wav': 'audio/wav',
    '.ogg': 'audio/ogg',
    '.flac': 'audio/flac',
    '.pdf': 'application/pdf',
    '.zip': 'application/zip',
    '.rar': 'application/vnd.rar',
    '.7z': 'application/x-7z-compressed',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.txt': 'text/plain; charset=utf-8'
  };
  return map[(ext || '').toLowerCase()] || 'application/octet-stream';
}

function getExtFromMime(mime) {
  const m = (mime || '').split(';')[0].trim().toLowerCase();
  const map = {
    'video/mp4': '.mp4',
    'video/quicktime': '.mov',
    'video/webm': '.webm',
    'audio/mpeg': '.mp3',
    'audio/mp4': '.m4a',
    'audio/aac': '.aac',
    'audio/wav': '.wav',
    'application/pdf': '.pdf',
    'application/zip': '.zip',
    'application/x-zip-compressed': '.zip',
    'application/vnd.rar': '.rar',
    'application/x-7z-compressed': '.7z',
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/gif': '.gif'
  };
  return map[m] || '';
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(val >= 100 || idx === 0 ? 0 : 1)} ${units[idx]}`;
}

function parseFilenameFromDisposition(header) {
  if (!header) return '';
  const utf8Match = header.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
  if (utf8Match) {
    try {
      return decodeURIComponent(utf8Match[1].replace(/["']/g, ''));
    } catch {}
  }
  const basicMatch = header.match(/filename\s*=\s*"?([^";]+)"?/i);
  return basicMatch ? basicMatch[1].trim() : '';
}

// Detecta si la URL es un archivo directo (ZIP, PDF, MP4, etc.) o una plataforma multimedia (yt-dlp)
async function classifyUrl(url, requestedQuality = '720') {
  if (requestedQuality === 'direct') {
    const probe = await probeDirectUrl(url);
    return { mode: 'direct', ...probe };
  }

  if (MEDIA_PLATFORM_REGEX.test(url)) {
    return { mode: 'ytdlp' };
  }

  const probe = await probeDirectUrl(url);
  if (probe.isDirect) {
    return { mode: 'direct', ...probe };
  }

  return { mode: 'ytdlp' };
}

async function probeDirectUrl(url) {
  try {
    const res = await fetch(url, {
      method: 'HEAD',
      redirect: 'follow',
      signal: AbortSignal.timeout(6000),
      headers: {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_7 like Mac OS X) AppleWebKit/605.1.15'
      }
    });

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const contentLength = parseInt(res.headers.get('content-length') || '0', 10) || 0;
    const disposition = res.headers.get('content-disposition') || '';
    const finalUrl = res.url || url;

    const isHtml =
      contentType.startsWith('text/html') ||
      contentType.startsWith('application/xhtml') ||
      !contentType;

    let rawName = parseFilenameFromDisposition(disposition);
    if (!rawName) {
      try {
        const u = new URL(finalUrl);
        rawName = decodeURIComponent(path.basename(u.pathname || ''));
      } catch {}
    }

    let ext = path.extname(rawName);
    if (!ext) ext = getExtFromMime(contentType);
    const base = sanitizeFilename(ext ? rawName.slice(0, -ext.length) : rawName, 'Archivo_NovaDM');
    const filename = `${base}${ext}`;

    return {
      isDirect: res.ok && !isHtml,
      filename,
      title: base,
      ext,
      contentType: contentType.split(';')[0] || getMimeFromExt(ext),
      totalBytes: contentLength,
      category: getCategoryFromExt(ext, contentType),
      finalUrl
    };
  } catch {
    return { isDirect: false, filename: '', title: '', ext: '', contentType: '', totalBytes: 0, category: 'other' };
  }
}

// ==================== GESTOR DE JOBS EN VIVO ====================
const jobs = new Map();
const jobStreams = new Map(); // jobId -> Set<res>
const jobProcesses = new Map(); // jobId -> { kill: fn }

function publicJobView(job) {
  return {
    id: job.id,
    url: job.url,
    quality: job.quality,
    mode: job.mode,
    title: job.title,
    filename: job.filename,
    category: job.category,
    status: job.status,
    stageText: job.stageText,
    percent: job.percent,
    speed: job.speed,
    eta: job.eta,
    downloadedBytes: job.downloadedBytes,
    totalBytes: job.totalBytes,
    fileSize: job.fileSize,
    connections: job.connections,
    mimeType: job.mimeType,
    thumbnail: job.thumbnail,
    uploader: job.uploader,
    duration: job.duration,
    extractor: job.extractor,
    source: job.source,
    error: job.error,
    downloadUrl: job.status === 'ready' ? `/api/jobs/${job.id}/file` : null,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt
  };
}

function emitJobUpdate(job) {
  job.updatedAt = Date.now();
  const clients = jobStreams.get(job.id);
  if (!clients || clients.size === 0) return;
  const payload = `data: ${JSON.stringify(publicJobView(job))}\n\n`;
  for (const res of clients) {
    try {
      res.write(payload);
    } catch {}
  }
}

function cleanupOldJobs() {
  const now = Date.now();
  // Eliminar por antiguedad
  for (const [id, job] of jobs.entries()) {
    const isRunning = ['analyzing', 'downloading', 'merging'].includes(job.status);
    if (!isRunning && now - job.updatedAt > JOB_TTL_MS) {
      if (job.filePath && fs.existsSync(job.filePath)) {
        fs.unlink(job.filePath, () => {});
      }
      jobs.delete(id);
    }
  }

  // Limite de cantidad
  while (jobs.size > MAX_JOBS) {
    const oldestKey = jobs.keys().next().value;
    const oldest = jobs.get(oldestKey);
    if (oldest && ['analyzing', 'downloading', 'merging'].includes(oldest.status)) break;
    if (oldest?.filePath && fs.existsSync(oldest.filePath)) {
      fs.unlink(oldest.filePath, () => {});
    }
    jobs.delete(oldestKey);
  }

  // Limite de espacio en disco temporal
  try {
    const files = fs
      .readdirSync(TMP_DIR)
      .filter((name) => name !== 'yt_cookies.txt' && name !== 'ig_cookies.txt')
      .map((name) => {
        const full = path.join(TMP_DIR, name);
        const stat = fs.statSync(full);
        return { full, size: stat.size, mtimeMs: stat.mtimeMs };
      })
      .sort((a, b) => a.mtimeMs - b.mtimeMs);

    let totalSize = files.reduce((acc, f) => acc + f.size, 0);
    for (const f of files) {
      if (totalSize <= MAX_TMP_BYTES) break;
      const inUse = Array.from(jobs.values()).some(
        (j) => j.filePath === f.full && ['analyzing', 'downloading', 'merging'].includes(j.status)
      );
      if (!inUse) {
        fs.unlinkSync(f.full);
        totalSize -= f.size;
      }
    }
  } catch {}
}

setInterval(cleanupOldJobs, 2 * 60 * 1000).unref();

// Lee un secreto desde variable de entorno o /run/secrets/<NAME> (Hugging Face Spaces / Docker)
function readSecretValue(name) {
  if (process.env[name] && process.env[name].trim()) {
    return process.env[name].trim();
  }
  const secretPath = `/run/secrets/${name}`;
  try {
    if (fs.existsSync(secretPath)) {
      const val = fs.readFileSync(secretPath, 'utf8').trim();
      if (val) return val;
    }
  } catch {}
  return '';
}

function normalizeCookiesContent(raw, isBase64 = false) {
  if (!raw) return '';
  let text = raw.trim();
  if (isBase64) {
    try {
      text = Buffer.from(text, 'base64').toString('utf8').trim();
    } catch {
      return '';
    }
  } else if (text.includes('\\n') && !text.includes('\n')) {
    text = text.replace(/\\n/g, '\n');
  }
  return text.length > 20 ? text : '';
}

const cookieSourceHashes = new Map();

function readRawCookiesSource(targetUrl = '') {
  const isInstagram = /instagram\.com/i.test(targetUrl);

  // 1. Si es Instagram y hay secreto dedicado de Instagram, priorizarlo
  if (isInstagram) {
    const igB64 = normalizeCookiesContent(readSecretValue('INSTAGRAM_COOKIES_B64'), true);
    const igRaw = normalizeCookiesContent(readSecretValue('INSTAGRAM_COOKIES'), false);
    const igVal = igB64 || igRaw;
    if (igVal) return igVal;
  }

  // 2. Archivos montados en disco (Render / Docker local / HF /run/secrets)
  const fileCandidates = [
    process.env.YTDLP_COOKIES_PATH,
    '/etc/secrets/cookies.txt',
    '/run/secrets/cookies.txt',
    path.join(__dirname, 'cookies.txt')
  ].filter(Boolean);

  for (const src of fileCandidates) {
    try {
      if (fs.existsSync(src) && fs.statSync(src).size > 20) {
        return fs.readFileSync(src, 'utf8');
      }
    } catch {}
  }

  // 3. Variables / Secrets de Hugging Face o Render (combinadas o de YouTube)
  const envCandidates = [
    { val: readSecretValue('COOKIES_TXT_B64'), b64: true },
    { val: readSecretValue('YOUTUBE_COOKIES_B64'), b64: true },
    { val: readSecretValue('COOKIES_TXT'), b64: false },
    { val: readSecretValue('YOUTUBE_COOKIES'), b64: false }
  ];

  for (const c of envCandidates) {
    const text = normalizeCookiesContent(c.val, c.b64);
    if (text) return text;
  }

  return '';
}

// Verificacion de solo lectura para /api/health (NUNCA sobrescribe cookies rotadas en /tmp)
function hasCookiesConfigured(targetUrl = '') {
  const raw = readRawCookiesSource(targetUrl);
  if (!raw) return false;
  if (/instagram\.com/i.test(targetUrl)) return /instagram\.com/i.test(raw);
  if (/youtube\.com|youtu\.be/i.test(targetUrl)) return /youtube\.com/i.test(raw);
  return true;
}

// Prepara copia escribible SOLO UNA VEZ (o si cambia el secreto fuente) para NO dañar
// la rotacion automatica de tokens de sesion (__Secure-1PSIDTS) de YouTube
function getWritableCookiesPath(targetUrl = '') {
  const isInstagram = /instagram\.com/i.test(targetUrl);
  const key = isInstagram ? 'ig' : 'yt';
  const writableTarget = path.join(TMP_DIR, isInstagram ? 'ig_cookies.txt' : 'yt_cookies.txt');

  const raw = readRawCookiesSource(targetUrl);
  if (!raw) return null;

  const hash = crypto.createHash('sha256').update(raw).digest('hex');
  const alreadyExists = fs.existsSync(writableTarget) && fs.statSync(writableTarget).size > 20;

  if (!alreadyExists || cookieSourceHashes.get(key) !== hash) {
    try {
      fs.writeFileSync(writableTarget, raw, 'utf8');
      cookieSourceHashes.set(key, hash);
    } catch {
      return null;
    }
  }

  return writableTarget;
}

function getProxyUrl() {
  return readSecretValue('PROXY_URL');
}

function getRapidApiConfig() {
  const key = readSecretValue('RAPIDAPI_KEY');
  const host = readSecretValue('RAPIDAPI_HOST') || 'social-download-all-in-one.p.rapidapi.com';
  const endpoint = readSecretValue('RAPIDAPI_ENDPOINT') || '/v1/social/autolink';
  const ytHost = readSecretValue('RAPIDAPI_YT_HOST') || 'youtube-info-download-api.p.rapidapi.com';
  return { key, host, endpoint, ytHost };
}

function isYoutubeUrl(url) {
  return /(youtube\.com|youtu\.be|music\.youtube\.com)/i.test(url);
}

function isRapidPreferredUrl(url) {
  return /(youtube\.com|youtu\.be|music\.youtube\.com|instagram\.com)/i.test(url);
}

async function fetchRapidApiMedia(url) {
  const { key, host, endpoint } = getRapidApiConfig();
  if (!key) throw new Error('RAPIDAPI_KEY no configurada');

  const apiUrl = `https://${host}${endpoint.startsWith('/') ? endpoint : '/' + endpoint}`;
  const res = await fetch(apiUrl, {
    method: 'POST',
    signal: AbortSignal.timeout(25000),
    headers: {
      'content-type': 'application/json',
      'x-rapidapi-key': key,
      'x-rapidapi-host': host
    },
    body: JSON.stringify({ url })
  });

  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Respuesta no JSON de RapidAPI (HTTP ${res.status})`);
  }

  if (!res.ok || json.error === true) {
    throw new Error(json.message || json.error || `RapidAPI respondió HTTP ${res.status}`);
  }

  const root = json.data && typeof json.data === 'object' ? json.data : json;
  const medias = Array.isArray(root.medias) ? root.medias : Array.isArray(json.medias) ? json.medias : [];
  if (!medias.length) {
    throw new Error('RapidAPI no devolvió enlaces descargables para esta URL.');
  }

  const authorObj = root.author;
  const uploader = typeof authorObj === 'string'
    ? authorObj
    : (authorObj?.username || authorObj?.name || authorObj?.nickname || root.channel || '');

  return {
    title: sanitizeFilename(root.title || root.caption || 'NovaDM_Video'),
    thumbnail: root.thumbnail || root.picture || '',
    duration: root.duration ? String(root.duration) : '',
    uploader: String(uploader || ''),
    extractor: String(root.source || root.platform || 'RapidAPI'),
    medias
  };
}

function parseQualityHeight(item) {
  const q = String(item?.quality || item?.label || item?.format || '').toLowerCase();
  const m = q.match(/(\d{3,4})p/);
  if (m) return parseInt(m[1], 10);
  if (item?.height && Number(item.height) > 0) return Number(item.height);
  if (/\b(hd|full|1080|high)\b/.test(q)) return 720;
  if (/\b(sd|medium|normal)\b/.test(q)) return 480;
  return 0;
}

function mediaHasAudio(item) {
  if (item?.audioAvailable === false || item?.is_audio === false || item?.hasAudio === false) return false;
  const q = String(item?.quality || item?.label || '').toLowerCase();
  if (/no[_\s-]?audio|video[_\s-]?only|muted/.test(q)) return false;
  return true;
}

function pickRapidApiStreams(medias, requestedQuality = '720') {
  const valid = medias.filter((m) => m && typeof m.url === 'string' && /^https?:\/\//i.test(m.url));
  if (!valid.length) return null;

  const audios = valid.filter((m) => {
    const t = String(m.type || '').toLowerCase();
    const ext = String(m.extension || m.ext || '').toLowerCase();
    return t === 'audio' || ['mp3', 'm4a', 'aac', 'opus', 'ogg'].includes(ext);
  });

  if (requestedQuality === 'mp3') {
    const bestAudio =
      audios.find((a) => String(a.extension || a.ext || '').toLowerCase() === 'mp3') ||
      audios.find((a) => String(a.extension || a.ext || '').toLowerCase() === 'm4a') ||
      audios[0];
    if (bestAudio) return { primary: bestAudio, audio: null, extractMp3: true };
    return { primary: valid[0], audio: null, extractMp3: true };
  }

  const maxH = requestedQuality === '1080' ? 1080 : requestedQuality === '480' ? 480 : 720;
  const videos = valid.filter((m) => {
    const t = String(m.type || '').toLowerCase();
    const ext = String(m.extension || m.ext || '').toLowerCase();
    return t === 'video' || ['mp4', 'mov', 'webm', 'mkv'].includes(ext) || (!t && !audios.includes(m));
  });

  const pool = videos.length ? videos : valid;

  const scoreVideo = (m) => {
    const ext = String(m.extension || m.ext || '').toLowerCase();
    const qStr = String(m.quality || m.label || '').toLowerCase();
    const h = parseQualityHeight(m);
    const withAudio = mediaHasAudio(m);
    let score = 0;
    if (withAudio) score += 2000;
    if (ext === 'mp4') score += 500;
    if (!/watermark/.test(qStr) || /no[_\s-]?watermark/.test(qStr)) score += 300;
    if (h > 0 && h <= maxH) score += h;
    else if (h > maxH) score += Math.max(0, maxH - (h - maxH));
    else score += 360;
    return score;
  };

  const sorted = [...pool].sort((a, b) => scoreVideo(b) - scoreVideo(a));
  const best = sorted[0];

  // Si el mejor video HD no tiene audio pero hay pista de audio separada, descargar ambos y unir con ffmpeg
  if (!mediaHasAudio(best) && audios.length > 0) {
    const bestAudio =
      audios.find((a) => ['m4a', 'mp4', 'aac'].includes(String(a.extension || a.ext || '').toLowerCase())) ||
      audios[0];
    return { primary: best, audio: bestAudio, extractMp3: false };
  }

  return { primary: best, audio: null, extractMp3: false };
}

function downloadUrlToFile(url, targetPath, job) {
  return new Promise(async (resolve, reject) => {
    const dir = path.dirname(targetPath);
    const baseName = path.basename(targetPath);

    if (toolStatus.aria2c) {
      const args = [
        '-x', '16',
        '-s', '16',
        '-k', '1M',
        '--max-tries=3',
        '--retry-wait=1',
        '--file-allocation=none',
        '--summary-interval=1',
        '--allow-overwrite=true',
        '--user-agent=Mozilla/5.0 (iPhone; CPU iPhone OS 16_7 like Mac OS X) AppleWebKit/605.1.15',
        '-d', dir,
        '-o', baseName,
        url
      ];

      const proc = spawn('aria2c', args);
      jobProcesses.set(job.id, { kill: () => proc.kill('SIGKILL') });

      let stderr = '';
      const onLine = (line) => {
        const m = line.match(/(\d+(?:\.\d+)?(?:B|KiB|MiB|GiB))\/(\d+(?:\.\d+)?(?:B|KiB|MiB|GiB))\((\d+)%\).*?CN:(\d+).*?DL:([^\s\]]+)/);
        if (m) {
          job.downloadedBytes = parseSizeToBytes(m[1]);
          job.totalBytes = parseSizeToBytes(m[2]) || job.totalBytes;
          job.percent = Math.min(95, Math.max(job.percent, parseInt(m[3], 10)));
          job.connections = parseInt(m[4], 10) || 16;
          job.speed = `${m[5]}/s`;
          job.stageText = `Acelerando (${job.connections} hilos • ${job.speed})`;
          emitJobUpdate(job);
        }
      };

      proc.stdout.on('data', (d) => d.toString().split(/\r?\n/).forEach(onLine));
      proc.stderr.on('data', (d) => {
        const t = d.toString();
        stderr += t;
        t.split(/\r?\n/).forEach(onLine);
      });

      proc.on('close', (code) => {
        jobProcesses.delete(job.id);
        if (job.status === 'cancelled') return reject(new Error('Descarga cancelada'));
        if (code === 0 && fs.existsSync(targetPath) && fs.statSync(targetPath).size > 500) {
          return resolve(targetPath);
        }
        // Fallback a fetch si aria2c fallo por algun header especial
        fetchToFile(url, targetPath, job).then(resolve).catch(() => reject(new Error(`Error descargando stream: ${stderr.slice(0, 180)}`)));
      });
      return;
    }

    fetchToFile(url, targetPath, job).then(resolve).catch(reject);
  });
}

async function fetchToFile(url, targetPath, job) {
  const controller = new AbortController();
  jobProcesses.set(job.id, { kill: () => controller.abort() });
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': '*/*'
      }
    });
    if (!res.ok || !res.body) {
      let host = '';
      try { host = new URL(url).hostname; } catch {}
      throw new Error(`HTTP ${res.status} desde ${host || 'CDN'}`);
    }
    const contentLength = parseInt(res.headers.get('content-length') || '0', 10) || 0;
    if (contentLength) job.totalBytes = contentLength;

    const out = fs.createWriteStream(targetPath);
    const reader = res.body.getReader();
    let downloaded = 0;
    let lastTick = Date.now();
    let lastBytes = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      out.write(Buffer.from(value));
      downloaded += value.byteLength;
      const now = Date.now();
      if (now - lastTick >= 400) {
        const dt = (now - lastTick) / 1000;
        const bps = (downloaded - lastBytes) / Math.max(dt, 0.1);
        job.downloadedBytes = downloaded;
        job.speed = `${formatBytes(bps)}/s`;
        if (job.totalBytes > 0) {
          job.percent = Math.min(95, Math.max(job.percent, Math.round((downloaded / job.totalBytes) * 100)));
        }
        job.stageText = `Descargando (${job.speed})`;
        emitJobUpdate(job);
        lastTick = now;
        lastBytes = downloaded;
      }
    }
    await new Promise((r) => out.end(r));
    jobProcesses.delete(job.id);
    if (!fs.existsSync(targetPath) || fs.statSync(targetPath).size < 500) {
      throw new Error('Archivo descargado vacío');
    }
    return targetPath;
  } catch (err) {
    jobProcesses.delete(job.id);
    if (fs.existsSync(targetPath)) fs.unlink(targetPath, () => {});
    throw err;
  }
}

function runFfmpegArgs(args) {
  return new Promise((resolve, reject) => {
    const ff = spawn('ffmpeg', args);
    let stderr = '';
    ff.stderr.on('data', (d) => (stderr += d.toString()));
    ff.on('error', reject);
    ff.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.slice(-220) || 'Error en ffmpeg'));
    });
  });
}

function pickRapidApiCandidates(medias, requestedQuality = '720') {
  const valid = medias.filter((m) => m && typeof m.url === 'string' && /^https?:\/\//i.test(m.url));
  if (!valid.length) return [];

  const audios = valid.filter((m) => {
    const t = String(m.type || '').toLowerCase();
    const ext = String(m.extension || m.ext || '').toLowerCase();
    return t === 'audio' || ['mp3', 'm4a', 'aac', 'opus', 'ogg'].includes(ext);
  });

  if (requestedQuality === 'mp3') {
    const orderedAudios = [
      ...audios.filter((a) => String(a.extension || a.ext || '').toLowerCase() === 'mp3'),
      ...audios.filter((a) => String(a.extension || a.ext || '').toLowerCase() === 'm4a'),
      ...audios
    ];
    const unique = [...new Set([...orderedAudios, ...valid])];
    return unique.slice(0, 4).map((primary) => ({ primary, audio: null, extractMp3: true }));
  }

  const maxH = requestedQuality === '1080' ? 1080 : requestedQuality === '480' ? 480 : 720;
  const videos = valid.filter((m) => {
    const t = String(m.type || '').toLowerCase();
    const ext = String(m.extension || m.ext || '').toLowerCase();
    return t === 'video' || ['mp4', 'mov', 'webm', 'mkv'].includes(ext) || (!t && !audios.includes(m));
  });

  const pool = videos.length ? videos : valid;
  const bestAudio =
    audios.find((a) => ['m4a', 'mp4', 'aac'].includes(String(a.extension || a.ext || '').toLowerCase())) ||
    audios[0] ||
    null;

  const scoreVideo = (m) => {
    const ext = String(m.extension || m.ext || '').toLowerCase();
    const qStr = String(m.quality || m.label || '').toLowerCase();
    const h = parseQualityHeight(m);
    const withAudio = mediaHasAudio(m);
    let score = 0;
    if (withAudio) score += 2500;
    if (ext === 'mp4') score += 500;
    if (!/watermark/.test(qStr) || /no[_\s-]?watermark/.test(qStr)) score += 300;
    if (h > 0 && h <= maxH) score += h;
    else if (h > maxH) score += Math.max(0, maxH - (h - maxH));
    else score += 360;
    return score;
  };

  return [...pool]
    .sort((a, b) => scoreVideo(b) - scoreVideo(a))
    .slice(0, 4)
    .map((v) => ({
      primary: v,
      audio: !mediaHasAudio(v) ? bestAudio : null,
      extractMp3: false
    }));
}

async function runYoutubeRapidApiDownload(job) {
  const { key, ytHost } = getRapidApiConfig();
  if (!key) throw new Error('RAPIDAPI_KEY no configurada');

  const fmt = job.quality === 'mp3' ? 'mp3' : (job.quality === '1080' ? '1080' : (job.quality === '480' ? '480' : '720'));

  job.mode = 'rapidapi-yt';
  job.connections = 1;
  job.status = 'analyzing';
  job.percent = 8;
  job.stageText = 'Preparando video de YouTube en servidor CDN...';
  emitJobUpdate(job);

  const initUrl = `https://${ytHost}/ajax/download.php?format=${encodeURIComponent(fmt)}&url=${encodeURIComponent(job.url)}&add_info=1`;
  const initRes = await fetch(initUrl, {
    method: 'GET',
    signal: AbortSignal.timeout(20000),
    headers: {
      'x-rapidapi-key': key,
      'x-rapidapi-host': ytHost
    }
  });

  const initText = await initRes.text();
  let initData = null;
  try {
    initData = JSON.parse(initText);
  } catch {
    throw new Error(`YouTube API respondió HTTP ${initRes.status}`);
  }

  if (!initRes.ok || initData.success === false) {
    throw new Error(initData.message || initData.error || `YouTube API HTTP ${initRes.status}`);
  }

  if (!job.customTitleProvided && (initData.title || initData.info?.title)) {
    job.title = sanitizeFilename(initData.title || initData.info?.title, job.title);
  }
  if (initData.info?.image) job.thumbnail = initData.info.image;
  job.extractor = 'YouTube CDN';

  let downloadUrl = initData.download_url || '';
  const progressUrl = initData.progress_url || (initData.id ? `https://${ytHost}/ajax/progress.php?id=${encodeURIComponent(initData.id)}` : '');

  if (!downloadUrl) {
    if (!progressUrl) throw new Error('YouTube API no devolvió progress_url ni download_url');

    const isRapidProgress = progressUrl.includes(ytHost);
    for (let attempt = 0; attempt < 45; attempt++) {
      if (job.status === 'cancelled') throw new Error('Descarga cancelada');
      await new Promise((r) => setTimeout(r, 1500));

      const headers = isRapidProgress ? { 'x-rapidapi-key': key, 'x-rapidapi-host': ytHost } : {};
      const pRes = await fetch(progressUrl, { signal: AbortSignal.timeout(15000), headers });
      const pData = await pRes.json().catch(() => ({}));

      const prog = Number(pData.progress || 0);
      if (prog > 0) {
        job.status = 'downloading';
        job.percent = Math.min(70, Math.max(job.percent, Math.round((prog / 1000) * 70)));
        job.stageText = `Procesando YouTube en CDN (${Math.min(100, Math.round(prog / 10))}%)...`;
        emitJobUpdate(job);
      }

      if (pData.download_url && (prog >= 1000 || pData.success === 1 || pData.success === true)) {
        downloadUrl = pData.download_url;
        break;
      }
      if (pData.success === false || (pData.text && /error|fail/i.test(String(pData.text)) && !pData.download_url)) {
        throw new Error(pData.text || pData.message || 'Error procesando video en YouTube CDN');
      }
    }
  }

  if (!downloadUrl) {
    throw new Error('Tiempo agotado esperando enlace de YouTube CDN');
  }

  const outExt = fmt === 'mp3' ? 'mp3' : 'mp4';
  const rawPath = path.join(TMP_DIR, `${job.id}.${outExt}`);
  job.status = 'downloading';
  job.percent = Math.max(job.percent, 72);
  job.stageText = 'Descargando archivo listo desde CDN...';
  emitJobUpdate(job);

  await fetchToFile(downloadUrl, rawPath, job);

  let finalPath = rawPath;
  if (outExt === 'mp4') {
    finalPath = await ensureIosCompatibleMp4(rawPath, job);
  }

  const ext = path.extname(finalPath) || `.${outExt}`;
  const stat = fs.statSync(finalPath);
  const cleanBase = sanitizeFilename(job.title, 'NovaDM_YouTube');

  job.filePath = finalPath;
  job.filename = `${cleanBase}${ext}`;
  job.fileSize = stat.size;
  job.totalBytes = stat.size;
  job.downloadedBytes = stat.size;
  job.mimeType = getMimeFromExt(ext);
  job.category = outExt === 'mp3' ? 'audio' : 'video';
  job.percent = 100;
  job.status = 'ready';
  job.stageText = 'Listo para guardar en tu iPhone';
  emitJobUpdate(job);
  return job;
}

async function runRapidApiDownload(job) {
  job.mode = 'rapidapi';
  job.connections = 1;
  job.status = 'analyzing';
  job.percent = 8;
  job.stageText = 'Extrayendo enlace directo (API fija)...';
  emitJobUpdate(job);

  const info = await fetchRapidApiMedia(job.url);
  if (!job.customTitleProvided && info.title) job.title = info.title;
  if (info.thumbnail) job.thumbnail = info.thumbnail;
  if (info.uploader) job.uploader = info.uploader;
  if (info.duration) job.duration = info.duration;
  job.extractor = info.extractor || 'RapidAPI';

  const candidates = pickRapidApiCandidates(info.medias, job.quality);
  if (!candidates.length) {
    throw new Error('RapidAPI no devolvió enlaces descargables.');
  }

  let chosen = null;
  let primaryPath = '';
  let rawExt = 'mp4';
  let lastDlErr = null;

  for (const cand of candidates) {
    rawExt = String(cand.primary.extension || cand.primary.ext || (cand.extractMp3 ? 'm4a' : 'mp4'))
      .toLowerCase()
      .replace(/^\./, '');
    const attemptPath = path.join(TMP_DIR, `${job.id}_raw.${rawExt || 'mp4'}`);

    job.status = 'downloading';
    job.percent = 18;
    job.stageText = 'Descargando video desde API fija...';
    emitJobUpdate(job);

    try {
      await fetchToFile(cand.primary.url, attemptPath, job);
      chosen = cand;
      primaryPath = attemptPath;
      break;
    } catch (e) {
      lastDlErr = e;
      console.error('[NovaDM RapidAPI candidate failed]', cand.primary.quality, e.message);
    }
  }

  if (!chosen || !primaryPath) {
    throw new Error(`No se pudo bajar el stream de RapidAPI (${lastDlErr?.message || 'sin stream'})`);
  }

  let finalPath = primaryPath;
  if (chosen.extractMp3) {
    if (rawExt !== 'mp3') {
      const mp3Path = path.join(TMP_DIR, `${job.id}.mp3`);
      job.status = 'merging';
      job.percent = 96;
      job.stageText = 'Convirtiendo audio a MP3...';
      emitJobUpdate(job);
      await runFfmpegArgs(['-y', '-i', primaryPath, '-vn', '-c:a', 'libmp3lame', '-b:a', '192k', mp3Path]);
      fs.unlink(primaryPath, () => {});
      finalPath = mp3Path;
    }
  } else if (chosen.audio?.url) {
    const audioExt = String(chosen.audio.extension || chosen.audio.ext || 'm4a').toLowerCase().replace(/^\./, '');
    const audioPath = path.join(TMP_DIR, `${job.id}_aud.${audioExt}`);
    await fetchToFile(chosen.audio.url, audioPath, job);
    const mergedPath = path.join(TMP_DIR, `${job.id}.mp4`);
    job.status = 'merging';
    job.percent = 96;
    job.stageText = 'Uniendo video y audio para iPhone...';
    emitJobUpdate(job);
    await runFfmpegArgs([
      '-y', '-i', primaryPath, '-i', audioPath,
      '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', mergedPath
    ]);
    fs.unlink(primaryPath, () => {});
    fs.unlink(audioPath, () => {});
    finalPath = await ensureIosCompatibleMp4(mergedPath, job);
  } else {
    if (path.extname(finalPath).toLowerCase() !== '.mp4') {
      const mp4Path = path.join(TMP_DIR, `${job.id}.mp4`);
      job.status = 'merging';
      job.percent = 96;
      job.stageText = 'Empaquetando MP4 para Fotos de iPhone...';
      emitJobUpdate(job);
      await runFfmpegArgs(['-y', '-i', primaryPath, '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', mp4Path]);
      fs.unlink(primaryPath, () => {});
      finalPath = mp4Path;
    } else {
      finalPath = await ensureIosCompatibleMp4(finalPath, job);
    }
  }

  const ext = path.extname(finalPath) || (chosen.extractMp3 ? '.mp3' : '.mp4');
  const stat = fs.statSync(finalPath);
  const cleanBase = sanitizeFilename(job.title, 'NovaDM_Video');

  job.filePath = finalPath;
  job.filename = `${cleanBase}${ext}`;
  job.fileSize = stat.size;
  job.totalBytes = stat.size;
  job.downloadedBytes = stat.size;
  job.mimeType = getMimeFromExt(ext);
  job.category = chosen.extractMp3 ? 'audio' : getCategoryFromExt(ext, job.mimeType);
  job.percent = 100;
  job.status = 'ready';
  job.stageText = 'Listo para guardar en tu iPhone';
  emitJobUpdate(job);
  return job;
}

function buildYtdlpArgs(url, quality, outTemplate) {
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--newline',
    '--js-runtimes', 'deno',
    '--js-runtimes', 'node',
    '--remote-components', 'ejs:github',
    '--concurrent-fragments', '8',
    '--http-chunk-size', '10M',
    '--progress-template',
    'download:NOVADM|%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s',
    '--print', 'after_move:NOVADM_FILE:%(filepath)s',
    '--print', 'before_dl:NOVADM_META:%(title)s|||%(uploader)s|||%(duration_string)s|||%(extractor_key)s|||%(thumbnail)s',
    '-o', outTemplate
  ];

  const cookiesFile = getWritableCookiesPath(url);
  if (cookiesFile) {
    args.push('--cookies', cookiesFile);
  }

  const proxyUrl = getProxyUrl();
  if (proxyUrl) {
    args.push('--proxy', proxyUrl);
  }

  if (quality === 'mp3') {
    args.push('-f', 'bestaudio/best', '-x', '--audio-format', 'mp3', '--audio-quality', '0', url);
  } else {
    const maxH = quality === '1080' ? 1080 : quality === '480' ? 480 : 720;
    // Prioriza H.264 (avc1/h264) + AAC (mp4a) incluso en streams unicos (TikTok/Reels/Shorts)
    // para garantizar compatibilidad 100% con Fotos de iPhone 8 Plus
    const fmt = [
      `bestvideo[height<=${maxH}][vcodec^=avc1][ext=mp4]+bestaudio[acodec^=mp4a]`,
      `best[height<=${maxH}][vcodec^=avc1][ext=mp4]`,
      `best[vcodec^=avc1][ext=mp4]`,
      `best[vcodec*=h264][ext=mp4]`,
      `bestvideo[height<=${maxH}][ext=mp4]+bestaudio[ext=m4a]`,
      `best[height<=${maxH}][ext=mp4]`,
      `best[ext=mp4]`,
      'best'
    ].join('/');
    args.push('-f', fmt, '--merge-output-format', 'mp4', url);
  }

  return args;
}

// Verifica con ffprobe que el MP4 sea H.264 (avc1) + yuv420p para que Fotos de iPhone siempre lo acepte
function ensureIosCompatibleMp4(filePath, job) {
  return new Promise((resolve) => {
    if (!toolStatus.ffmpeg || path.extname(filePath).toLowerCase() !== '.mp4') {
      return resolve(filePath);
    }

    execFile(
      'ffprobe',
      [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'stream=codec_name,pix_fmt',
        '-of', 'csv=p=0',
        filePath
      ],
      { timeout: 10000 },
      (err, stdout) => {
        if (err) return resolve(filePath);
        const [codec = '', pixFmt = ''] = (stdout || '').trim().toLowerCase().split(',');
        if (codec === 'h264' && (!pixFmt || pixFmt === 'yuv420p')) {
          return resolve(filePath);
        }

        // Recodificar rapido a H.264 compatible con iPhone 8 Plus (ej. TikTok ByteVC1/HEVC)
        const convertedPath = filePath.replace(/\.mp4$/i, '_ios.mp4');
        job.status = 'merging';
        job.percent = 98;
        job.stageText = 'Optimizando video H.264 para Fotos de iPhone...';
        emitJobUpdate(job);

        const ff = spawn('ffmpeg', [
          '-y',
          '-i', filePath,
          '-c:v', 'libx264',
          '-preset', 'veryfast',
          '-crf', '23',
          '-pix_fmt', 'yuv420p',
          '-c:a', 'aac',
          '-b:a', '128k',
          '-movflags', '+faststart',
          convertedPath
        ]);

        ff.on('close', (code) => {
          if (code === 0 && fs.existsSync(convertedPath) && fs.statSync(convertedPath).size > 1000) {
            fs.unlink(filePath, () => {});
            return resolve(convertedPath);
          }
          if (fs.existsSync(convertedPath)) fs.unlink(convertedPath, () => {});
          resolve(filePath);
        });

        ff.on('error', () => resolve(filePath));
      }
    );
  });
}

function formatYtdlpError(stderr) {
  const raw = String(stderr || '').trim();
  if (/Sign in to confirm|--cookies|not a bot|cookies-from-browser/i.test(raw)) {
    return 'YouTube pidió verificación de sesión en la IP de Render. Agrega cookies.txt o PROXY_URL en Render.';
  }
  if (/instagram.*(login|rate-limit|empty media|cookies)|Requested content is not available/i.test(raw)) {
    return 'Instagram bloqueó la IP de Render o requiere inicio de sesión. Agrega cookies.txt o PROXY_URL en Render.';
  }
  return raw.slice(-280) || 'No se pudo descargar el enlace';
}

function parseSizeToBytes(str) {
  const m = String(str || '').trim().match(/^([\d.]+)\s*(B|KiB|MiB|GiB|KB|MB|GB)$/i);
  if (!m) return 0;
  const n = parseFloat(m[1]);
  const u = m[2].toUpperCase();
  if (u === 'B') return Math.round(n);
  if (u === 'KB' || u === 'KIB') return Math.round(n * 1024);
  if (u === 'MB' || u === 'MIB') return Math.round(n * 1024 * 1024);
  if (u === 'GB' || u === 'GIB') return Math.round(n * 1024 * 1024 * 1024);
  return 0;
}

function runDirectDownload(job, probe) {
  return new Promise(async (resolve, reject) => {
    const ext = probe.ext || '';
    const safeTitle = sanitizeFilename(job.title || probe.title || 'Archivo_NovaDM');
    const diskFilename = `${job.id}${ext}`;
    const targetPath = path.join(TMP_DIR, diskFilename);

    job.mode = 'direct';
    job.title = safeTitle;
    job.filename = `${safeTitle}${ext}`;
    job.category = probe.category || getCategoryFromExt(ext, probe.contentType);
    job.mimeType = probe.contentType || getMimeFromExt(ext);
    job.totalBytes = probe.totalBytes || 0;
    job.status = 'downloading';
    job.connections = toolStatus.aria2c ? 16 : 1;
    job.stageText = toolStatus.aria2c
      ? 'Acelerando descarga (16 hilos en servidor)...'
      : 'Descargando archivo en servidor...';
    emitJobUpdate(job);

    if (toolStatus.aria2c) {
      const args = [
        '-x', '16',
        '-s', '16',
        '-k', '1M',
        '--max-tries=3',
        '--retry-wait=2',
        '--file-allocation=none',
        '--summary-interval=1',
        '--console-log-level=notice',
        '--allow-overwrite=true',
        '-d', TMP_DIR,
        '-o', diskFilename,
        probe.finalUrl || job.url
      ];

      const proc = spawn('aria2c', args);
      jobProcesses.set(job.id, { kill: () => proc.kill('SIGKILL') });

      let stderr = '';
      const handleLine = (line) => {
        // Ejemplo aria2c: [#2089b0 12MiB/50MiB(24%) CN:16 DL:18MiB ETA:2s]
        const m = line.match(/(\d+(?:\.\d+)?(?:B|KiB|MiB|GiB))\/(\d+(?:\.\d+)?(?:B|KiB|MiB|GiB))\((\d+)%\).*?CN:(\d+).*?DL:([^\s\]]+)(?:.*?ETA:([^\s\]]+))?/);
        if (m) {
          job.downloadedBytes = parseSizeToBytes(m[1]);
          job.totalBytes = parseSizeToBytes(m[2]) || job.totalBytes;
          job.percent = Math.min(99, parseInt(m[3], 10));
          job.connections = parseInt(m[4], 10) || 16;
          job.speed = `${m[5]}/s`;
          job.eta = m[6] || '';
          job.stageText = `Acelerando en servidor (${job.connections} hilos • ${job.speed})`;
          emitJobUpdate(job);
        }
      };

      proc.stdout.on('data', (chunk) => {
        chunk.toString().split(/\r?\n/).forEach(handleLine);
      });
      proc.stderr.on('data', (chunk) => {
        const txt = chunk.toString();
        stderr += txt;
        txt.split(/\r?\n/).forEach(handleLine);
      });

      proc.on('close', (code) => {
        jobProcesses.delete(job.id);
        if (job.status === 'cancelled') return reject(new Error('Descarga cancelada'));
        if (code !== 0 || !fs.existsSync(targetPath)) {
          return reject(new Error(`Error en acelerador aria2c: ${stderr.slice(0, 220)}`));
        }
        const stat = fs.statSync(targetPath);
        job.filePath = targetPath;
        job.fileSize = stat.size;
        job.totalBytes = stat.size;
        job.downloadedBytes = stat.size;
        job.percent = 100;
        job.status = 'ready';
        job.stageText = 'Listo para guardar en tu iPhone';
        emitJobUpdate(job);
        resolve(job);
      });
      return;
    }

    // Fallback en Node puro (util en local sin aria2c)
    const controller = new AbortController();
    jobProcesses.set(job.id, { kill: () => controller.abort() });

    try {
      const res = await fetch(probe.finalUrl || job.url, {
        redirect: 'follow',
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_7 like Mac OS X) AppleWebKit/605.1.15'
        }
      });
      if (!res.ok || !res.body) {
        throw new Error(`El servidor remoto respondió HTTP ${res.status}`);
      }

      const contentLength = parseInt(res.headers.get('content-length') || '0', 10) || job.totalBytes;
      if (contentLength) job.totalBytes = contentLength;

      const out = fs.createWriteStream(targetPath);
      const reader = res.body.getReader();
      let downloaded = 0;
      let lastTick = Date.now();
      let lastBytes = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        out.write(Buffer.from(value));
        downloaded += value.byteLength;
        const now = Date.now();
        if (now - lastTick >= 450) {
          const dt = (now - lastTick) / 1000;
          const bps = (downloaded - lastBytes) / Math.max(dt, 0.1);
          job.downloadedBytes = downloaded;
          job.speed = `${formatBytes(bps)}/s`;
          if (job.totalBytes > 0) {
            job.percent = Math.min(99, Math.round((downloaded / job.totalBytes) * 100));
          }
          job.stageText = `Descargando (${job.speed})`;
          emitJobUpdate(job);
          lastTick = now;
          lastBytes = downloaded;
        }
      }

      await new Promise((r) => out.end(r));
      jobProcesses.delete(job.id);

      const stat = fs.statSync(targetPath);
      job.filePath = targetPath;
      job.fileSize = stat.size;
      job.totalBytes = stat.size;
      job.downloadedBytes = stat.size;
      job.percent = 100;
      job.status = 'ready';
      job.stageText = 'Listo para guardar en tu iPhone';
      emitJobUpdate(job);
      resolve(job);
    } catch (err) {
      jobProcesses.delete(job.id);
      if (fs.existsSync(targetPath)) fs.unlink(targetPath, () => {});
      reject(err);
    }
  });
}

function runYtdlpDownload(job) {
  return new Promise((resolve, reject) => {
    const outTemplate = path.join(TMP_DIR, `${job.id}.%(ext)s`);
    const args = buildYtdlpArgs(job.url, job.quality, outTemplate);

    job.mode = 'ytdlp';
    job.connections = 8;
    job.status = 'analyzing';
    job.stageText = 'Analizando enlace y preparando aceleración (8 fragmentos)...';
    emitJobUpdate(job);

    const proc = spawn('yt-dlp', args);
    jobProcesses.set(job.id, { kill: () => proc.kill('SIGKILL') });

    let stderr = '';
    let reportedFilePath = '';

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;

      if (trimmed.startsWith('NOVADM_META:')) {
        const parts = trimmed.slice('NOVADM_META:'.length).split('|||');
        if (parts[0] && parts[0] !== 'NA' && !job.customTitleProvided) {
          job.title = sanitizeFilename(parts[0], job.title);
        }
        if (parts[1] && parts[1] !== 'NA') job.uploader = parts[1];
        if (parts[2] && parts[2] !== 'NA') job.duration = parts[2];
        if (parts[3] && parts[3] !== 'NA') job.extractor = parts[3];
        if (parts[4] && parts[4] !== 'NA') job.thumbnail = parts[4];
        job.status = 'downloading';
        job.stageText = 'Acelerando descarga en servidor (8 fragmentos)...';
        emitJobUpdate(job);
        return;
      }

      if (trimmed.startsWith('NOVADM_FILE:')) {
        reportedFilePath = trimmed.slice('NOVADM_FILE:'.length).trim();
        return;
      }

      if (trimmed.startsWith('NOVADM|')) {
        const [, pctStr, speedStr, etaStr, dlBytes, totalBytes, estBytes] = trimmed.split('|');
        const pct = parseFloat((pctStr || '').replace('%', ''));
        if (!Number.isNaN(pct)) {
          job.percent = Math.min(96, Math.max(job.percent, Math.round(pct)));
        }
        if (speedStr && speedStr !== 'NA' && speedStr !== 'Unknown B/s') {
          job.speed = speedStr.trim();
        }
        if (etaStr && etaStr !== 'NA' && etaStr !== 'Unknown') {
          job.eta = etaStr.trim();
        }
        const dlNum = parseInt(dlBytes, 10);
        const totNum = parseInt(totalBytes, 10) || parseInt(estBytes, 10);
        if (!Number.isNaN(dlNum)) job.downloadedBytes = dlNum;
        if (!Number.isNaN(totNum) && totNum > 0) job.totalBytes = totNum;

        job.status = 'downloading';
        job.stageText = job.speed
          ? `Acelerando (${job.connections}x • ${job.speed})`
          : 'Descargando en servidor...';
        emitJobUpdate(job);
        return;
      }

      if (/\[Merger\]|\[ExtractAudio\]|\[ffmpeg\]/i.test(trimmed)) {
        job.status = 'merging';
        job.percent = Math.max(job.percent, 97);
        job.stageText =
          job.quality === 'mp3'
            ? 'Convirtiendo audio a MP3 de alta calidad...'
            : 'Empaquetando video MP4 compatible con iPhone...';
        emitJobUpdate(job);
      }
    };

    proc.stdout.on('data', (chunk) => {
      chunk.toString().split(/\r?\n/).forEach(handleLine);
    });
    proc.stderr.on('data', (chunk) => {
      const txt = chunk.toString();
      stderr += txt;
      txt.split(/\r?\n/).forEach(handleLine);
    });

    proc.on('error', (err) => {
      jobProcesses.delete(job.id);
      reject(new Error(`No se pudo ejecutar yt-dlp: ${err.message}`));
    });

    proc.on('close', async (code) => {
      jobProcesses.delete(job.id);
      if (job.status === 'cancelled') return reject(new Error('Descarga cancelada'));

      let finalPath = reportedFilePath && fs.existsSync(reportedFilePath) ? reportedFilePath : '';
      if (!finalPath) {
        const candidates = fs
          .readdirSync(TMP_DIR)
          .filter((f) => f.startsWith(job.id) && !f.endsWith('.part') && !f.endsWith('.ytdl'));
        if (candidates.length > 0) {
          finalPath = path.join(TMP_DIR, candidates[0]);
        }
      }

      if (code !== 0 || !finalPath || !fs.existsSync(finalPath)) {
        return reject(new Error(formatYtdlpError(stderr)));
      }

      if (job.quality !== 'mp3') {
        finalPath = await ensureIosCompatibleMp4(finalPath, job);
      }

      const ext = path.extname(finalPath) || (job.quality === 'mp3' ? '.mp3' : '.mp4');
      const stat = fs.statSync(finalPath);
      const cleanBase = sanitizeFilename(job.title, 'NovaDM_Video');

      job.filePath = finalPath;
      job.filename = `${cleanBase}${ext}`;
      job.fileSize = stat.size;
      job.totalBytes = stat.size;
      job.downloadedBytes = stat.size;
      job.mimeType = getMimeFromExt(ext);
      job.category = job.quality === 'mp3' ? 'audio' : getCategoryFromExt(ext, job.mimeType);
      job.percent = 100;
      job.status = 'ready';
      job.stageText = 'Listo para guardar en tu iPhone';
      emitJobUpdate(job);
      resolve(job);
    });
  });
}

async function createAndRunJob({ url, quality = '720', title = '', source = 'web', clientId = '' }) {
  cleanupOldJobs();
  const id = `nova_${Date.now()}_${crypto.randomBytes(12).toString('hex')}`;
  const cleanQuality = ['1080', '720', '480', 'mp3', 'direct', 'auto'].includes(String(quality).toLowerCase())
    ? String(quality).toLowerCase()
    : '720';

  const job = {
    id,
    clientId: String(clientId || '').slice(0, 64),
    url,
    quality: cleanQuality,
    mode: 'auto',
    title: sanitizeFilename(title, 'Analizando enlace...'),
    customTitleProvided: Boolean(title && title.trim()),
    filename: '',
    category: cleanQuality === 'mp3' ? 'audio' : 'video',
    status: 'analyzing',
    stageText: 'Detectando tipo de enlace...',
    percent: 4,
    speed: '',
    eta: '',
    downloadedBytes: 0,
    totalBytes: 0,
    fileSize: 0,
    connections: 8,
    mimeType: 'application/octet-stream',
    thumbnail: '',
    uploader: '',
    duration: '',
    extractor: '',
    source,
    error: null,
    filePath: null,
    createdAt: Date.now(),
    updatedAt: Date.now()
  };

  jobs.set(id, job);

  const promise = (async () => {
    try {
      const classification = await classifyUrl(url, cleanQuality);
      if (classification.mode === 'direct') {
        await runDirectDownload(job, classification);
      } else {
        const hasRapid = Boolean(getRapidApiConfig().key);
        if (hasRapid && isYoutubeUrl(url)) {
          const errors = [];
          let ok = false;
          try {
            await runYoutubeRapidApiDownload(job);
            ok = true;
          } catch (ytApiErr) {
            if (job.status === 'cancelled') throw ytApiErr;
            console.error('[NovaDM YouTube RapidAPI failed]', ytApiErr.message);
            errors.push(`YT-CDN: ${ytApiErr.message}`);
          }
          if (!ok) {
            try {
              job.stageText = 'Probando API secundaria...';
              job.percent = 12;
              emitJobUpdate(job);
              await runRapidApiDownload(job);
              ok = true;
            } catch (rapidErr) {
              if (job.status === 'cancelled') throw rapidErr;
              console.error('[NovaDM RapidAPI failed]', rapidErr.message);
              errors.push(`AllInOne: ${rapidErr.message}`);
            }
          }
          if (!ok) {
            try {
              job.stageText = 'Probando motor alternativo yt-dlp...';
              job.percent = 15;
              emitJobUpdate(job);
              await runYtdlpDownload(job);
            } catch (ytErr) {
              errors.push(`yt-dlp: ${ytErr.message}`);
              throw new Error(errors.join(' | '));
            }
          }
        } else if (hasRapid && isRapidPreferredUrl(url)) {
          try {
            await runRapidApiDownload(job);
          } catch (rapidErr) {
            if (job.status === 'cancelled') throw rapidErr;
            console.error('[NovaDM RapidAPI failed]', rapidErr.message);
            job.stageText = 'Probando motor alternativo yt-dlp...';
            job.percent = 10;
            emitJobUpdate(job);
            try {
              await runYtdlpDownload(job);
            } catch (ytErr) {
              throw new Error(`RapidAPI: ${rapidErr.message} | yt-dlp: ${ytErr.message}`);
            }
          }
        } else {
          try {
            await runYtdlpDownload(job);
          } catch (ytErr) {
            if (job.status === 'cancelled' || !hasRapid) throw ytErr;
            job.stageText = 'Cambiando a API fija de respaldo...';
            job.percent = 12;
            emitJobUpdate(job);
            await runRapidApiDownload(job);
          }
        }
      }
      return job;
    } catch (err) {
      if (job.status !== 'cancelled') {
        job.status = 'error';
        job.error = err.message || 'Error inesperado al descargar';
        job.stageText = 'Error en la descarga';
        emitJobUpdate(job);
      }
      throw err;
    }
  })();

  job._promise = promise;
  return job;
}

function sendFileToIos(res, job) {
  if (!job.filePath || !fs.existsSync(job.filePath)) {
    return res.status(404).json({ error: 'El archivo ya expiró en el servidor. Vuelve a descargarlo.' });
  }
  const filename = job.filename || `NovaDM_${job.id}${path.extname(job.filePath)}`;
  const asciiName = asciiFallbackName(filename);
  const encodedName = encodeURIComponent(filename);
  const mime = job.mimeType || getMimeFromExt(path.extname(filename));

  res.setHeader('Content-Type', mime);
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${asciiName}"; filename*=UTF-8''${encodedName}`
  );
  res.setHeader('X-NovaDM-Category', job.category || 'other');
  res.setHeader('X-NovaDM-Filename', encodedName);
  res.setHeader('Cache-Control', 'no-store');

  return res.sendFile(job.filePath);
}

// ==================== ENDPOINTS API ====================

// Salud y estado del acelerador
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    app: 'NovaDM iOS',
    version: '2.4.0',
    accelerator: toolStatus.aria2c ? 'aria2c 16x + yt-dlp 8x' : 'yt-dlp 8x',
    rapidApiConfigured: Boolean(getRapidApiConfig().key),
    rapidApiHost: getRapidApiConfig().host,
    rapidApiYtHost: getRapidApiConfig().ytHost,
    youtubeCookies: hasCookiesConfigured('https://youtube.com'),
    instagramCookies: hasCookiesConfigured('https://instagram.com'),
    proxyConfigured: Boolean(getProxyUrl()),
    tools: toolStatus,
    uptimeSec: Math.round(process.uptime())
  });
});

// Listar solo los trabajos privados del dispositivo actual (nunca los de otros usuarios)
app.get('/api/jobs', (req, res) => {
  const clientId = String(req.headers['x-novadm-client'] || req.query.clientId || '').trim();
  if (!clientId) {
    return res.json({ jobs: [] });
  }
  const list = Array.from(jobs.values())
    .filter((j) => j.clientId && j.clientId === clientId)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 20)
    .map(publicJobView);
  res.json({ jobs: list });
});

// Crear nueva descarga acelerada en segundo plano
app.post('/api/jobs', async (req, res) => {
  const rawUrl = req.body?.url || req.query?.url || '';
  const url = extractUrl(rawUrl);
  if (!url || !isSafeHttpUrl(url)) {
    return res.status(400).json({ error: 'Enlace inválido o no permitido.' });
  }

  const quality = req.body?.quality || req.query?.quality || '720';
  const title = req.body?.title || '';
  const source = req.body?.source || 'web';
  const clientId = String(req.headers['x-novadm-client'] || req.body?.clientId || '').trim();

  const job = await createAndRunJob({ url, quality, title, source, clientId });
  job._promise.catch(() => {}); // El error se reporta en el estado del job
  res.status(201).json(publicJobView(job));
});

// Consultar estado puntual de un job (fallback ideal para iOS Safari)
app.get('/api/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Descarga no encontrada' });
  res.json(publicJobView(job));
});

// Stream SSE en tiempo real para la barra segmentada de NovaDM
app.get('/api/jobs/:id/events', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Descarga no encontrada' });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  if (!jobStreams.has(job.id)) jobStreams.set(job.id, new Set());
  const set = jobStreams.get(job.id);
  set.add(res);

  res.write(`data: ${JSON.stringify(publicJobView(job))}\n\n`);

  const keepAlive = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {}
  }, 10000);

  req.on('close', () => {
    clearInterval(keepAlive);
    set.delete(res);
    if (set.size === 0) jobStreams.delete(job.id);
  });
});

// Entregar archivo terminado al iPhone
app.get('/api/jobs/:id/file', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Descarga no encontrada' });
  if (job.status !== 'ready') {
    return res.status(409).json({ error: 'El archivo aún se está preparando', status: job.status });
  }
  sendFileToIos(res, job);
});

// Cancelar o eliminar una descarga
app.delete('/api/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Descarga no encontrada' });

  job.status = 'cancelled';
  job.stageText = 'Cancelada';
  const runner = jobProcesses.get(job.id);
  if (runner) {
    try {
      runner.kill();
    } catch {}
    jobProcesses.delete(job.id);
  }
  if (job.filePath && fs.existsSync(job.filePath)) {
    fs.unlink(job.filePath, () => {});
  }
  emitJobUpdate(job);
  jobs.delete(job.id);
  res.json({ ok: true });
});

// ==================== ENDPOINT ESPECIAL PARA ATAJO DE iPHONE ====================
// Recibe ?url=... (incluso texto + enlace compartido desde YouTube/TikTok/IG/Safari)
// Descarga acelerado en servidor y devuelve el archivo directo listo para Guardar en Fotos o Archivos
async function handleDirectShortcut(req, res) {
  const rawInput = req.query.url || req.body?.url || req.query.text || '';
  const url = extractUrl(rawInput);
  if (!url || !isSafeHttpUrl(url)) {
    return res.status(400).send('No se encontró un enlace válido para descargar.');
  }

  const format = (req.query.format || req.query.quality || req.body?.quality || '720').toLowerCase();
  const quality = format === 'mp4' ? '720' : format;
  const title = req.query.title || '';

  try {
    const job = await createAndRunJob({ url, quality, title, source: 'shortcut', clientId: '' });
    await job._promise;
    // Eliminar archivo temporal del servidor apenas se termine de enviar al iPhone
    res.on('finish', () => {
      if (job.filePath && fs.existsSync(job.filePath)) {
        fs.unlink(job.filePath, () => {});
      }
      jobs.delete(job.id);
    });
    return sendFileToIos(res, job);
  } catch (err) {
    return res.status(500).send(`NovaDM no pudo descargar este enlace: ${err.message || 'Error desconocido'}`);
  }
}

app.get('/api/shortcut', handleDirectShortcut);
app.post('/api/shortcut', handleDirectShortcut);
app.get('/api/download', handleDirectShortcut);

// ==================== ANALIZAR ENLACE (/api/info) ====================
app.get('/api/info', async (req, res) => {
  const url = extractUrl(req.query.url || '');
  if (!url || !isSafeHttpUrl(url)) {
    return res.status(400).json({ error: 'Enlace inválido o vacío.' });
  }

  const classification = await classifyUrl(url, 'auto');
  if (classification.mode === 'direct') {
    return res.json({
      mode: 'direct',
      title: classification.title,
      filename: classification.filename,
      fileSize: classification.totalBytes,
      category: classification.category,
      mimeType: classification.contentType,
      webpage_url: classification.finalUrl || url,
      extractor: 'Descarga Directa 16x'
    });
  }

  if (getRapidApiConfig().key && isRapidPreferredUrl(url)) {
    try {
      const rapid = await fetchRapidApiMedia(url);
      return res.json({
        mode: 'rapidapi',
        title: rapid.title || 'Video sin título',
        thumbnail: rapid.thumbnail || '',
        duration: rapid.duration || '',
        uploader: rapid.uploader || '',
        webpage_url: url,
        extractor: rapid.extractor || 'RapidAPI'
      });
    } catch {}
  }

  const args = [
    '--dump-json',
    '--no-playlist',
    '--no-warnings',
    '--js-runtimes', 'deno',
    '--js-runtimes', 'node',
    '--remote-components', 'ejs:github',
    url
  ];
  const cookiesFile = getWritableCookiesPath(url);
  if (cookiesFile) {
    args.unshift('--cookies', cookiesFile);
  }
  const proxyUrl = getProxyUrl();
  if (proxyUrl) {
    args.unshift('--proxy', proxyUrl);
  }

  const proc = spawn('yt-dlp', args);
  let stdout = '';
  let stderr = '';

  proc.stdout.on('data', (d) => (stdout += d.toString()));
  proc.stderr.on('data', (d) => (stderr += d.toString()));

  proc.on('error', (err) => {
    res.status(500).json({ error: `yt-dlp no disponible: ${err.message}` });
  });

  proc.on('close', (code) => {
    if (code !== 0 || !stdout.trim()) {
      return res.status(500).json({
        error: 'No se pudo analizar el enlace. Verifica que sea público o válido.',
        detail: stderr.slice(0, 260)
      });
    }
    try {
      const data = JSON.parse(stdout.trim().split('\n')[0]);
      res.json({
        mode: 'ytdlp',
        title: data.title || 'Video sin título',
        thumbnail: data.thumbnail || '',
        duration: data.duration_string || '',
        uploader: data.uploader || data.channel || '',
        webpage_url: data.webpage_url || url,
        extractor: data.extractor_key || ''
      });
    } catch {
      res.status(500).json({ error: 'Error leyendo metadatos del enlace.' });
    }
  });
});

// ==================== NOVACAT BUSCADOR (/api/search) ====================
app.get('/api/search', (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) return res.status(400).json({ error: 'Escribe algo para buscar en NovaCat.' });

  const args = ['--flat-playlist', '--dump-json', '--no-warnings', `ytsearch10:${q}`];
  const proc = spawn('yt-dlp', args);

  let stdout = '';
  proc.stdout.on('data', (d) => (stdout += d.toString()));
  proc.on('error', () => res.status(500).json({ error: 'Motor NovaCat no disponible.' }));

  proc.on('close', (code) => {
    if (code !== 0) return res.status(500).json({ error: 'Error buscando en NovaCat.' });
    const items = stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          const j = JSON.parse(line);
          return {
            id: j.id,
            title: j.title,
            url: j.url && j.url.startsWith('http') ? j.url : `https://www.youtube.com/watch?v=${j.id}`,
            duration: j.duration_string || '',
            uploader: j.uploader || j.channel || '',
            thumbnail: j.thumbnails?.[0]?.url || `https://i.ytimg.com/vi/${j.id}/hqdefault.jpg`
          };
        } catch {
          return null;
        }
      })
      .filter(Boolean);

    res.json({ results: items });
  });
});

// Fallback SPA hacia index.html
app.get('*', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

app.listen(PORT, () => {
  console.log(`NovaDM iOS v2.0.0 corriendo en puerto ${PORT} (estáticos: ${PUBLIC_DIR})`);
});
