#!/usr/bin/env node
/**
 * Work Mode x Listening Room 本地氛围播放器服务
 *
 * - 提供 browser/ 静态页面
 * - 监听 audio/ 目录：新增/变更的 FLAC、MP3 自动做情绪分析，删除自动移出曲库
 * - 已分析过的文件按 (mtime, size) 命中 out/library-cache.json，不重复扫描
 * - /api/state 返回曲库快照，/api/events 通过 SSE 实时推送，/api/audio/:id 支持 Range 流式播放
 *
 * 环境变量:
 *   PORT        监听端口 (默认 8080)
 *   HOST        监听地址 (默认 127.0.0.1)
 *   AUDIO_DIR   音频目录 (默认 <项目根>/audio)
 *   CACHE_PATH  分析缓存路径 (默认 <项目根>/out/library-cache.json)
 */
import { createServer } from 'node:http';
import { createReadStream, existsSync, watch as fsWatch, statSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { analyzeLvw } from './lvw-analyzer.js';
import { dispose } from './lvw-inferencer.js';
import { readLyricsFromFile } from './lyrics.js';
import { readAudioMetadata } from './metadata.js';
import { measureFileLoudness } from './loudness.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const BROWSER_DIR = join(ROOT, 'browser');
const AUDIO_DIR = resolve(process.env.AUDIO_DIR || join(ROOT, 'audio'));
const CACHE_PATH = resolve(process.env.CACHE_PATH || join(ROOT, 'out', 'library-cache.json'));
const LEGACY_RESULT = join(ROOT, 'out', 'lvw-result.json');
const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '127.0.0.1';

/** 当前分析链路支持的格式（decoders.js 支持 FLAC / MP3） */
const AUDIO_EXT = new Set(['.flac', '.mp3']);
const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

/** relPath -> entry; entry = { id, relPath, absPath, name, mtimeMs, size, analysis } */
const library = new Map();
const byId = new Map();

/** relPath -> { mtimeMs, size, error } */
const failures = new Map();

/** 分析队列（串行，避免多个 WASM 推理互相抢占 CPU） */
const queue = [];
const pending = new Set();
let currentJob = null;
let workerRunning = false;

/** id -> { sig, data } 内嵌歌词缓存，sig = mtimeMs:size 用于失效 */
const lyricsCache = new Map();

/** id -> { sig, data } 内嵌曲目信息与封面缓存，sig = mtimeMs:size 用于失效 */
const metadataCache = new Map();

let cache = { version: 1, entries: {} };
let cacheDirty = false;
let saveTimer = null;
let saving = null;

let revision = 0;
let syncing = null;
let syncAgain = false;
const sseClients = new Set();

const toPosix = (p) => p.split(sep).join('/');
const idOf = (relPath) => createHash('sha1').update(relPath).digest('hex').slice(0, 16);

function stripAnalysis(r) {
  return {
    meta: r.meta,
    loudness: r.loudness,
    tempo: r.tempo,
    emotion: r.emotion,
    moodTags: r.moodTags,
    genres: r.genres,
    dynamics: r.dynamics,
    quality: r.quality,
  };
}

function makeEntry(relPath, absPath, info, analysis) {
  const id = idOf(relPath);
  return {
    id,
    relPath,
    absPath,
    name: basename(relPath),
    mtimeMs: info.mtimeMs,
    size: info.size,
    analysis,
  };
}

// ---------------------------------------------------------------------------
// 缓存
// ---------------------------------------------------------------------------

/** 首次启动且没有缓存时，复用 out/lvw-result.json 中已有的历史分析结果 */
async function loadCache() {
  if (existsSync(CACHE_PATH)) {
    try {
      const parsed = JSON.parse(await readFile(CACHE_PATH, 'utf8'));
      if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === 'object') {
        cache = parsed;
        return;
      }
    } catch (err) {
      console.warn(`[cache] 缓存读取失败，将重新生成: ${err.message}`);
    }
  }

  if (!existsSync(LEGACY_RESULT)) return;

  try {
    const legacy = JSON.parse(await readFile(LEGACY_RESULT, 'utf8'));
    let seeded = 0;
    for (const r of legacy.results || []) {
      const rawPath = r.file || r.name;
      if (!rawPath) continue;
      const abs = resolve(rawPath);
      const rel = toPosix(relative(AUDIO_DIR, abs));
      if (!rel || rel.startsWith('..') || !AUDIO_EXT.has(extname(rel).toLowerCase())) continue;
      try {
        const s = await stat(abs);
        if (!s.isFile()) continue;
        cache.entries[rel] = {
          mtimeMs: s.mtimeMs,
          size: s.size,
          analysis: stripAnalysis(r),
        };
        seeded++;
      } catch {
        // 文件已不存在，跳过
      }
    }
    if (seeded > 0) {
      console.log(`[cache] 已从 out/lvw-result.json 导入 ${seeded} 首历史分析结果`);
      cacheDirty = true;
      scheduleSave();
    }
  } catch (err) {
    console.warn(`[cache] 导入历史分析结果失败: ${err.message}`);
  }
}

function scheduleSave() {
  cacheDirty = true;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void saveCache();
  }, 400);
}

async function saveCache() {
  if (saving) {
    scheduleSave();
    return saving;
  }
  if (!cacheDirty) return;

  cacheDirty = false;
  saving = (async () => {
    try {
      await mkdir(dirname(CACHE_PATH), { recursive: true });
      const entries = {};
      for (const [rel, e] of library) {
        entries[rel] = { mtimeMs: e.mtimeMs, size: e.size, analysis: e.analysis };
      }
      const payload = JSON.stringify(
        { version: 1, savedAt: new Date().toISOString(), entries },
        null,
        2
      );
      const tmp = `${CACHE_PATH}.tmp`;
      await writeFile(tmp, payload, 'utf8');
      await rename(tmp, CACHE_PATH);
    } catch (err) {
      cacheDirty = true;
      console.warn(`[cache] 保存失败: ${err.message}`);
    }
  })();

  try {
    await saving;
  } finally {
    saving = null;
  }
}

// ---------------------------------------------------------------------------
// 目录扫描 / 增量分析
// ---------------------------------------------------------------------------

async function collectAudioFiles() {
  const out = new Map();

  async function walk(dir) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(abs);
        continue;
      }
      if (!ent.isFile()) continue;
      if (!AUDIO_EXT.has(extname(ent.name).toLowerCase())) continue;
      try {
        const s = await stat(abs);
        if (!s.isFile()) continue;
        const rel = toPosix(relative(AUDIO_DIR, abs));
        out.set(rel, { absPath: abs, mtimeMs: s.mtimeMs, size: s.size });
      } catch {
        // 文件在扫描过程中被删除
      }
    }
  }

  await walk(AUDIO_DIR);
  return out;
}

function enqueue(relPath, info) {
  if (pending.has(relPath)) return;
  pending.add(relPath);
  queue.push({
    relPath,
    absPath: info.absPath,
    mtimeMs: info.mtimeMs,
    size: info.size,
    kind: 'analyze',
  });
  bump();
  void processQueue();
}

/** 旧缓存缺少 loudness 字段时，只补测响度（无需重新跑模型推理） */
function enqueueLoudness(relPath, info) {
  if (pending.has(relPath)) return;
  pending.add(relPath);
  queue.push({
    relPath,
    absPath: info.absPath,
    mtimeMs: info.mtimeMs,
    size: info.size,
    kind: 'loudness',
  });
  bump();
  void processQueue();
}

/**
 * 将磁盘上的 audio/ 与内存曲库对齐：
 * - 仅新增或 (mtime, size) 变化的文件需要重新分析
 * - 缺失的文件从曲库中移除
 */
async function syncLibrary() {
  if (syncing) {
    syncAgain = true;
    return syncing;
  }

  syncing = (async () => {
    do {
      syncAgain = false;
      const files = await collectAudioFiles();
      let changed = false;

      // 1. 删除的文件
      for (const rel of [...library.keys()]) {
        if (!files.has(rel)) {
          const old = library.get(rel);
          library.delete(rel);
          if (old) {
            byId.delete(old.id);
            lyricsCache.delete(old.id);
            metadataCache.delete(old.id);
          }
          delete cache.entries[rel];
          cacheDirty = true;
          changed = true;
          console.log(`[sync] 移除: ${rel}`);
        }
      }
      for (const rel of [...failures.keys()]) {
        if (!files.has(rel)) {
          failures.delete(rel);
          changed = true;
        }
      }
      for (const rel of [...pending]) {
        if (!files.has(rel) && (!currentJob || currentJob.relPath !== rel)) {
          const i = queue.findIndex((j) => j.relPath === rel);
          if (i >= 0) queue.splice(i, 1);
          pending.delete(rel);
          changed = true;
        }
      }

      // 2. 新增 / 变更的文件
      for (const [rel, info] of files) {
        const existing = library.get(rel);
        const fail = failures.get(rel);

        if (existing && existing.mtimeMs === info.mtimeMs && existing.size === info.size) continue;
        if (fail && fail.mtimeMs === info.mtimeMs && fail.size === info.size) continue;
        if (pending.has(rel)) continue;

        // 文件内容变化：先丢弃旧结果
        if (existing) {
          library.delete(rel);
          byId.delete(existing.id);
          changed = true;
        }
        if (fail) failures.delete(rel);

        const cached = cache.entries[rel];
        if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size && cached.analysis) {
          const entry = makeEntry(rel, info.absPath, info, cached.analysis);
          library.set(rel, entry);
          byId.set(entry.id, entry);
          changed = true;
          if (cached.analysis.loudness === undefined) enqueueLoudness(rel, info);
          continue;
        }

        // 缓存过期或不存在：排入分析队列
        if (cached) {
          delete cache.entries[rel];
          cacheDirty = true;
        }
        enqueue(rel, info);
      }

      if (changed) {
        cacheDirty = true;
        scheduleSave();
        bump();
      }
    } while (syncAgain);
  })()
    .catch((err) => {
      console.error('[sync] 同步失败:', err);
    })
    .finally(() => {
      syncing = null;
    });

  return syncing;
}

async function backfillLoudness(job) {
  try {
    const before = await stat(job.absPath).catch(() => null);
    if (!before || !before.isFile()) return;
    if (before.mtimeMs !== job.mtimeMs || before.size !== job.size) return;

    let loudness = null;
    try {
      loudness = await measureFileLoudness(job.absPath);
    } catch (err) {
      console.warn(`[loudness] ${job.relPath} 响度测量失败: ${err?.message || err}`);
      loudness = null;
    }

    // 测量期间文件被修改/删除：放弃，交由后续 sync 处理
    const after = await stat(job.absPath).catch(() => null);
    if (!after || !after.isFile() || after.mtimeMs !== job.mtimeMs || after.size !== job.size) return;

    const entry = library.get(job.relPath);
    if (!entry || entry.mtimeMs !== after.mtimeMs || entry.size !== after.size) return;
    entry.analysis = { ...entry.analysis, loudness };
    const cached = cache.entries[job.relPath];
    if (cached && cached.analysis && cached.mtimeMs === after.mtimeMs && cached.size === after.size) {
      cached.analysis = { ...cached.analysis, loudness };
    }
    cacheDirty = true;
    scheduleSave();
    bump();
    if (loudness) {
      console.log(`[loudness] ${job.relPath} -> ${loudness.lufs} LUFS, gain ${loudness.gainDb} dB`);
    }
  } catch (err) {
    console.warn(`[loudness] ${job.relPath} 补测异常: ${err?.message || err}`);
  }
}

async function processQueue() {
  if (workerRunning) return;
  workerRunning = true;

  try {
    while (queue.length > 0) {
      const job = queue.shift();
      currentJob = job;
      bump();

      try {
        if (job.kind === 'loudness') {
          await backfillLoudness(job);
          continue;
        }
        const before = await stat(job.absPath).catch(() => null);
        if (!before || !before.isFile()) continue;
        // 入队后文件又被修改：跳过本次，由后续 sync 以最新 stat 重新排队
        if (before.mtimeMs !== job.mtimeMs || before.size !== job.size) continue;

        const raw = await analyzeLvw(job.absPath);

        // 分析期间文件被删除或再次修改：丢弃结果，稍后重新同步
        const after = await stat(job.absPath).catch(() => null);
        if (!after || !after.isFile() || after.mtimeMs !== job.mtimeMs || after.size !== job.size) {
          continue;
        }

        const analysis = stripAnalysis(raw);
        const entry = makeEntry(
          job.relPath,
          job.absPath,
          { mtimeMs: after.mtimeMs, size: after.size },
          analysis
        );
        library.set(job.relPath, entry);
        byId.set(entry.id, entry);
        failures.delete(job.relPath);
        cache.entries[job.relPath] = {
          mtimeMs: after.mtimeMs,
          size: after.size,
          analysis,
        };
        cacheDirty = true;
        scheduleSave();
        bump();
        console.log(
          `[scan] ${job.relPath} -> ${analysis.emotion.label} ` +
            `(V ${analysis.emotion.valence}, A ${analysis.emotion.arousal})`
        );
      } catch (err) {
        const stillExists = await stat(job.absPath).then((s) => s.isFile()).catch(() => false);
        if (stillExists) {
          failures.set(job.relPath, {
            mtimeMs: job.mtimeMs,
            size: job.size,
            error: err?.message || String(err),
          });
          console.warn(`[scan] ${job.relPath} 分析失败: ${err?.message || err}`);
          bump();
        }
      } finally {
        pending.delete(job.relPath);
        currentJob = null;
        bump();
        // 捕获分析期间发生的文件变化
        scheduleSync(80);
      }
    }
  } finally {
    workerRunning = false;
    currentJob = null;
    bump();
  }
}

// ---------------------------------------------------------------------------
// 状态快照 / SSE
// ---------------------------------------------------------------------------

function snapshot() {
  const tracks = [...library.values()]
    .sort((a, b) => a.relPath.localeCompare(b.relPath, 'zh-Hans-CN'))
    .map((e) => ({
      id: e.id,
      path: e.relPath,
      name: e.name,
      size: e.size,
      mtimeMs: e.mtimeMs,
      audioUrl: `/api/audio/${e.id}`,
      ...e.analysis,
    }));

  return {
    revision,
    scanning: {
      active: Boolean(currentJob || queue.length > 0),
      kind: currentJob ? currentJob.kind || 'analyze' : null,
      current: currentJob ? basename(currentJob.relPath) : null,
      queued: queue.length,
    },
    tracks,
    failures: [...failures.entries()].map(([rel, f]) => ({
      path: rel,
      name: basename(rel),
      error: f.error,
    })),
  };
}

function bump() {
  revision++;
  if (sseClients.size === 0) return;
  const payload = `event: state\ndata: ${JSON.stringify(snapshot())}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

// ---------------------------------------------------------------------------
// HTTP 处理
// ---------------------------------------------------------------------------

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendText(res, status, text) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

function openEvents(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 2000\n\n');
  res.write(`event: state\ndata: ${JSON.stringify(snapshot())}\n\n`);
  sseClients.add(res);
  req.on('close', () => {
    sseClients.delete(res);
  });
}

function serveAudio(req, res, id) {
  const entry = byId.get(id);
  if (!entry) return sendJson(res, 404, { error: 'Not Found' });

  let st;
  try {
    st = statSync(entry.absPath);
  } catch {
    return sendJson(res, 404, { error: 'Not Found' });
  }
  if (!st.isFile()) return sendJson(res, 404, { error: 'Not Found' });

  const ext = extname(entry.absPath).toLowerCase();
  const mime = ext === '.flac' ? 'audio/flac' : 'audio/mpeg';
  const total = st.size;
  const baseHeaders = {
    'Content-Type': mime,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  };
  const range = req.headers.range;

  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (!m || (m[1] === '' && m[2] === '')) {
      res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${total}` });
      return res.end();
    }

    let start;
    let end;
    if (m[1] === '') {
      const suffix = Number(m[2]);
      if (!Number.isFinite(suffix) || suffix <= 0) {
        res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${total}` });
        return res.end();
      }
      start = Math.max(0, total - suffix);
      end = total - 1;
    } else {
      start = Number(m[1]);
      end = m[2] === '' ? total - 1 : Math.min(Number(m[2]), total - 1);
    }

    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
      res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${total}` });
      return res.end();
    }

    res.writeHead(206, {
      ...baseHeaders,
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': end - start + 1,
    });
    if (req.method === 'HEAD') return res.end();
    createReadStream(entry.absPath, { start, end })
      .on('error', () => res.destroy())
      .pipe(res);
    return;
  }

  res.writeHead(200, { ...baseHeaders, 'Content-Length': total });
  if (req.method === 'HEAD') return res.end();
  createReadStream(entry.absPath)
    .on('error', () => res.destroy())
    .pipe(res);
}

async function getLyrics(entry) {
  const sig = `${entry.mtimeMs}:${entry.size}`;
  const cached = lyricsCache.get(entry.id);
  if (cached && cached.sig === sig) return cached.data;

  const data = await readLyricsFromFile(entry.absPath);
  if (data) lyricsCache.set(entry.id, { sig, data });
  else lyricsCache.delete(entry.id);
  return data;
}

async function serveLyrics(res, id) {
  const entry = byId.get(id);
  if (!entry) return sendJson(res, 404, { error: 'Not Found' });

  let st;
  try {
    st = statSync(entry.absPath);
  } catch {
    return sendJson(res, 404, { error: 'Not Found' });
  }
  if (!st.isFile()) return sendJson(res, 404, { error: 'Not Found' });

  const data = await getLyrics(entry);
  if (!data || !data.lines.length) {
    return sendJson(res, 404, { id, error: 'No embedded lyrics' });
  }
  return sendJson(res, 200, {
    id,
    format: data.format,
    synced: data.synced,
    meta: data.meta,
    lines: data.lines,
  });
}

async function getMetadata(entry) {
  const sig = `${entry.mtimeMs}:${entry.size}`;
  const cached = metadataCache.get(entry.id);
  if (cached && cached.sig === sig) return cached.data;

  const data = await readAudioMetadata(entry.absPath);
  if (data) metadataCache.set(entry.id, { sig, data });
  else metadataCache.delete(entry.id);
  return data;
}

async function serveMetadata(res, id) {
  const entry = byId.get(id);
  if (!entry) return sendJson(res, 404, { error: 'Not Found' });

  let st;
  try {
    st = statSync(entry.absPath);
  } catch {
    return sendJson(res, 404, { error: 'Not Found' });
  }
  if (!st.isFile()) return sendJson(res, 404, { error: 'Not Found' });

  const data = await getMetadata(entry);
  return sendJson(res, 200, {
    id,
    title: data?.title || '',
    artist: data?.artist || '',
    album: data?.album || '',
    year: data?.year || '',
    genre: data?.genre || '',
    hasCover: Boolean(data?.cover?.data?.length),
    coverUrl: data?.cover?.data?.length ? `/api/cover/${id}?v=${Math.round(entry.mtimeMs)}` : null,
  });
}

async function serveCover(req, res, id) {
  const entry = byId.get(id);
  if (!entry) return sendJson(res, 404, { error: 'Not Found' });

  let st;
  try {
    st = statSync(entry.absPath);
  } catch {
    return sendJson(res, 404, { error: 'Not Found' });
  }
  if (!st.isFile()) return sendJson(res, 404, { error: 'Not Found' });

  const data = await getMetadata(entry);
  const cover = data?.cover;
  if (!cover || !cover.data || !cover.data.length) {
    return sendJson(res, 404, { error: 'No embedded cover' });
  }

  res.writeHead(200, {
    'Content-Type': cover.mime || 'image/jpeg',
    'Content-Length': cover.data.length,
    'Cache-Control': 'private, max-age=300',
  });
  if (req.method === 'HEAD') return res.end();
  res.end(cover.data);
}

async function serveStatic(req, res, pathname) {
  let rel;
  try {
    rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
  } catch {
    return sendText(res, 400, 'Bad Request');
  }
  if (!rel) rel = 'index.html';

  const abs = resolve(BROWSER_DIR, rel);
  if (abs !== BROWSER_DIR && !abs.startsWith(BROWSER_DIR + sep)) {
    return sendText(res, 403, 'Forbidden');
  }

  let st;
  try {
    st = await stat(abs);
  } catch {
    return sendText(res, 404, 'Not Found');
  }
  if (!st.isFile()) return sendText(res, 404, 'Not Found');

  const ext = extname(abs).toLowerCase();
  res.writeHead(200, {
    'Content-Type': STATIC_MIME[ext] || 'application/octet-stream',
    'Content-Length': st.size,
    'Cache-Control': 'no-cache',
  });
  if (req.method === 'HEAD') return res.end();
  createReadStream(abs)
    .on('error', () => res.destroy())
    .pipe(res);
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { error: 'Method Not Allowed' });
    }

    if (url.pathname === '/api/state') return sendJson(res, 200, snapshot());
    if (url.pathname === '/api/events') return openEvents(req, res);
    if (url.pathname.startsWith('/api/audio/')) {
      let id;
      try {
        id = decodeURIComponent(url.pathname.slice('/api/audio/'.length));
      } catch {
        return sendJson(res, 400, { error: 'Bad Request' });
      }
      return serveAudio(req, res, id);
    }
    if (url.pathname.startsWith('/api/lyrics/')) {
      let id;
      try {
        id = decodeURIComponent(url.pathname.slice('/api/lyrics/'.length));
      } catch {
        return sendJson(res, 400, { error: 'Bad Request' });
      }
      return await serveLyrics(res, id);
    }
    if (url.pathname.startsWith('/api/meta/')) {
      let id;
      try {
        id = decodeURIComponent(url.pathname.slice('/api/meta/'.length));
      } catch {
        return sendJson(res, 400, { error: 'Bad Request' });
      }
      return await serveMetadata(res, id);
    }
    if (url.pathname.startsWith('/api/cover/')) {
      let id;
      try {
        id = decodeURIComponent(url.pathname.slice('/api/cover/'.length));
      } catch {
        return sendJson(res, 400, { error: 'Bad Request' });
      }
      return await serveCover(req, res, id);
    }

    return await serveStatic(req, res, url.pathname);
  } catch (err) {
    console.error('[http] 请求处理失败:', err);
    if (!res.headersSent) sendJson(res, 500, { error: 'Internal Server Error' });
    else res.destroy();
  }
});

// ---------------------------------------------------------------------------
// 目录监听
// ---------------------------------------------------------------------------

let watcher = null;
let pollTimer = null;
let syncTimer = null;

function scheduleSync(delay = 300) {
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    syncTimer = null;
    void syncLibrary();
  }, delay);
}

function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(() => scheduleSync(0), 3000);
  pollTimer.unref?.();
}

function startWatcher() {
  try {
    watcher = fsWatch(AUDIO_DIR, { recursive: true }, () => scheduleSync(350));
    watcher.on('error', (err) => {
      console.warn(`[watch] 目录监听失败 (${err.message})，改用轮询`);
      try {
        watcher?.close();
      } catch {}
      watcher = null;
      startPolling();
    });
  } catch (err) {
    console.warn(`[watch] 无法监听目录 (${err.message})，改用轮询`);
    startPolling();
  }
}

// 心跳，保持 SSE 连接活跃
const heartbeat = setInterval(() => {
  for (const res of sseClients) {
    try {
      res.write(': ping\n\n');
    } catch {
      sseClients.delete(res);
    }
  }
}, 15000);
heartbeat.unref?.();

// ---------------------------------------------------------------------------
// 启动与退出
// ---------------------------------------------------------------------------

async function shutdown() {
  try {
    watcher?.close();
  } catch {}
  if (pollTimer) clearInterval(pollTimer);
  if (syncTimer) clearTimeout(syncTimer);
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  for (const res of sseClients) {
    try {
      res.end();
    } catch {}
  }
  sseClients.clear();
  await saveCache().catch(() => {});
  if (saving) await saving.catch(() => {});
  server.close();
  await dispose().catch(() => {});
}

async function main() {
  await mkdir(AUDIO_DIR, { recursive: true });
  await loadCache();
  await syncLibrary();
  if (cacheDirty) await saveCache();

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`端口 ${PORT} 已被占用。请关闭占用该端口的进程，或设置环境变量 PORT 换一个端口。`);
    } else {
      console.error('[server] 启动失败:', err);
    }
    process.exit(1);
  });

  server.listen(PORT, HOST, () => {
    console.log(`氛围播放器已启动: http://localhost:${PORT}`);
    console.log(`监听音频目录: ${AUDIO_DIR}`);
    console.log(`当前曲库: ${library.size} 首`);
    startWatcher();
  });

  process.on('SIGINT', () => {
    void shutdown().then(() => process.exit(0));
  });
  process.on('SIGTERM', () => {
    void shutdown().then(() => process.exit(0));
  });
}

main().catch((err) => {
  console.error('致命错误:', err);
  process.exit(1);
});
