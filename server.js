#!/usr/bin/env node
/**
 * 凉子极速看片台 v3 (Real-Time Multi-Track NLE Review Deck)
 * - HTTP Range streaming for separated multi-track media (A-Roll, B-Roll, RGBA WebM FX, Audio)
 * - Live EDL state persistence (tracks + clips + freehand red-circle annotations)
 * - Automatic diff generator against project_baseline.json for exact AI re-render / Jianying export
 * - LAN IP detection + ISO-18004 offline SVG QR code
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { URL } = require('url');
const { generateQRSvg } = require('./qr');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const ASSETS_DIR = path.join(ROOT, 'assets');
const PROJECTS_DIR = path.join(ROOT, 'data', 'projects');

const PORT = parseInt(process.env.PORT || process.argv[2] || '8910', 10);
const HOST = process.env.HOST || '0.0.0.0';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

function getLanIPv4() {
  const nets = os.networkInterfaces();
  const candidates = [];
  for (const [name, addrs] of Object.entries(nets)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      if (addr.address.startsWith('198.18.') || addr.address.startsWith('198.19.') || addr.address.startsWith('169.254.')) continue;
      const priority = name === 'en0' ? 0 : name.startsWith('en') ? 1 : 2;
      candidates.push({ name, address: addr.address, priority });
    }
  }
  candidates.sort((a, b) => a.priority - b.priority);
  return candidates.length > 0 ? candidates[0].address : '127.0.0.1';
}

function safeSlug(raw) {
  return String(raw || '').replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '');
}

function readJson(filePath, fallback) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); }
  catch { return fallback; }
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function fmtTc(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const mm = String(Math.floor(s / 60)).padStart(2, '0');
  const ss = String(Math.floor(s % 60)).padStart(2, '0');
  const cs = String(Math.floor((s - Math.floor(s)) * 100)).padStart(2, '0');
  return `${mm}:${ss}.${cs}`;
}

function listProjects() {
  if (!fs.existsSync(PROJECTS_DIR)) return [];
  return fs.readdirSync(PROJECTS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const slug = d.name;
      const pDir = path.join(PROJECTS_DIR, slug);
      const base = readJson(path.join(pDir, 'project.json'), { slug, title: slug, fps: 50, width: 1080, height: 1920, duration: 0, tracks: [] });
      return {
        slug,
        title: base.title || slug,
        fps: base.fps || 50,
        width: base.width || 1080,
        height: base.height || 1920,
        duration: base.duration || 0,
      };
    });
}

function computeDiffBrief(baseline, currentTracks, annotations) {
  const lines = [];
  lines.push(`# 多轨实时看片台 · 修改清单 (${baseline.title || baseline.slug})`);
  lines.push(`- 导出时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`);
  lines.push(`- 画布规范：${baseline.width || 1080}×${baseline.height || 1920} (9:16 · ${baseline.fps || 50}fps · 留 60px 左右出血)`);
  lines.push('');

  const baseMap = new Map();
  for (const t of (baseline.tracks || [])) {
    for (const c of (t.clips || [])) baseMap.set(c.id, { ...c, trackName: t.name });
  }
  const curMap = new Map();
  const trackChanges = [];
  for (const t of (currentTracks || [])) {
    const bt = (baseline.tracks || []).find((x) => x.id === t.id);
    if (bt) {
      if (t.visible === false) trackChanges.push(`- 轨道「${t.name}」已设为**隐藏**`);
      if (t.muted === true) trackChanges.push(`- 轨道「${t.name}」已设为**静音**`);
    }
    for (const c of (t.clips || [])) curMap.set(c.id, { ...c, trackName: t.name });
  }

  const clipChanges = [];
  // Deleted clips
  for (const [id, bc] of baseMap.entries()) {
    if (!curMap.has(id)) {
      // Check if split into id_a / id_b
      const splitChildren = [...curMap.keys()].filter((k) => k.startsWith(id + '_s'));
      if (splitChildren.length > 0) {
        const segs = splitChildren.map((k) => {
          const sc = curMap.get(k);
          return `${fmtTc(sc.start)}~${fmtTc(sc.end)}`;
        }).join(' + ');
        clipChanges.push({ time: bc.start, text: `**[${bc.trackName}] ${bc.label}**：已分割保留为 ${segs}` });
      } else {
        clipChanges.push({ time: bc.start, text: `**[${bc.trackName}] ${bc.label}** (${fmtTc(bc.start)}~${fmtTc(bc.end)})：**已删除**` });
      }
    }
  }

  // Modified or newly split clips
  for (const [id, cc] of curMap.entries()) {
    const bc = baseMap.get(id);
    if (!bc) continue;
    const diffs = [];
    if (Math.abs(cc.start - bc.start) >= 0.03 || Math.abs(cc.end - bc.end) >= 0.03) {
      diffs.push(`时间 ${fmtTc(bc.start)}~${fmtTc(bc.end)} → **${fmtTc(cc.start)}~${fmtTc(cc.end)}** (长 ${(cc.end - cc.start).toFixed(2)}s)`);
    }
    if (Math.abs((cc.srcStart || 0) - (bc.srcStart || 0)) >= 0.03) {
      diffs.push(`源入点 ${(bc.srcStart || 0).toFixed(2)}s → ${(cc.srcStart || 0).toFixed(2)}s`);
    }
    const bt = bc.transform || { xPct: 0, yPct: 0, scale: 1, opacity: 1 };
    const ct = cc.transform || { xPct: 0, yPct: 0, scale: 1, opacity: 1 };
    if (Math.abs(ct.xPct - bt.xPct) >= 0.3 || Math.abs(ct.yPct - bt.yPct) >= 0.3 || Math.abs(ct.scale - bt.scale) >= 0.02 || Math.abs(ct.opacity - bt.opacity) >= 0.02) {
      diffs.push(`画面变换 x=${Math.round(ct.xPct * 10.8)}px, y=${Math.round(ct.yPct * 19.2)}px, 缩放=${Math.round(ct.scale * 100)}%, 不透明度=${Math.round(ct.opacity * 100)}%`);
    }
    if (Math.abs((cc.volume ?? 1) - (bc.volume ?? 1)) >= 0.03) {
      diffs.push(`音量 ${Math.round((bc.volume ?? 1) * 100)}% → ${Math.round((cc.volume ?? 1) * 100)}%`);
    }
    if (Boolean(cc.disabled) !== Boolean(bc.disabled)) {
      diffs.push(cc.disabled ? '**已隐藏/停用（V键关闭，保留位置不出画面/声音）**' : '重新启用显示');
    }
    if (cc.memo) diffs.push(`备注：${cc.memo}`);
    if (diffs.length > 0) {
      clipChanges.push({ time: cc.start, text: `**[${cc.trackName}] ${cc.label}**：${diffs.join('；')}` });
    }
  }

  clipChanges.sort((a, b) => a.time - b.time);

  if (trackChanges.length > 0) {
    lines.push('## 轨道状态调整');
    lines.push(...trackChanges);
    lines.push('');
  }
  if (clipChanges.length > 0) {
    lines.push(`## 一、多轨时间线实际改动（共 ${clipChanges.length} 项）`);
    clipChanges.forEach((c, i) => lines.push(`${i + 1}. ${c.text}`));
    lines.push('');
  }

  const anns = (annotations || []).slice().sort((a, b) => (a.time || 0) - (b.time || 0));
  if (anns.length > 0) {
    lines.push(`## 二、画面画圈与文字意见（共 ${anns.length} 条）`);
    anns.forEach((a, i) => {
      const drawNote = a.strokes && a.strokes.length > 0 ? `（含 ${a.strokes.length} 笔红圈标注）` : '';
      lines.push(`${i + 1}. **[${fmtTc(a.time)}]${drawNote}** ${a.text}`);
    });
    lines.push('');
  }

  if (trackChanges.length === 0 && clipChanges.length === 0 && anns.length === 0) {
    lines.push('（当前时间线与原始版本一致，暂无改动或画圈意见。）');
  }
  return lines.join('\n');
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > 15 * 1024 * 1024) { reject(new Error('Body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function serveFile(req, res, filePath) {
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404);
    res.end('Not Found');
    return;
  }
  const stat = fs.statSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME[ext] || 'application/octet-stream';

  if (req.headers.range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
    if (!m) { res.writeHead(416); res.end(); return; }
    const start = m[1] ? parseInt(m[1], 10) : 0;
    const end = m[2] ? Math.min(parseInt(m[2], 10), stat.size - 1) : stat.size - 1;
    if (start > end || start >= stat.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      'Content-Type': contentType,
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Cache-Control': 'public, max-age=3600',
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': stat.size,
      'Accept-Ranges': 'bytes',
      'Cache-Control': ['.mp4', '.webm', '.m4a', '.mov'].includes(ext) ? 'public, max-age=3600' : 'no-store',
    });
    fs.createReadStream(filePath).pipe(res);
  }
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  const parsed = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = parsed.pathname;

  try {
    if (req.method === 'GET' && pathname === '/api/info') {
      const lanIp = getLanIPv4();
      return sendJson(res, 200, {
        name: '凉子极速看片台 v3',
        port: PORT,
        lanIp,
        lanUrl: `http://${lanIp}:${PORT}`,
        localUrl: `http://127.0.0.1:${PORT}`,
        projects: listProjects(),
      });
    }

    if (req.method === 'GET' && pathname === '/api/qr.svg') {
      const target = parsed.searchParams.get('text') || `http://${getLanIPv4()}:${PORT}`;
      res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(generateQRSvg(target, 8, 3));
      return;
    }

    // Load or Save Live Multi-Track EDL State
    const stMatch = /^\/api\/projects\/([^/]+)\/state$/.exec(pathname);
    if (stMatch) {
      const slug = safeSlug(decodeURIComponent(stMatch[1]));
      const pDir = path.join(PROJECTS_DIR, slug);
      if (!fs.existsSync(pDir)) return sendJson(res, 404, { error: 'Project not found' });
      const basePath = path.join(pDir, 'project_baseline.json');
      const projPath = path.join(pDir, 'project.json');
      const edlPath = path.join(pDir, 'edl_state.json');

      const baseline = readJson(fs.existsSync(basePath) ? basePath : projPath, null);
      if (!baseline) return sendJson(res, 404, { error: 'Missing project.json' });

      if (req.method === 'GET') {
        const saved = readJson(edlPath, null);
        return sendJson(res, 200, {
          baseline,
          tracks: saved?.tracks || baseline.tracks,
          annotations: saved?.annotations || [],
          updatedAt: saved?.updatedAt || null,
        });
      }
      if (req.method === 'POST' || req.method === 'PUT') {
        const body = JSON.parse((await readBody(req)) || '{}');
        const next = {
          tracks: Array.isArray(body.tracks) ? body.tracks : baseline.tracks,
          annotations: Array.isArray(body.annotations) ? body.annotations : [],
          updatedAt: new Date().toISOString(),
        };
        writeJson(edlPath, next);
        fs.writeFileSync(path.join(pDir, 'review_brief.md'), computeDiffBrief(baseline, next.tracks, next.annotations), 'utf8');
        return sendJson(res, 200, { ok: true, updatedAt: next.updatedAt });
      }
    }

    // Reset project back to original baseline
    const resetMatch = /^\/api\/projects\/([^/]+)\/reset$/.exec(pathname);
    if (req.method === 'POST' && resetMatch) {
      const slug = safeSlug(decodeURIComponent(resetMatch[1]));
      const pDir = path.join(PROJECTS_DIR, slug);
      const edlPath = path.join(pDir, 'edl_state.json');
      if (fs.existsSync(edlPath)) fs.unlinkSync(edlPath);
      return sendJson(res, 200, { ok: true });
    }

    // Export Markdown Diff Brief
    const briefMatch = /^\/api\/projects\/([^/]+)\/brief$/.exec(pathname);
    if (req.method === 'GET' && briefMatch) {
      const slug = safeSlug(decodeURIComponent(briefMatch[1]));
      const pDir = path.join(PROJECTS_DIR, slug);
      const baseline = readJson(path.join(pDir, 'project_baseline.json'), readJson(path.join(pDir, 'project.json'), null));
      if (!baseline) return sendJson(res, 404, { error: 'Not found' });
      const saved = readJson(path.join(pDir, 'edl_state.json'), { tracks: baseline.tracks, annotations: [] });
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(computeDiffBrief(baseline, saved.tracks, saved.annotations));
      return;
    }

    // Separated Multi-Track Media Serving (Range Streaming)
    const pmMatch = /^\/project-media\/([^/]+)\/(.+)$/.exec(pathname);
    if (req.method === 'GET' && pmMatch) {
      const slug = safeSlug(decodeURIComponent(pmMatch[1]));
      const subRel = path.normalize(decodeURIComponent(pmMatch[2])).replace(/^(\.\.[/\\])+/, '');
      const mediaBase = path.join(PROJECTS_DIR, slug, 'media');
      const fullPath = path.join(mediaBase, subRel);
      if (!fullPath.startsWith(mediaBase)) { res.writeHead(403); res.end('Forbidden'); return; }
      return serveFile(req, res, fullPath);
    }

    if (req.method === 'GET' && pathname.startsWith('/assets/')) {
      const fname = path.basename(decodeURIComponent(pathname.slice('/assets/'.length)));
      return serveFile(req, res, path.join(ASSETS_DIR, fname));
    }

    let rel = pathname === '/' ? '/index.html' : pathname;
    rel = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
    const pubPath = path.join(PUBLIC_DIR, rel);
    if (pubPath.startsWith(PUBLIC_DIR) && fs.existsSync(pubPath) && !fs.statSync(pubPath).isDirectory()) {
      return serveFile(req, res, pubPath);
    }

    res.writeHead(404);
    res.end('Not Found');
  } catch (err) {
    console.error('[ReviewDeck v3 Error]', err);
    sendJson(res, 500, { error: err.message || 'Internal Server Error' });
  }
});

server.listen(PORT, HOST, () => {
  const lanIp = getLanIPv4();
  console.log(`\n🎬 凉子极速看片台 v3 (真实多轨实时合成引擎) 已启动`);
  console.log(`   Mac 本机访问 : http://127.0.0.1:${PORT}`);
  console.log(`   手机同WiFi访问: http://${lanIp}:${PORT}\n`);
});
