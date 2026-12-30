const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');

const app = express();
const PORT = process.env.PORT || 3000;
const TMP_DIR = path.join(os.tmpdir(), 'novadm_ios');

if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR, { recursive: true });

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'Public')));

// Limpia nombres de archivo para iOS Safari
function sanitizeFilename(name) {
  return (name || 'NovaDM_Archivo')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

// Salud del servidor
app.get('/api/health', (req, res) => {
  res.json({ ok: true, app: 'NovaDM iOS', version: '1.0.0' });
});

// 1. Obtener información de un enlace (YouTube, IG, TikTok, etc.)
app.get('/api/info', (req, res) => {
  const url = (req.query.url || '').trim();
  if (!url) return res.status(400).json({ error: 'Falta la URL' });

  const args = ['--dump-json', '--no-playlist', '--no-warnings', url];
  const proc = spawn('yt-dlp', args);

  let stdout = '';
  let stderr = '';

  proc.stdout.on('data', (d) => (stdout += d.toString()));
  proc.stderr.on('data', (d) => (stderr += d.toString()));

  proc.on('close', (code) => {
    if (code !== 0 || !stdout.trim()) {
      return res.status(500).json({
        error: 'No se pudo analizar el enlace. Verifica que sea público o válido.',
        detail: stderr.slice(0, 300)
      });
    }
    try {
      const data = JSON.parse(stdout.trim().split('\n')[0]);
      res.json({
        title: data.title || 'Video sin título',
        thumbnail: data.thumbnail || '',
        duration: data.duration_string || '',
        uploader: data.uploader || data.channel || '',
        webpage_url: data.webpage_url || url,
        extractor: data.extractor_key || ''
      });
    } catch (e) {
      res.status(500).json({ error: 'Error leyendo metadatos del video.' });
    }
  });
});

// 2. Buscador integrado para NovaCat (YouTube sin anuncios)
app.get('/api/search', (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) return res.status(400).json({ error: 'Escribe algo para buscar' });

  const args = ['--flat-playlist', '--dump-json', '--no-warnings', `ytsearch8:${q}`];
  const proc = spawn('yt-dlp', args);

  let stdout = '';
  proc.stdout.on('data', (d) => (stdout += d.toString()));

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

// 3. Descarga directa en MP4 (H.264 compatible con iPhone) o MP3
app.get('/api/download', (req, res) => {
  const url = (req.query.url || '').trim();
  const format = (req.query.format || 'mp4').toLowerCase();
  const customTitle = sanitizeFilename(req.query.title);

  if (!url) return res.status(400).send('Falta la URL');

  const jobId = `novadm_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const outTemplate = path.join(TMP_DIR, `${jobId}.%(ext)s`);

  let args = ['--no-playlist', '--no-warnings', '-o', outTemplate];

  if (format === 'mp3') {
    args.push('-f', 'bestaudio/best', '-x', '--audio-format', 'mp3', '--audio-quality', '0', url);
  } else {
    // Prioriza H.264 (avc1) + AAC (mp4a) para que iPhone lo guarde y reproduzca sin fallos
    args.push(
      '-f',
      'bestvideo[vcodec^=avc1][ext=mp4]+bestaudio[acodec^=mp4a]/best[ext=mp4]/best',
      '--merge-output-format',
      'mp4',
      url
    );
  }

  const proc = spawn('yt-dlp', args);
  let stderr = '';
  proc.stderr.on('data', (d) => (stderr += d.toString()));

  proc.on('close', (code) => {
    const files = fs.readdirSync(TMP_DIR).filter((f) => f.startsWith(jobId));
    if (code !== 0 || files.length === 0) {
      return res.status(500).send(`Error al descargar: ${stderr.slice(0, 250)}`);
    }

    const filePath = path.join(TMP_DIR, files[0]);
    const ext = path.extname(files[0]) || (format === 'mp3' ? '.mp3' : '.mp4');
    const downloadName = `${customTitle}${ext}`;

    res.download(filePath, downloadName, () => {
      fs.unlink(filePath, () => {});
    });
  });
});

app.listen(PORT, () => {
  console.log(`NovaDM iOS corriendo en puerto ${PORT}`);
});
