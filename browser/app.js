/**
 * 氛围播放器前端
 *
 * 曲库来自服务端 /api/state 与 /api/events (SSE)：
 *   - audio/ 目录新增 FLAC/MP3 后，服务端增量分析情绪并推送，前端自动并入当前状态歌单
 *   - 文件删除后自动从曲库与队列移除
 * 播放基于「情绪效价/唤醒 + mood 标签 + 速度 + 动感/律动 + 风格」计算与当前工作状态的匹配度，并按匹配度排序
 */
const $ = (id) => document.getElementById(id);
const audio = $('audio');

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const prettyName = (name) => String(name ?? '').replace(/\.[^.\/\\]+$/, '');
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function fmt(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const s = Math.floor(sec % 60);
  const m = Math.floor(sec / 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function loadSetting(key, fallback = null) {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v;
  } catch {
    return fallback;
  }
}

function saveSetting(key, value) {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    // 隐私模式等场景下忽略
  }
}

// ---------------------------------------------------------------------------
// 工作状态定义
// ---------------------------------------------------------------------------
// v/a 为效价/唤醒目标点；tags 取自 LvW 的 56 个 mood 标签（仅使用实际存在的标签）

/**
 * 四个办公室工作状态（职场场景）对应的音乐画像
 *
 * 每个状态由以下维度定义，匹配度 = 效价/唤醒平面距离(46%) + mood 标签亲和度(26%)
 * + 速度适配(10%) + 动感/律动适配(12%) + 风格适配(6%)：
 *   v / a      目标效价/唤醒点（Russell 情绪环，0..1）
 *   tags       mood 标签权重（正=需要，负=排斥）
 *   tempo      目标 BPM 区间；dual=true 时同时接受半速（应对节拍跟踪的倍速估计）
 *   energy     目标动态能量（0..1，取 dynamics.energy / 0.22）
 *   rhythm     目标律动感（0..1，取 dynamics.rhythmic / 0.45）
 *   genres     偏好风格权重（0..1）
 */
const STATIONS = [
  {
    id: 'writing',
    name: '奋笔疾书',
    desc: '紧迫 · 推进 · 高能量',
    v: 0.43,
    a: 0.82,
    vaWeights: { v: 0.95, a: 1.2 },
    mix: { affect: 0.3, mood: 0.28, tempo: 0.14, dynamics: 0.2, genre: 0.08 },
    tags: {
      energetic: 1.2, fast: 1.0, action: 1.0, sport: 0.9, powerful: 0.8,
      heavy: 0.7, upbeat: 0.7, motivational: 0.6, epic: 0.5, groovy: 0.5,
      dramatic: 0.4, adventure: 0.4, hopeful: 0.3,
      soft: -0.9, ballad: -1.0, calm: -1.0, slow: -1.0, relaxing: -1.0,
      meditative: -1.0, dream: -0.6, sad: -0.3, romantic: -0.2,
    },
    tempo: { ideal: 145, lo: 105, hi: 175, dual: false },
    energy: 0.165,
    rhythm: 0.35,
    tolE: 0.14,
    tolR: 0.12,
    genres: { Rock: 1, Electronic: 0.7, 'Hip-Hop': 0.7, Pop: 0.5 },
  },
  {
    id: 'reflecting',
    name: '情绪回味',
    desc: '舒缓 · 感伤 · 内省',
    v: 0.41,
    a: 0.27,
    vaWeights: { v: 1.05, a: 1 },
    mix: { affect: 0.37, mood: 0.29, tempo: 0.1, dynamics: 0.16, genre: 0.08 },
    tags: {
      melancholic: 1.3, emotional: 1.2, sad: 0.9, ballad: 0.9, romantic: 0.8,
      deep: 0.7, melodic: 0.7, soft: 0.5, hopeful: 0.4, dream: 0.4,
      drama: 0.3, love: 0.3, dark: 0.3,
      energetic: -1.0, heavy: -0.8, party: -1.0, fun: -0.7, sport: -1.0,
      fast: -0.7, sexy: -0.5, upbeat: -0.5, advertising: -0.9, commercial: -0.9,
      funny: -0.6, action: -0.6, motivational: -0.4,
    },
    tempo: { ideal: 82, lo: 65, hi: 100, dual: true },
    energy: 0.145,
    rhythm: 0.325,
    tolE: 0.14,
    tolR: 0.12,
    genres: { Electronic: 0.4, Folk: 0.8, Rock: 0.2, 'Soul-RnB': 0.5, Pop: 0.4 },
  },
  {
    id: 'nap',
    name: '小憩',
    desc: '安静 · 柔和 · 安稳',
    v: 0.49,
    a: 0.14,
    vaWeights: { v: 0.8, a: 1.4 },
    mix: { affect: 0.34, mood: 0.28, tempo: 0.09, dynamics: 0.21, genre: 0.08 },
    tags: {
      soft: 1.3, calm: 1.2, relaxing: 1.2, dream: 1.0, meditative: 0.8,
      nature: 0.7, slow: 0.7, ballad: 0.5, soundscape: 0.5, background: 0.4,
      space: 0.4, romantic: 0.3, hopeful: 0.2,
      heavy: -1.2, energetic: -1.4, fast: -0.9, sport: -1.0, party: -1.2,
      action: -1.0, dramatic: -0.8, sad: -0.7, advertising: -0.9, sexy: -0.5,
      fun: -0.5, funny: -0.7, motivational: -0.5, powerful: -0.8, epic: -0.7,
      adventure: -0.8, groovy: -0.4, cool: -0.2,
    },
    tempo: { ideal: 68, lo: 55, hi: 85, dual: true },
    energy: 0.125,
    rhythm: 0.315,
    tolE: 0.14,
    tolR: 0.12,
    genres: { Folk: 0.6, Electronic: 0.4, Pop: 0.3 },
  },
  {
    id: 'coding',
    name: '分析&Coding',
    desc: '稳定律动 · 情绪平稳',
    v: 0.57,
    a: 0.44,
    vaWeights: { v: 1.05, a: 1 },
    mix: { affect: 0.27, mood: 0.23, tempo: 0.16, dynamics: 0.21, genre: 0.13 },
    tags: {
      groovy: 1.2, cool: 1.0, melodic: 0.6, upbeat: 0.6, fun: 0.5,
      summer: 0.6, travel: 0.5, hopeful: 0.5, soft: 0.3,
      energetic: -0.3, heavy: -0.7, party: -0.5, sport: -0.7, fast: -0.4,
      sad: -0.5, melancholic: -0.5, emotional: -0.3, advertising: -0.4,
      commercial: -0.3, funny: -0.2, drama: -0.4, action: -0.6,
      powerful: -0.4, motivational: -0.2, sexy: -0.2, epic: -0.4,
      ballad: -0.6, slow: -0.5, dream: -0.2,
    },
    tempo: { ideal: 118, lo: 85, hi: 150, dual: false },
    energy: 0.15,
    rhythm: 0.385,
    tolE: 0.14,
    tolR: 0.12,
    genres: { Electronic: 0.7, 'Hip-Hop': 0.8, 'Soul-RnB': 0.7, Pop: 0.6, Rock: 0.1, Folk: 0.2 },
  },
];

const QUAD = {
  Q1: { name: '欢快', icon: 'i-quad-q1' },
  Q2: { name: '紧张', icon: 'i-quad-q2' },
  Q3: { name: '沉静', icon: 'i-quad-q3' },
  Q4: { name: '平静', icon: 'i-quad-q4' },
};

const STATION_MATCH_THRESHOLD = 0.55;
const PLAYLIST_MIN_SIZE = 24;
const PLAYLIST_MAX_SIZE = 72;
const RECENT_QUEUE_LIMIT = 24;
const RECENT_EXPOSURE_SIZE = 5;
const AFFECT_RADIUS = 0.46;
const DEFAULT_STATION_MIX = {
  affect: 0.34,
  mood: 0.26,
  tempo: 0.12,
  dynamics: 0.2,
  genre: 0.08,
};

function sigmoid(x) {
  return 1 / (1 + Math.exp(-x));
}

function tempoFit(bpm, t) {
  if (!Number.isFinite(bpm) || bpm <= 0) return 0.5;
  const ideal = Number(t.ideal) || (t.lo + t.hi) / 2;
  const fitOne = (x) => {
    if (!(x > 0)) return 0;
    let rangeFit;
    if (x >= t.lo && x <= t.hi) rangeFit = 1;
    else {
      const d = x < t.lo ? t.lo - x : x - t.hi;
      rangeFit = Math.exp(-0.5 * Math.pow(d / 14, 2));
    }
    const centerFit = Math.exp(
      -0.5 * Math.pow(Math.log2(x / ideal) / 0.24, 2)
    );
    return 0.8 * rangeFit + 0.2 * centerFit;
  };
  return t.dual
    ? Math.max(fitOne(bpm), fitOne(bpm / 2), fitOne(bpm * 2))
    : fitOne(bpm);
}

function moodFitForStation(track, s) {
  let positive = 0;
  let negative = 0;
  for (const m of track.moodTags || []) {
    const tag = m?.tag;
    if (!tag) continue;
    const w = Number(s.tags?.[tag] ?? 0);
    const score = Number(m.score);
    if (!w || !Number.isFinite(score) || score <= 0) continue;
    if (w > 0) positive += w * score;
    else negative += -w * score;
  }
  const net = positive - 1.25 * negative;
  return {
    fit: sigmoid((net - 0.15) / 2.1),
    conflict: clamp((negative - 0.35) / 2.4, 0, 1),
    positive,
    negative,
  };
}

/**
 * 曲目与工作状态的匹配度 (0..1)
 * 情绪椭圆距离 + mood 正负分离/冲突惩罚 + 速度区间与中心偏好
 * + 指数动态拟合 + 流派偏好，并叠加数据完整度置信因子。
 */
function stationScoreDetailed(track, s) {
  const e = track.emotion || {};
  const v = clamp(Number(e.valence ?? 0.5), 0, 1);
  const a = clamp(Number(e.arousal ?? 0.5), 0, 1);
  const vw = Number(s.vaWeights?.v ?? 1);
  const aw = Number(s.vaWeights?.a ?? 1);
  const affectDist = Math.hypot((v - s.v) * vw, (a - s.a) * aw);
  const affectFit = Math.exp(-0.5 * Math.pow(affectDist / AFFECT_RADIUS, 2));

  const mood = moodFitForStation(track, s);
  const tFit = tempoFit(Number(track.tempo?.bpm), s.tempo);

  const energy = Number(track.dynamics?.energy ?? s.energy);
  const rhythm = Number(track.dynamics?.rhythmic ?? s.rhythm);
  const energyDelta = (energy - s.energy) / Math.max(0.04, s.tolE);
  const rhythmDelta = (rhythm - s.rhythm) / Math.max(0.03, s.tolR);
  const energyFit = Math.exp(-energyDelta * energyDelta);
  const rhythmFit = Math.exp(-rhythmDelta * rhythmDelta);
  const dynamicsFit = 0.55 * energyFit + 0.45 * rhythmFit;

  let g = 0;
  for (const x of track.genres || []) {
    g += (s.genres?.[x.genre] ?? 0) * (Number(x.p) || 0);
  }
  const genreFit = clamp(g, 0, 1);

  const mix = s.mix || DEFAULT_STATION_MIX;
  const raw =
    mix.affect * affectFit +
    mix.mood * mood.fit +
    mix.tempo * tFit +
    mix.dynamics * dynamicsFit +
    mix.genre * genreFit;

  const hasAffect =
    e.valence != null &&
    e.arousal != null &&
    Number.isFinite(Number(e.valence)) &&
    Number.isFinite(Number(e.arousal));
  const hasMood = Array.isArray(track.moodTags) && track.moodTags.length > 0;
  const hasTempo = Number(track.tempo?.bpm) > 0;
  const hasDynamics =
    track.dynamics != null &&
    Number.isFinite(Number(track.dynamics.energy)) &&
    Number.isFinite(Number(track.dynamics.rhythmic));
  const hasGenre = Array.isArray(track.genres) && track.genres.length > 0;
  const availability =
    (hasAffect ? 1 : 0) +
    (hasMood ? 1 : 0) +
    (hasTempo ? 1 : 0) +
    (hasDynamics ? 1 : 0) +
    (hasGenre ? 1 : 0);
  const confidence = 0.82 + 0.18 * (availability / 5);
  const conflictFactor = 1 - 0.28 * mood.conflict;
  const score = clamp(raw * conflictFactor * confidence, 0, 1);

  return {
    score,
    parts: {
      affect: affectFit,
      mood: mood.fit,
      tempo: tFit,
      dynamics: dynamicsFit,
      genre: genreFit,
      conflict: mood.conflict,
    },
  };
}

function stationScore(track, s) {
  return stationScoreDetailed(track, s).score;
}

// ---------------------------------------------------------------------------
// 相邻曲目平滑（避免歌单内相邻两首差异过大）
// ---------------------------------------------------------------------------

const moodVecCache = new WeakMap();

function getMoodVec(track) {
  let vec = moodVecCache.get(track);
  if (vec) return vec;
  vec = new Map();
  for (const m of track.moodTags || []) {
    if (!m || !m.tag) continue;
    const s = Number(m.score);
    if (Number.isFinite(s)) vec.set(m.tag, s);
  }
  moodVecCache.set(track, vec);
  return vec;
}

/** 速度距离：允许倍速/半速等价（与 tempoFit 的双速兼容一致） */
function tempoDistance(a, b) {
  const x = Number(a);
  const y = Number(b);
  if (!(x > 0) || !(y > 0)) return 0.5;
  const d = (p, q) => Math.abs(Math.log2(p / q));
  return clamp(Math.min(d(x, y), d(x, y * 2), d(x, y / 2)) / 0.7, 0, 1);
}

function moodTagDistance(a, b) {
  const va = getMoodVec(a);
  const vb = getMoodVec(b);
  if (!va.size || !vb.size) return 0.5;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (const [tag, x] of va) {
    na += x * x;
    const y = vb.get(tag);
    if (y) dot += x * y;
  }
  for (const x of vb.values()) nb += x * x;
  if (!na || !nb) return 0.5;
  return clamp(1 - dot / Math.sqrt(na * nb), 0, 1);
}

/**
 * 两首曲目的听感距离 (0..1，越大差异越大)
 * 由效价/唤醒、动态能量、律动、速度、mood 标签分布加权得到
 */
function trackDistance(a, b) {
  const ea = a.emotion || {};
  const eb = b.emotion || {};
  const dv = Number(ea.valence ?? 0.5) - Number(eb.valence ?? 0.5);
  const da = Number(ea.arousal ?? 0.5) - Number(eb.arousal ?? 0.5);
  const affect = clamp(Math.hypot(dv, da) / 0.6, 0, 1);
  const energy = clamp(
    Math.abs(Number(a.dynamics?.energy ?? 0.14) - Number(b.dynamics?.energy ?? 0.14)) / 0.08,
    0,
    1
  );
  const rhythm = clamp(
    Math.abs(Number(a.dynamics?.rhythmic ?? 0.34) - Number(b.dynamics?.rhythmic ?? 0.34)) / 0.08,
    0,
    1
  );
  const tempo = tempoDistance(a.tempo?.bpm, b.tempo?.bpm);
  const tags = moodTagDistance(a, b);
  return 0.34 * affect + 0.2 * energy + 0.18 * rhythm + 0.16 * tempo + 0.12 * tags;
}

function pickWeighted(items, weightOf) {
  if (!items.length) return null;
  let total = 0;
  const weights = items.map((item) => {
    const w = Math.max(0, Number(weightOf(item)) || 0);
    total += w;
    return w;
  });
  if (total <= 0) return items[Math.floor(Math.random() * items.length)];
  let r = Math.random() * total;
  for (let i = 0; i < items.length; i++) {
    r -= weights[i];
    if (r <= 0) return items[i];
  }
  return items[items.length - 1];
}

function getRecentQueueIds(stationId) {
  try {
    const parsed = JSON.parse(loadSetting(`moodflow:recent:${stationId}`, '[]'));
    return Array.isArray(parsed)
      ? parsed.filter((id) => typeof id === 'string').slice(0, RECENT_QUEUE_LIMIT)
      : [];
  } catch {
    return [];
  }
}

function rememberQueueExposure(stationId, entries) {
  const ids = entries
    .map((q) => q?.track?.id)
    .filter((id) => typeof id === 'string' && id.length > 0);
  if (!ids.length) return;
  const recent = getRecentQueueIds(stationId);
  const fresh = ids.filter((id, i) => ids.indexOf(id) === i);
  const merged = [...fresh, ...recent.filter((id) => !fresh.includes(id))].slice(
    0,
    RECENT_QUEUE_LIMIT
  );
  saveSetting(`moodflow:recent:${stationId}`, JSON.stringify(merged));
}

function selectPlaylistPool(scored, keepTrackId) {
  const n = scored.length;
  if (!n) return [];
  const top = scored[0].score;
  const floor = Math.max(0.45, Math.min(STATION_MATCH_THRESHOLD, top - 0.25));
  const minSize = Math.min(PLAYLIST_MIN_SIZE, n);
  let pool = scored.filter((x) => x.score >= floor).slice(0, PLAYLIST_MAX_SIZE);
  if (pool.length < minSize) pool = scored.slice(0, minSize);
  if (keepTrackId && !pool.some((x) => x.track.id === keepTrackId)) {
    const kept = scored.find((x) => x.track.id === keepTrackId);
    if (kept) {
      if (pool.length >= PLAYLIST_MAX_SIZE) pool = pool.slice(0, PLAYLIST_MAX_SIZE - 1);
      pool.push(kept);
    }
  }
  return pool;
}

function chooseSeedEntry(pool, recentIds) {
  const recent = new Set(recentIds || []);
  const windowSize = Math.min(14, pool.length);
  const seedWindow = pool.slice(0, windowSize);
  const fresh = seedWindow.filter((x) => !recent.has(x.track.id));
  const eligible = fresh.length ? fresh : seedWindow;
  const top = pool[0].score;
  return pickWeighted(eligible, (entry) => {
    const quality = Math.exp((entry.score - top) / 0.075);
    return quality * (recent.has(entry.track.id) ? 0.35 : 1);
  });
}

function randomizedSmoothTour(pool, seed, distance) {
  const remaining = pool.filter((x) => x !== seed);
  const out = [seed];
  const topScore = pool[0].score;
  const span = Math.max(0.08, topScore - pool[pool.length - 1].score);
  const noise = new Map(pool.map((x) => [x.track.id, Math.random()]));

  while (remaining.length) {
    const cur = out[out.length - 1].track;
    const rows = remaining.map((item) => ({
      item,
      d: distance(cur, item.track),
    }));
    rows.sort((a, b) => a.d - b.d || a.item.track.id.localeCompare(b.item.track.id));
    const bestD = rows[0].d;
    const shortlist = rows.filter((r) => r.d <= bestD + 0.085).slice(0, 6);
    let minCost = Infinity;
    for (const row of shortlist) {
      const qualityLoss = clamp((topScore - row.item.score) / span, 0, 1);
      row.cost =
        row.d +
        0.12 * qualityLoss +
        0.045 * (noise.get(row.item.track.id) ?? 0.5);
      if (row.cost < minCost) minCost = row.cost;
    }
    const chosen = pickWeighted(shortlist, (row) =>
      Math.exp(-(row.cost - minCost) / 0.035)
    );
    out.push(chosen.item);
    remaining.splice(remaining.indexOf(chosen.item), 1);
  }
  return out;
}

function polishSmoothTour(out, distance) {
  const n = out.length;
  const edgeMemo = new Map();
  const edgeByTrack = (a, b) => {
    if (!a || !b) return 0;
    if (a.id === b.id) return 0;
    const key = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`;
    let value = edgeMemo.get(key);
    if (value === undefined) {
      value = Math.pow(distance(a, b), 4);
      edgeMemo.set(key, value);
    }
    return value;
  };
  const edgeAt = (i, j) => edgeByTrack(out[i].track, out[j].track);

  let improved = true;
  let passes = 0;
  while (improved && passes++ < 8) {
    improved = false;
    for (let i = 0; i < n - 2; i++) {
      for (let j = i + 2; j < n; j++) {
        const before = edgeAt(i, i + 1) + (j + 1 < n ? edgeAt(j, j + 1) : 0);
        const after = edgeAt(i, j) + (j + 1 < n ? edgeAt(i + 1, j + 1) : 0);
        if (after + 1e-10 < before) {
          let l = i + 1;
          let r = j;
          while (l < r) {
            [out[l], out[r]] = [out[r], out[l]];
            l++;
            r--;
          }
          improved = true;
        }
      }
    }
  }

  for (let pass = 0; pass < 2; pass++) {
    let moved = false;
    for (let i = 1; i < n; i++) {
      const node = out[i];
      const prev = out[i - 1];
      const next = i + 1 < n ? out[i + 1] : null;
      const removeGain =
        edgeByTrack(prev.track, node.track) +
        (next ? edgeByTrack(node.track, next.track) : 0) -
        (next ? edgeByTrack(prev.track, next.track) : 0);
      out.splice(i, 1);
      let bestPos = i;
      let bestDelta = 0;
      for (let j = 1; j <= out.length; j++) {
        if (j === i) continue;
        const before = out[j - 1] || null;
        const after = j < out.length ? out[j] : null;
        const insertCost =
          edgeByTrack(before?.track, node.track) +
          (after ? edgeByTrack(node.track, after.track) : 0) -
          (before && after ? edgeByTrack(before.track, after.track) : 0);
        const delta = insertCost - removeGain;
        if (delta < bestDelta - 1e-10) {
          bestDelta = delta;
          bestPos = j;
        }
      }
      if (bestDelta < -1e-10) {
        out.splice(bestPos, 0, node);
        moved = true;
      } else {
        out.splice(i, 0, node);
      }
    }
    if (!moved) break;
  }
  return out;
}

/**
 * 生成一次平滑但不过早固定的歌单：
 * 1) 加权随机挑选高匹配起点，并避开最近曝光过的曲目
 * 2) 每步只在最近的平滑候选窗口中做受控随机选择
 * 3) 多次尝试后用 2-opt + 单曲重插降低整条路径的突变风险
 */
function buildSmoothQueue(pool, options = {}) {
  const n = pool.length;
  if (n <= 1) return pool.slice();

  const distMemo = new Map();
  const distance = (a, b) => {
    if (!a || !b || a.id === b.id) return 0;
    const key = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`;
    let value = distMemo.get(key);
    if (value === undefined) {
      value = trackDistance(a, b);
      distMemo.set(key, value);
    }
    return value;
  };

  let seed = options.seedId
    ? pool.find((x) => x.track.id === options.seedId)
    : null;
  if (!seed) seed = chooseSeedEntry(pool, options.recentIds);

  if (n === 2) {
    const other = pool.find((x) => x !== seed);
    return [seed, other];
  }

  const attempts = n >= 16 ? 4 : 2;
  let best = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const tour = randomizedSmoothTour(pool, seed, distance);
    polishSmoothTour(tour, distance);
    let sum = 0;
    let maxEdge = 0;
    for (let i = 0; i < n - 1; i++) {
      const d = distance(tour[i].track, tour[i + 1].track);
      const e = Math.pow(d, 4);
      sum += e;
      if (d > maxEdge) maxEdge = d;
    }
    const objective = sum + 2.4 * Math.pow(maxEdge, 4);
    if (!best || objective < best.objective - 1e-10) {
      best = { tour, objective };
    }
  }
  return best.tour;
}

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------

let tracks = [];
let trackMap = new Map();
let queue = []; // [{ track, score }]
let dataSignature = '';
let queueStationId = '';

let currentId = null;
let currentTrack = null;
let isPlaying = false;
let seeking = false;

// 音量、响度统一与小憩助眠音效
const NAP_VOLUME_FACTOR = 0.7; // 小憩状态：音量自动下调 30%
const NAP_DRY_GAIN = 0.9;
const NAP_WET_GAIN = 0.14;
const NAP_FILTER_HZ = 4200;
let userVolume = 0.8; // 用户音量滑块基准 (0..1)，不叠加曲目增益与状态系数
let audioCtx = null;
let gainNode = null;
let directGainNode = null;
let napDryGainNode = null;
let napWetGainNode = null;
let toneFilterNode = null;
let reverbNode = null;
let analyserNode = null;
let frequencyData = null;
let timeDomainData = null;

// Studio 信号监视器：仅在播放、页面可见且允许动态效果时持续绘制。
const visualMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
let visualRaf = 0;
let visualLastFrame = 0;
let visualStationId = '';
const visualBars = new Float32Array(32);
const visualEnvelope = new Array(72).fill(0);
const visualWaveHistory = [];

// 歌词视图状态
let lyricsOpen = false;
const lyricsCache = new Map(); // trackId -> data | null(无歌词)
let lyricsTrackId = null;
let lyricsData = null;
let lyricsLoading = false;
let lyricsError = false;
let lyricsActiveIndex = -1;
let lyricsRequestSeq = 0;
let lyricScrollLockUntil = 0;
let lyricsLayoutObserver = null;

// 内嵌元数据与封面
const metaCache = new Map(); // trackId -> meta | null
const brokenCovers = new Set();
let metaTrackId = null;
let currentMeta = null;
let metaRequestSeq = 0;

let shuffle = loadSetting('moodflow:shuffle', '0') === '1';
let repeat = loadSetting('moodflow:repeat', 'off');
if (!['off', 'all', 'one'].includes(repeat)) repeat = 'off';
let station =
  STATIONS.find((s) => s.id === loadSetting('moodflow:station')) || STATIONS[0];

let state = {
  revision: -1,
  scanning: { active: false, kind: null, current: null, queued: 0 },
  tracks: [],
  failures: [],
};
let initialized = false;
let connected = false;
let lastFailuresCount = 0;

// ---------------------------------------------------------------------------
// 队列与渲染
// ---------------------------------------------------------------------------

function computeQueue(options = {}) {
  const anchorTrack = options.anchorTrack || null;
  const keepTrack =
    anchorTrack ||
    (options.preserveCurrent && queueStationId === station.id && currentId
      ? trackMap.get(currentId)
      : null);
  const scored = tracks
    .map((track) => ({ track, score: stationScore(track, station) }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.track.name.localeCompare(b.track.name, 'zh-Hans-CN')
    );
  const pool = selectPlaylistPool(scored, keepTrack?.id || null);
  queue = buildSmoothQueue(pool, {
    recentIds: getRecentQueueIds(station.id),
    seedId: anchorTrack?.id || null,
  });
  rememberQueueExposure(station.id, queue.slice(0, RECENT_EXPOSURE_SIZE));
  dataSignature = tracks
    .map((t) => `${t.id}:${t.mtimeMs}:${t.size}`)
    .sort()
    .join('|');
  queueStationId = station.id;
}

const STATION_ICON_BODIES = {
  writing: `
    <path class="icon-write-paper" d="M10.5 6H28l8 8v27.5H10.5z"/>
    <path class="icon-write-fold" d="M28 6v8h8"/>
    <path class="icon-write-line icon-write-line-1" pathLength="1" d="M16 21h11"/>
    <path class="icon-write-line icon-write-line-2" pathLength="1" d="M16 27h14"/>
    <path class="icon-write-line icon-write-line-3" pathLength="1" d="M16 33h9"/>
    <g class="icon-write-pencil">
      <path class="icon-write-pencil-body" d="m30.2 11.8 5.2 5.2-15.6 15.6-6.6 2 1.8-6.4z"/>
      <path class="icon-write-pencil-eraser" d="m30.2 11.8 2.2-2.2a1.2 1.2 0 0 1 1.7 0l3.5 3.5a1.2 1.2 0 0 1 0 1.7l-2.2 2.2z"/>
      <path class="icon-write-pencil-tip" d="m15 29.8 4.4 4.4-6.2 1.8z"/>
      <path class="icon-write-pencil-detail" d="m27.6 14.4 6 6M16.3 30.2l3 3"/>
    </g>`,
  reflecting: `
    <circle class="icon-reflect-halo" cx="29" cy="21" r="15.5"/>
    <path class="icon-reflect-moon" d="M29.5 7.5a14.8 14.8 0 1 0 10.8 24.6A16.6 16.6 0 0 1 29.5 7.5z"/>
    <path class="icon-reflect-star icon-reflect-star-1" d="M12.5 8.5c.55 3.1 1.85 4.4 4.95 4.95-3.1.55-4.4 1.85-4.95 4.95-.55-3.1-1.85-4.4-4.95-4.95 3.1-.55 4.4-1.85 4.95-4.95z"/>
    <path class="icon-reflect-star icon-reflect-star-2" d="M37 7c.3 1.8 1.1 2.6 2.9 2.9-1.8.3-2.6 1.1-2.9 2.9-.3-1.8-1.1-2.6-2.9-2.9 1.8-.3 2.6-1.1 2.9-2.9z"/>
    <path class="icon-reflect-star icon-reflect-star-3" d="M10.5 20.5c.35 2 1.2 2.85 3.2 3.2-2 .35-2.85 1.2-3.2 3.2-.35-2-1.2-2.85-3.2-3.2 2-.35 2.85-1.2 3.2-3.2z"/>
    <path class="icon-reflect-ripple icon-reflect-ripple-1" pathLength="1" d="M6 36.5c4-3 8 3 12 0s8 3 12 0 8 3 12 0"/>
    <path class="icon-reflect-ripple icon-reflect-ripple-2" pathLength="1" d="M11 42c3.5-2.4 6.8 2.4 10.5 0s6.8 2.4 10.5 0 6.5 1 8.5.3"/>`,
  nap: `
    <path class="icon-nap-moon" d="M29.4 6.6a11.7 11.7 0 1 0 9.2 19.1A13.2 13.2 0 0 1 29.4 6.6z"/>
    <g class="icon-nap-cloud-wrap">
      <path class="icon-nap-cloud" d="M10 40.5h26.5a5.7 5.7 0 0 0 1.2-11.3 9.5 9.5 0 0 0-18-3 7.2 7.2 0 0 0-9.7 14.3z"/>
      <path class="icon-nap-cloud-detail" d="M16.5 32.8c3.2-2.4 7-2.5 10.4-.8M36.3 34.4h2.2"/>
    </g>
    <path class="icon-nap-z icon-nap-z-one" d="M31.5 9.2h5l-5 5.8h5"/>
    <path class="icon-nap-z icon-nap-z-two" d="M36.8 4.8h4l-4 4.6h4"/>`,
  coding: `
    <rect class="icon-code-screen" x="5" y="7" width="38" height="34" rx="8"/>
    <path class="icon-code-window-bar" d="M5 15.5h38"/>
    <circle class="icon-code-dot" cx="10.5" cy="11.3" r="1.35"/>
    <circle class="icon-code-dot" cx="14.6" cy="11.3" r="1.35"/>
    <circle class="icon-code-dot" cx="18.7" cy="11.3" r="1.35"/>
    <g class="icon-code-brackets">
      <path class="icon-code-bracket icon-code-bracket-left" d="m17 23-4 4 4 4"/>
      <path class="icon-code-bracket icon-code-bracket-right" d="m31 23 4 4-4 4"/>
    </g>
    <path class="icon-code-line icon-code-line-1" pathLength="1" d="M21 22h7"/>
    <path class="icon-code-line icon-code-line-2" pathLength="1" d="M19 28h10"/>
    <path class="icon-code-line icon-code-line-3" pathLength="1" d="M22 34h6"/>
    <path class="icon-code-cursor" d="M30 22v6"/>`,
};

function stationIconMarkup(id, className = 'station-icon') {
  return `<svg class="${className} station-icon-${id}" viewBox="0 0 48 48" aria-hidden="true">${STATION_ICON_BODIES[id]}</svg>`;
}

function renderStations() {
  document.body.dataset.station = station.id;
  const wrap = $('stations');
  wrap.innerHTML = STATIONS.map((s) => {
    const count = tracks.reduce(
      (n, t) => n + (stationScore(t, s) >= STATION_MATCH_THRESHOLD ? 1 : 0),
      0
    );
    return `<button class="station${s.id === station.id ? ' active' : ''}" type="button" data-station="${s.id}">
      ${stationIconMarkup(s.id)}
      <span class="station-text">
        <span class="station-name">${esc(s.name)}</span>
        <span class="station-desc">${esc(s.desc)}</span>
      </span>
      <span class="station-count" title="适配曲目数">${count}</span>
    </button>`;
  }).join('');
}

function renderQuadStats() {
  const counts = { Q1: 0, Q2: 0, Q3: 0, Q4: 0 };
  for (const t of tracks) {
    const q = t.emotion?.quadrant;
    if (q && Object.prototype.hasOwnProperty.call(counts, q)) counts[q]++;
  }
  $('library-total').textContent = `${tracks.length} 首`;
  $('quad-stats').innerHTML = ['Q1', 'Q2', 'Q3', 'Q4']
    .map(
      (q) => `<div class="quad-stat ${q.toLowerCase()}">
        <i class="q-dot ${q.toLowerCase()}"></i>
        <span class="q-name">${QUAD[q].name}</span>
        <span class="q-count">${counts[q]}</span>
      </div>`
    )
    .join('');
}

function renderQueue() {
  $('queue-title').textContent = `状态歌单 · ${station.name}`;
  $('queue-hint').textContent = queue.length ? `${queue.length} 首` : '';
  const wrap = $('queue');

  if (!queue.length) {
    wrap.innerHTML = tracks.length
      ? '<div class="empty">正在计算状态歌单…</div>'
      : '<div class="empty">暂无可用曲目<br>将 FLAC / MP3 放入 audio/ 目录后自动同步</div>';
    return;
  }

  wrap.innerHTML = queue
    .map(({ track, score }, i) => {
      const isCurrent = track.id === currentId;
      const e = track.emotion || {};
      const q = QUAD[e.quadrant] || QUAD.Q4;
      const bpm = track.tempo?.bpm != null ? `${Math.round(track.tempo.bpm)} BPM` : '';
      const metaParts = [`${q.name}${e.intensity ? ` · ${e.intensity}` : ''}`];
      if (bpm) metaParts.push(bpm);
      const idxHtml = isCurrent
        ? isPlaying
          ? '<span class="bars"><i></i><i></i><i></i></span>'
          : '<svg class="track-play" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-play"/></svg>'
        : String(i + 1);

      return `<button class="track-item${isCurrent ? ' current' : ''}" type="button" data-track-id="${esc(track.id)}">
        <span class="track-index">${idxHtml}</span>
        <span class="track-main">
          <span class="track-title">${esc(prettyName(track.name))}</span>
          <span class="track-meta">${esc(metaParts.join(' · '))}</span>
        </span>
        <span class="track-score" title="与「${esc(station.name)}」的匹配度">${Math.round(score * 100)}%</span>
      </button>`;
    })
    .join('');
}

function currentTrackMeta() {
  return currentId && metaTrackId === currentId && currentMeta ? currentMeta : null;
}

function loadMeta(track) {
  const seq = ++metaRequestSeq;
  if (!track) {
    metaTrackId = null;
    currentMeta = null;
    return;
  }
  const id = track.id;
  metaTrackId = id;
  if (metaCache.has(id)) {
    currentMeta = metaCache.get(id);
    return;
  }
  currentMeta = null;

  fetch(`/api/meta/${encodeURIComponent(id)}`)
    .then((res) => (res.ok ? res.json() : null))
    .then((data) => {
      metaCache.set(id, data);
      if (seq !== metaRequestSeq || metaTrackId !== id) return;
      currentMeta = data;
      renderHero();
      renderMap();
      renderLyrics();
      updateMediaSession();
    })
    .catch(() => {
      // 读取失败时保持空元数据，界面回退到文件名与情绪图标
    });
}

function applyCover(boxId, imgId, glyphId, meta, quadrant, fallbackIcon, tone) {
  const box = $(boxId);
  const img = $(imgId);
  const glyph = $(glyphId);
  box.className = boxId === 'hero-cover' ? 'hero-cover' : 'pb-cover';
  if (quadrant) box.classList.add(quadrant);
  if (tone) box.classList.add(tone);
  glyph.innerHTML = fallbackIcon.startsWith('<svg')
    ? fallbackIcon
    : `<svg class="cover-icon" viewBox="0 0 48 48" aria-hidden="true"><use href="#${fallbackIcon}"/></svg>`;

  const url = meta && meta.coverUrl && !brokenCovers.has(meta.coverUrl) ? meta.coverUrl : null;
  if (url) {
    if (img.dataset.src !== url) {
      img.dataset.src = url;
      img.src = url;
    }
    img.hidden = false;
    box.classList.add('has-cover');
  } else {
    img.hidden = true;
    img.removeAttribute('src');
    img.dataset.src = '';
    box.classList.remove('has-cover');
  }
}

function renderHero() {
  const hero = $('hero');
  const badges = $('hero-badges');

  if (currentTrack) {
    const t = currentTrack;
    const meta = currentTrackMeta();
    const e = t.emotion || {};
    const q = QUAD[e.quadrant] || QUAD.Q4;

    hero.classList.remove('idle');
    applyCover('hero-cover', 'hero-cover-img', 'hero-cover-glyph', meta, e.quadrant || 'Q4', q.icon);

    $('hero-eyebrow').textContent = `${isPlaying ? '正在播放' : '已暂停'} · ${station.name}`;
    $('hero-title').textContent = meta?.title || prettyName(t.name);

    const artistEl = $('hero-artist');
    const artistBits = [];
    if (meta?.artist) artistBits.push(meta.artist);
    if (meta?.album) artistBits.push(meta.album);
    if (artistBits.length) {
      artistEl.textContent = artistBits.join(' · ');
      artistEl.hidden = false;
      artistEl.title = artistEl.textContent;
    } else {
      artistEl.textContent = '';
      artistEl.hidden = true;
    }

    $('hero-sub').textContent = t.tempo?.bpm != null ? `${t.tempo.bpm} BPM` : '';

    const tagHtml = [];
    tagHtml.push(
      `<span class="badge accent">${esc(e.label || q.name)}${e.intensity ? ` · ${esc(e.intensity)}` : ''}</span>`
    );
    if (t.dynamics?.level) tagHtml.push(`<span class="badge">${esc(t.dynamics.level)}</span>`);
    if (t.dynamics?.tone) tagHtml.push(`<span class="badge">${esc(t.dynamics.tone)}</span>`);
    for (const m of (t.moodTags || []).slice(0, 2)) {
      tagHtml.push(`<span class="badge">${esc(m.tag)}</span>`);
    }
    badges.innerHTML = tagHtml.join('');

    const v = clamp(Number(e.valence ?? 0.5), 0, 1);
    const a = clamp(Number(e.arousal ?? 0.5), 0, 1);
    $('va-v').style.width = `${v * 100}%`;
    $('va-a').style.width = `${a * 100}%`;
    $('va-v-num').textContent = v.toFixed(2);
    $('va-a-num').textContent = a.toFixed(2);

    const top = queue[0]?.track;
    $('hero-play-label').textContent =
      isPlaying && top && top.id === t.id ? '暂停播放' : '播放推荐曲目';
  } else {
    hero.classList.add('idle');
    applyCover('hero-cover', 'hero-cover-img', 'hero-cover-glyph', null, null, stationIconMarkup(station.id, 'cover-icon'), `station-${station.id}`);
    $('hero-artist').hidden = true;
    $('hero-artist').textContent = '';
    $('hero-eyebrow').textContent = '当前状态';
    $('hero-title').textContent = queue.length ? station.name : '暂无可播放曲目';
    $('hero-sub').textContent = queue.length ? station.desc : '';
    badges.innerHTML = '';
    $('va-v').style.width = '0%';
    $('va-a').style.width = '0%';
    $('va-v-num').textContent = '–';
    $('va-a-num').textContent = '–';
    $('hero-play-label').textContent = '播放推荐曲目';
  }

  $('hero-play').disabled = queue.length === 0;
  updateDocumentTitle();
  renderPlayerBar();
}

function updateDocumentTitle() {
  const base = 'Work Mode x Listening Room · 情绪氛围播放器';
  if (!currentTrack) {
    document.title = base;
    return;
  }
  const name = currentTrackMeta()?.title || prettyName(currentTrack.name);
  document.title = `${name} · ${station.name} · Work Mode x Listening Room`;
}

function renderPlayerBar() {
  const name = $('pb-name');
  const sub = $('pb-sub');

  if (currentTrack) {
    const meta = currentTrackMeta();
    const e = currentTrack.emotion || {};
    const q = QUAD[e.quadrant] || QUAD.Q4;
    applyCover('pb-cover', 'pb-cover-img', 'pb-cover-glyph', meta, e.quadrant || '', q.icon);
    name.textContent = meta?.title || prettyName(currentTrack.name);
    name.title = name.textContent;
    const subBits = [];
    if (meta?.artist) subBits.push(meta.artist);
    subBits.push(station.name);
    sub.textContent = subBits.join(' · ');
  } else {
    applyCover('pb-cover', 'pb-cover-img', 'pb-cover-glyph', null, null, 'i-cover-note');
    name.textContent = '未播放';
    name.title = '';
    sub.textContent = queue.length ? station.name : '曲库为空';
  }
  updatePlayButton();
}

function updatePlaybackIndicators() {
  document.body.dataset.playing = isPlaying ? 'true' : 'false';
  const transport = isPlaying ? 'LIVE' : currentTrack ? 'PAUSED' : 'STANDBY';
  $('visual-playback').textContent = transport;
  $('lyrics-transport').textContent = isPlaying && lyricsData?.synced ? 'SYNC / LIVE' : transport;
}

function updatePlayButton() {
  $('play-icon').querySelector('use').setAttribute('href', isPlaying ? '#i-pause' : '#i-play');
  $('btn-play').disabled = queue.length === 0 && !currentId;
  $('btn-prev').disabled = queue.length === 0;
  $('btn-next').disabled = queue.length === 0;
  $('btn-shuffle').classList.toggle('on', shuffle);
  $('btn-repeat').classList.toggle('on', repeat !== 'off');
  $('btn-repeat').classList.toggle('repeat-one-on', repeat === 'one');
  $('btn-repeat').title =
    repeat === 'all' ? '循环：列表循环' : repeat === 'one' ? '循环：单曲循环' : '循环：关闭';
  updatePlaybackIndicators();
  syncStudioVisual();
}

function renderMap() {
  const svg = $('map-svg');
  const NS = 'http://www.w3.org/2000/svg';
  while (svg.firstChild) svg.removeChild(svg.firstChild);

  const W = 460;
  const H = 280;
  const padL = 42;
  const padR = 18;
  const padT = 18;
  const padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const xOf = (v) => padL + clamp(v, 0, 1) * plotW;
  const yOf = (a) => padT + (1 - clamp(a, 0, 1)) * plotH;

  const make = (tag, attrs = {}, text) => {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    if (text != null) el.textContent = text;
    return el;
  };

  const halfW = plotW / 2;
  const halfH = plotH / 2;
  const quads = [
    { key: 'q2', x: padL, y: padT, label: '紧张 · 激昂', lx: padL + 8, ly: padT + 15, anchor: 'start' },
    { key: 'q1', x: padL + halfW, y: padT, label: '欢快 · 明亮', lx: padL + plotW - 8, ly: padT + 15, anchor: 'end' },
    { key: 'q3', x: padL, y: padT + halfH, label: '沉静 · 忧伤', lx: padL + 8, ly: padT + plotH - 8, anchor: 'start' },
    { key: 'q4', x: padL + halfW, y: padT + halfH, label: '平静 · 放松', lx: padL + plotW - 8, ly: padT + plotH - 8, anchor: 'end' },
  ];

  for (const q of quads) {
    svg.appendChild(
      make('rect', {
        x: q.x,
        y: q.y,
        width: halfW,
        height: halfH,
        rx: 8,
        class: `map-bg-${q.key}`,
      })
    );
    svg.appendChild(
      make(
        'text',
        { x: q.lx, y: q.ly, class: 'map-quad-label', 'text-anchor': q.anchor },
        q.label
      )
    );
  }

  // 中线
  svg.appendChild(
    make('line', { x1: padL + halfW, y1: padT, x2: padL + halfW, y2: padT + plotH, class: 'map-mid' })
  );
  svg.appendChild(
    make('line', { x1: padL, y1: padT + halfH, x2: padL + plotW, y2: padT + halfH, class: 'map-mid' })
  );

  // 坐标标签
  svg.appendChild(make('text', { x: padL, y: H - 10, class: 'map-axis' }, '消沉'));
  svg.appendChild(make('text', { x: padL + plotW, y: H - 10, class: 'map-axis', 'text-anchor': 'end' }, '明亮'));
  svg.appendChild(
    make('text', { x: padL + halfW, y: H - 10, class: 'map-axis', 'text-anchor': 'middle' }, '效价 →')
  );
  svg.appendChild(make('text', { x: 10, y: padT + 9, class: 'map-axis' }, '激昂'));
  svg.appendChild(make('text', { x: 10, y: padT + plotH, class: 'map-axis' }, '安静'));

  // 与侧栏一致：匹配度 ≥55% 视为本状态适配曲目；全部圆点保持相同半径。
  const inStation = new Set(
    tracks
      .filter((t) => stationScore(t, station) >= STATION_MATCH_THRESHOLD)
      .map((t) => t.id)
  );
  const layerOf = (t) => (t.id === currentId ? 2 : inStation.has(t.id) ? 1 : 0);
  const ordered = [...tracks].sort((a, b) => layerOf(a) - layerOf(b));
  for (const t of ordered) {
    const e = t.emotion || {};
    const qKey = ['Q1', 'Q2', 'Q3', 'Q4'].includes(e.quadrant) ? e.quadrant : 'Q4';
    const isCur = t.id === currentId;
    const stateClass = isCur ? 'current' : inStation.has(t.id) ? 'in-station' : 'other';
    const cx = xOf(Number(e.valence ?? 0.5));
    const cy = yOf(Number(e.arousal ?? 0.5));

    const g = make('g', {
      'data-tooltip': [prettyName(t.name), e.label].filter(Boolean).join(' · '),
    });
    g.appendChild(
      make('circle', {
        cx,
        cy,
        r: 5.2,
        class: `map-dot ${qKey.toLowerCase()} ${stateClass}`,
      })
    );
    g.addEventListener('click', () => playFromMap(t));
    svg.appendChild(g);
  }

  // 当前曲目光圈和名称最后绘制；文字底板避免名称被密集散点遮住。
  const cur = currentId ? trackMap.get(currentId) : null;
  if (cur) {
    const e = cur.emotion || {};
    const cx = xOf(Number(e.valence ?? 0.5));
    const cy = yOf(Number(e.arousal ?? 0.5));
    svg.appendChild(make('circle', { cx, cy, r: 11, class: 'map-halo' }));

    const meta = currentTrackMeta();
    const title = meta?.title || prettyName(cur.name);
    const artist = meta?.artist || '';
    const maxLabelW = Math.min(216, Math.max(150, plotW * 0.56));
    const labelGroup = make('g', { class: 'map-current-label-group' });
    const fo = make('foreignObject', {
      class: 'map-current-label-fo',
      width: maxLabelW,
      height: 96,
    });
    const HTML_NS = 'http://www.w3.org/1999/xhtml';
    const label = document.createElementNS(HTML_NS, 'div');
    label.className = 'map-current-label';
    const titleEl = document.createElementNS(HTML_NS, 'div');
    titleEl.className = 'map-current-label-title';
    titleEl.textContent = title;
    label.appendChild(titleEl);
    if (artist) {
      const artistEl = document.createElementNS(HTML_NS, 'div');
      artistEl.className = 'map-current-label-artist';
      artistEl.textContent = artist;
      label.appendChild(artistEl);
    }
    fo.appendChild(label);
    labelGroup.appendChild(fo);
    svg.appendChild(labelGroup);

    const scale = (svg.getBoundingClientRect().width || W) / W;
    let labelW = label.getBoundingClientRect().width / scale;
    let labelH = label.getBoundingClientRect().height / scale;
    if (!(labelW > 0) || !(labelH > 0)) {
      labelW = maxLabelW;
      labelH = artist ? 34 : 22;
    }
    labelW = Math.min(maxLabelW, Math.ceil(labelW) + 0.5);
    labelH = Math.ceil(labelH) + 0.5;
    fo.setAttribute('width', String(labelW));
    fo.setAttribute('height', String(labelH));

    const gap = 15;
    const minX = padL + 3;
    const maxX = Math.max(minX, padL + plotW - labelW - 3);
    const x = clamp(cx - labelW / 2, minX, maxX);
    const minY = padT + 3;
    const maxY = Math.max(minY, padT + plotH - labelH - 3);
    let y = cy - gap - labelH;
    if (y < minY) y = cy + gap;
    y = clamp(y, minY, maxY);
    fo.setAttribute('x', x.toFixed(2));
    fo.setAttribute('y', y.toFixed(2));
  }
}

function renderSync() {
  const dot = $('sync-dot');
  const text = $('sync-text');

  if (!connected) {
    dot.className = 'dot error';
    text.textContent = '连接断开，正在重连…';
    $('sync').title = '无法连接到本地服务';
    return;
  }

  const sc = state.scanning || {};
  if (sc.active) {
    dot.className = 'dot scanning';
    const loudnessOnly = sc.kind === 'loudness';
    const verb = loudnessOnly ? '补测响度' : '分析';
    const cur = sc.current ? `正在${verb} ${sc.current}` : `准备${verb} ${sc.queued} 首`;
    text.textContent = `${cur}${sc.queued > 0 ? ` · 队列 ${sc.queued} 首` : ''}`;
  } else {
    dot.className = 'dot ready';
    const fails = state.failures?.length || 0;
    text.textContent = `已同步 ${tracks.length} 首${fails ? ` · ${fails} 首失败` : ''}`;
  }

  $('sync').title = state.failures?.length
    ? state.failures.map((f) => `${f.name}: ${f.error}`).join('\n')
    : '曲库变更会自动同步';
}

function renderAll() {
  renderStations();
  renderQuadStats();
  renderQueue();
  renderHero();
  renderMap();
  renderSync();
  renderLyrics();
}

// ---------------------------------------------------------------------------
// 状态同步 (SSE)
// ---------------------------------------------------------------------------

function applyState(next) {
  if (!next || !Array.isArray(next.tracks)) return;
  connected = true;
  state = next;

  const prevTracks = tracks;
  const prevIds = new Set(prevTracks.map((t) => t.id));
  const prevIndex = queue.findIndex((q) => q.track.id === currentId);
  const wasPlaying = isPlaying;
  const wasCurrentRemoved = currentId !== null && !next.tracks.some((t) => t.id === currentId);

  tracks = next.tracks;
  trackMap = new Map(tracks.map((t) => [t.id, t]));

  if (currentId) {
    const updated = trackMap.get(currentId);
    if (updated) currentTrack = updated;
    else {
      currentId = null;
      currentTrack = null;
      loadLyrics(null);
      loadMeta(null);
    }
    applyOutputGain();
  }

  const sig = tracks
    .map((t) => `${t.id}:${t.mtimeMs}:${t.size}`)
    .sort()
    .join('|');
  if (sig !== dataSignature || queueStationId !== station.id) {
    computeQueue({ preserveCurrent: true });
  }

  const isFirst = !initialized;
  initialized = true;

  if (wasCurrentRemoved) {
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    isPlaying = false;
    resetProgress();
  }

  renderAll();

  if (!isFirst) {
    const newTracks = tracks.filter((t) => !prevIds.has(t.id));
    if (newTracks.length) toast(`新增 ${newTracks.length} 首曲目，已完成氛围分析`);
    if (wasCurrentRemoved) toast('当前曲目已从曲库移除');
  }

  const failCount = next.failures?.length || 0;
  if (!isFirst && failCount > lastFailuresCount) {
    const latest = next.failures[next.failures.length - 1];
    toast(`分析失败：${prettyName(latest.name)}`);
  }
  lastFailuresCount = failCount;

  if (wasCurrentRemoved && wasPlaying && queue.length) {
    const idx = Math.min(Math.max(prevIndex, 0), queue.length - 1);
    playTrack(queue[idx].track, true);
  }
}

function connect() {
  const es = new EventSource('/api/events');
  es.addEventListener('state', (ev) => {
    try {
      applyState(JSON.parse(ev.data));
    } catch (err) {
      console.error('状态解析失败:', err);
    }
  });
  es.onopen = () => {
    connected = true;
    renderSync();
  };
  es.onerror = () => {
    connected = false;
    renderSync();
    // EventSource 会自动重连
  };
  window.addEventListener('beforeunload', () => es.close());
}

// ---------------------------------------------------------------------------
// 歌词视图（内嵌歌词：FLAC Vorbis Comment / MP3 ID3 USLT）
// ---------------------------------------------------------------------------

function setLyricsOpen(open) {
  lyricsOpen = Boolean(open);
  saveSetting('moodflow:lyricsOpen', lyricsOpen ? '1' : '0');
  const drawer = $('lyrics-drawer');
  drawer.classList.toggle('open', lyricsOpen);
  drawer.setAttribute('aria-hidden', lyricsOpen ? 'false' : 'true');
  const btn = $('btn-lyrics');
  btn.classList.toggle('on', lyricsOpen);
  btn.title = lyricsOpen ? '关闭歌词视图 (L)' : '歌词视图 (L)';
  if (lyricsOpen) {
    if (currentTrack) {
      if (lyricsTrackId !== currentTrack.id) loadLyrics(currentTrack);
      else renderLyrics();
    } else {
      renderLyrics();
    }
  }
}

function loadLyrics(track) {
  const seq = ++lyricsRequestSeq;
  if (!track) {
    lyricsTrackId = null;
    lyricsData = null;
    lyricsLoading = false;
    lyricsError = false;
    lyricsActiveIndex = -1;
    renderLyrics();
    return;
  }

  const id = track.id;
  lyricsTrackId = id;
  lyricsActiveIndex = -1;

  if (lyricsCache.has(id)) {
    lyricsData = lyricsCache.get(id);
    lyricsLoading = false;
    lyricsError = false;
    renderLyrics();
    return;
  }

  lyricsData = null;
  lyricsLoading = true;
  lyricsError = false;
  renderLyrics();

  fetch(`/api/lyrics/${encodeURIComponent(id)}`)
    .then(async (res) => {
      if (res.ok) return await res.json();
      if (res.status === 404) return null;
      throw new Error(`HTTP ${res.status}`);
    })
    .then((data) => {
      lyricsCache.set(id, data);
      if (seq !== lyricsRequestSeq || lyricsTrackId !== id) return;
      lyricsData = data;
      lyricsLoading = false;
      lyricsError = false;
      renderLyrics();
      updateLyricsSync(true);
    })
    .catch(() => {
      if (seq !== lyricsRequestSeq || lyricsTrackId !== id) return;
      lyricsLoading = false;
      lyricsError = true;
      renderLyrics();
    });
}

function renderLyrics() {
  const titleEl = $('lyrics-title');
  const subEl = $('lyrics-sub');
  const emptyEl = $('lyrics-empty');
  const linesEl = $('lyrics-lines');
  const hintEl = $('lyrics-hint');
  updatePlaybackIndicators();

  const keepScroll = $('lyrics-body').scrollTop;
  linesEl.innerHTML = '';
  lyricsActiveIndex = -1;
  hintEl.textContent = 'L 关闭';

  if (!currentTrack) {
    titleEl.textContent = '歌词';
    subEl.textContent = '';
    emptyEl.hidden = false;
    emptyEl.textContent = '还没有正在播放的曲目';
    return;
  }

  titleEl.textContent = currentTrackMeta()?.title || prettyName(currentTrack.name);
  subEl.textContent = currentTrackMeta()?.artist || '';

  if (lyricsLoading) {
    emptyEl.hidden = false;
    emptyEl.textContent = '正在读取歌词…';
    return;
  }
  if (lyricsError) {
    emptyEl.hidden = false;
    emptyEl.textContent = '歌词读取失败，请稍后重试';
    return;
  }
  if (!lyricsData || !Array.isArray(lyricsData.lines) || !lyricsData.lines.length) {
    emptyEl.hidden = false;
    emptyEl.textContent = '该曲目没有内嵌歌词';
    return;
  }

  const synced = Boolean(lyricsData.synced);
  emptyEl.hidden = true;
  if (synced) hintEl.textContent = '点击歌词跳转 · L 关闭';

  const frag = document.createDocumentFragment();
  lyricsData.lines.forEach((line, i) => {
    if (synced) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lyric-line';
      btn.dataset.index = String(i);
      const timeEl = document.createElement('span');
      timeEl.className = 'lyric-time';
      timeEl.textContent = fmt(line.time);
      const textEl = document.createElement('span');
      textEl.className = 'lyric-text';
      textEl.textContent = line.text;
      btn.append(timeEl, textEl);
      btn.addEventListener('click', () => {
        if (!Number.isFinite(line.time)) return;
        audio.currentTime = line.time;
        updateProgress();
        lyricScrollLockUntil = 0;
        updateLyricsSync(true);
      });
      frag.appendChild(btn);
    } else {
      const div = document.createElement('div');
      div.className = 'lyric-line';
      div.textContent = line.text;
      frag.appendChild(div);
    }
  });
  linesEl.appendChild(frag);
  if (synced) {
    const highlight = document.createElement('div');
    highlight.className = 'lyrics-highlight';
    highlight.setAttribute('aria-hidden', 'true');
    linesEl.appendChild(highlight);
  }
  $('lyrics-body').scrollTop = keepScroll;
  updateLyricsSync(true);
}

function positionLyricsHighlight(animate = true) {
  const linesEl = $('lyrics-lines');
  const highlight = linesEl.querySelector('.lyrics-highlight');
  if (!highlight) return;
  const active = linesEl.querySelector('.lyric-line.active');
  if (!active) {
    highlight.classList.remove('is-visible');
    return;
  }
  const instant = !animate || visualMotionQuery.matches;
  if (instant) highlight.classList.add('no-transition');
  highlight.style.setProperty('--lyric-y', `${active.offsetTop}px`);
  highlight.style.setProperty('--lyric-h', `${active.offsetHeight}px`);
  highlight.classList.add('is-visible');
  if (instant) {
    highlight.getBoundingClientRect();
    highlight.classList.remove('no-transition');
  }
}

function updateLyricsSync(force = false) {
  if (!lyricsData || !lyricsData.synced || !Array.isArray(lyricsData.lines)) return;
  const linesEl = $('lyrics-lines');
  const items = linesEl.querySelectorAll('.lyric-line');
  if (!items.length) return;

  const lines = lyricsData.lines;
  const t = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
  let idx = -1;
  for (let i = 0; i < lines.length; i++) {
    const time = lines[i].time;
    if (!Number.isFinite(time)) continue;
    if (time <= t + 0.15) idx = i;
    else break;
  }

  if (idx === lyricsActiveIndex && !force) return;
  const prevIdx = lyricsActiveIndex;
  lyricsActiveIndex = idx;

  for (let i = 0; i < items.length; i++) {
    const el = items[i];
    el.classList.toggle('active', i === idx);
    el.classList.toggle('near', idx >= 0 && Math.abs(i - idx) === 1);
    if (i === idx) el.setAttribute('aria-current', 'time');
    else el.removeAttribute('aria-current');
  }
  positionLyricsHighlight(prevIdx >= 0);

  if (lyricsOpen && idx >= 0 && Date.now() >= lyricScrollLockUntil) {
    const active = items[idx];
    const body = $('lyrics-body');
    const activeRect = active.getBoundingClientRect();
    const bodyRect = body.getBoundingClientRect();
    const target =
      body.scrollTop +
      (activeRect.top - bodyRect.top) -
      (body.clientHeight - activeRect.height) / 2;
    const behavior = force || visualMotionQuery.matches ? 'auto' : 'smooth';
    body.scrollTo({ top: Math.max(0, target), behavior });
  }
}

// ---------------------------------------------------------------------------
// 播放控制
// ---------------------------------------------------------------------------

function toast(msg) {
  const wrap = $('toasts');
  while (wrap.children.length >= 4) wrap.firstElementChild.remove();
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  wrap.appendChild(el);
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 320);
  }, 3200);
}

function resetProgress() {
  seeking = false;
  $('seek').value = '0';
  $('seek').style.setProperty('--pct', '0%');
  $('time-cur').textContent = '0:00';
  $('time-dur').textContent = '0:00';
  renderPlayerBar();
}

// ---------------------------------------------------------------------------
// Studio 实时信号监视器
// ---------------------------------------------------------------------------

function shouldAnimateStudioVisual() {
  return Boolean(
    isPlaying && analyserNode && !document.hidden && !visualMotionQuery.matches
  );
}

function syncStudioVisual() {
  if (shouldAnimateStudioVisual()) {
    if (!visualRaf) visualRaf = requestAnimationFrame(drawStudioVisual);
    return;
  }
  if (visualRaf) {
    cancelAnimationFrame(visualRaf);
    visualRaf = 0;
  }
  drawStudioVisual();
}

function traceStudioWave(ctx, data, width, height, color, alpha, lineWidth, triggered = false) {
  if (!data?.length) return;
  let start = 0;
  if (triggered) {
    const searchEnd = Math.floor(data.length / 2);
    for (let i = 1; i < searchEnd; i++) {
      if (data[i - 1] < 128 && data[i] >= 128) {
        start = i;
        break;
      }
    }
  }
  const span = triggered ? Math.min(1024, data.length - start) : data.length;
  if (span < 2) return;
  const points = Math.min(180, span);
  const amplitude = height * 0.38;
  const point = (i) => {
    const index = start + Math.floor((i / (points - 1)) * (span - 1));
    return [
      (i / (points - 1)) * width,
      height / 2 - ((data[index] - 128) / 128) * amplitude,
    ];
  };

  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.strokeStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.beginPath();
  let previous = point(0);
  ctx.moveTo(previous[0], previous[1]);
  for (let i = 1; i < points; i++) {
    const current = point(i);
    ctx.quadraticCurveTo(
      previous[0],
      previous[1],
      (previous[0] + current[0]) / 2,
      (previous[1] + current[1]) / 2
    );
    previous = current;
  }
  ctx.lineTo(previous[0], previous[1]);
  ctx.stroke();
  ctx.restore();
}

function drawStudioVisual(now = performance.now()) {
  visualRaf = 0;
  const canvas = $('studio-visual');
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const animating = shouldAnimateStudioVisual();
  const fps = station.id === 'nap' ? 10 : station.id === 'reflecting' ? 24 : 30;
  if (animating && now - visualLastFrame < 1000 / fps) {
    visualRaf = requestAnimationFrame(drawStudioVisual);
    return;
  }
  visualLastFrame = now;

  if (visualStationId !== station.id) {
    visualStationId = station.id;
    visualBars.fill(0);
    visualEnvelope.fill(0);
    visualWaveHistory.length = 0;
  }

  const rect = canvas.getBoundingClientRect();
  const width = Math.max(1, rect.width);
  const height = Math.max(1, rect.height);
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const pixelWidth = Math.round(width * dpr);
  const pixelHeight = Math.round(height * dpr);
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const styles = getComputedStyle(document.body);
  const accent = styles.getPropertyValue('--signal').trim() || '#e8a87c';
  const accent2 = styles.getPropertyValue('--signal-2').trim() || '#85cdca';
  ctx.fillStyle = '#172720';
  ctx.fillRect(0, 0, width, height);
  ctx.strokeStyle = '#34493f';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let i = 1; i < 4; i++) {
    const x = Math.round((width * i) / 4) + 0.5;
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
  }
  for (let i = 1; i < 3; i++) {
    const y = Math.round((height * i) / 3) + 0.5;
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
  }
  ctx.stroke();

  const sampling = Boolean(isPlaying && analyserNode && !document.hidden);
  if (sampling) {
    analyserNode.getByteFrequencyData(frequencyData);
    analyserNode.getByteTimeDomainData(timeDomainData);
  }

  if (station.id === 'writing') {
    const count = visualBars.length;
    const gap = 2;
    const barWidth = width / count;
    for (let i = 0; i < count; i++) {
      if (sampling && frequencyData) {
        const first = Math.floor(2 * Math.pow(350, i / count));
        const last = Math.max(first + 1, Math.floor(2 * Math.pow(350, (i + 1) / count)));
        let sum = 0;
        let bins = 0;
        for (let j = first; j < last && j < frequencyData.length; j++) {
          sum += frequencyData[j];
          bins++;
        }
        const value = bins ? Math.pow(sum / bins / 255, 1.15) : 0;
        visualBars[i] = Math.max(value, visualBars[i] * 0.68);
      }
      const barHeight = Math.max(1, visualBars[i] * (height - 14));
      ctx.globalAlpha = 0.4 + visualBars[i] * 0.6;
      ctx.fillStyle = i % 4 === 3 ? accent2 : accent;
      ctx.fillRect(i * barWidth + gap / 2, height - barHeight - 5, Math.max(1, barWidth - gap), barHeight);
    }
    ctx.globalAlpha = 1;
  } else if (station.id === 'reflecting') {
    if (sampling && timeDomainData) {
      visualWaveHistory.push(timeDomainData.slice());
      if (visualWaveHistory.length > 4) visualWaveHistory.shift();
    }
    visualWaveHistory.slice(0, -1).forEach((data, i) => {
      traceStudioWave(ctx, data, width, height, accent2, 0.06 + i * 0.045, 1);
    });
    const current = visualWaveHistory[visualWaveHistory.length - 1] || timeDomainData;
    traceStudioWave(ctx, current, width, height, accent, 0.95, 1.8);
  } else if (station.id === 'nap') {
    if (sampling && timeDomainData) {
      let squares = 0;
      for (let i = 0; i < timeDomainData.length; i += 4) {
        const sample = (timeDomainData[i] - 128) / 128;
        squares += sample * sample;
      }
      const rms = Math.sqrt(squares / Math.ceil(timeDomainData.length / 4));
      visualEnvelope.shift();
      visualEnvelope.push(rms);
    }
    const middle = height / 2;
    const amplitudes = visualEnvelope.map((rms) => Math.min(height * 0.35, rms * height * 1.8));
    const xAt = (i) => (i / (amplitudes.length - 1)) * width;
    ctx.beginPath();
    ctx.moveTo(0, middle - amplitudes[0]);
    for (let i = 1; i < amplitudes.length; i++) {
      ctx.lineTo(xAt(i), middle - amplitudes[i]);
    }
    for (let i = amplitudes.length - 1; i >= 0; i--) {
      ctx.lineTo(xAt(i), middle + amplitudes[i]);
    }
    ctx.closePath();
    ctx.globalAlpha = 0.16;
    ctx.fillStyle = accent;
    ctx.fill();
    ctx.globalAlpha = 0.85;
    ctx.strokeStyle = accent;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    for (let i = 0; i < amplitudes.length; i++) {
      const y = middle - amplitudes[i];
      if (i === 0) ctx.moveTo(xAt(i), y);
      else ctx.lineTo(xAt(i), y);
    }
    ctx.stroke();
    ctx.globalAlpha = 1;
  } else {
    traceStudioWave(ctx, timeDomainData, width, height, accent, 0.95, 1.5, true);
    if (sampling) {
      const scanX = ((audio.currentTime * 0.32) % 1) * width;
      ctx.globalAlpha = 0.35;
      ctx.strokeStyle = accent2;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(scanX, 0);
      ctx.lineTo(scanX, height);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
  }

  if (!sampling) {
    ctx.fillStyle = '#596473';
    ctx.font = '8px Consolas, monospace';
    ctx.textAlign = 'right';
    ctx.fillText(isPlaying ? 'MONITOR HOLD' : currentTrack ? 'PAUSED' : 'STANDBY', width - 9, height - 8);
  }

  if (animating) visualRaf = requestAnimationFrame(drawStudioVisual);
}

// ---------------------------------------------------------------------------
// 响度统一（Web Audio GainNode）与状态音量
// ---------------------------------------------------------------------------

function ensureAudioGraph() {
  if (gainNode) return true;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return false;
  try {
    audioCtx = new Ctx();
    const source = audioCtx.createMediaElementSource(audio);
    gainNode = audioCtx.createGain();
    directGainNode = audioCtx.createGain();
    napDryGainNode = audioCtx.createGain();
    napWetGainNode = audioCtx.createGain();
    toneFilterNode = audioCtx.createBiquadFilter();
    reverbNode = audioCtx.createConvolver();
    analyserNode = audioCtx.createAnalyser();

    gainNode.gain.value = outputGain();
    toneFilterNode.type = 'lowpass';
    toneFilterNode.frequency.value = NAP_FILTER_HZ;
    toneFilterNode.Q.value = 0.25;
    reverbNode.buffer = createSleepImpulse(audioCtx);
    analyserNode.fftSize = 2048;
    analyserNode.smoothingTimeConstant = 0.72;
    frequencyData = new Uint8Array(analyserNode.frequencyBinCount);
    timeDomainData = new Uint8Array(analyserNode.fftSize);
    timeDomainData.fill(128);

    // 原始直达声与小憩效果并行，切换时交叉淡化，避免突兀或爆音。
    source.connect(directGainNode);
    directGainNode.connect(gainNode);
    source.connect(toneFilterNode);
    toneFilterNode.connect(napDryGainNode);
    napDryGainNode.connect(gainNode);
    toneFilterNode.connect(reverbNode);
    reverbNode.connect(napWetGainNode);
    napWetGainNode.connect(gainNode);
    gainNode.connect(analyserNode);
    analyserNode.connect(audioCtx.destination);
    applyStationEffects(true);
    return true;
  } catch (err) {
    console.warn('Web Audio 初始化失败，退回音量近似方案:', err);
    audioCtx = null;
    gainNode = null;
    directGainNode = null;
    napDryGainNode = null;
    napWetGainNode = null;
    toneFilterNode = null;
    reverbNode = null;
    analyserNode = null;
    frequencyData = null;
    timeDomainData = null;
    return false;
  }
}

function createSleepImpulse(ctx) {
  const length = Math.floor(ctx.sampleRate * 1.7);
  const preDelay = Math.floor(ctx.sampleRate * 0.025);
  const impulse = ctx.createBuffer(2, length, ctx.sampleRate);
  for (let channel = 0; channel < 2; channel++) {
    const data = impulse.getChannelData(channel);
    for (let i = preDelay; i < length; i++) {
      const elapsed = i - preDelay;
      const progress = elapsed / (length - preDelay);
      const attack = Math.min(1, elapsed / (ctx.sampleRate * 0.04));
      const decay = Math.pow(1 - progress, 3.1);
      data[i] = (Math.random() * 2 - 1) * attack * decay * 0.45;
    }
  }
  return impulse;
}

function applyStationEffects(immediate = false) {
  if (!audioCtx || !directGainNode || !napDryGainNode || !napWetGainNode) return;
  const nap = station.id === 'nap';
  const now = audioCtx.currentTime;
  const targets = [
    [directGainNode.gain, nap ? 0 : 1],
    [napDryGainNode.gain, nap ? NAP_DRY_GAIN : 0],
    [napWetGainNode.gain, nap ? NAP_WET_GAIN : 0],
  ];
  for (const [param, value] of targets) {
    param.cancelScheduledValues(now);
    if (immediate) param.setValueAtTime(value, now);
    else param.setTargetAtTime(value, now, 0.16);
  }
}

function resumeAudioContext() {
  if (audioCtx && audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
}

function stationGainFactor() {
  return station.id === 'nap' ? NAP_VOLUME_FACTOR : 1;
}

/** 曲目响度增益：服务端按 BS.1770 积分响度给出的 gainDb（同时受峰值约束） */
function trackGainFactor(track) {
  const g = Number(track?.loudness?.gainDb);
  if (!Number.isFinite(g)) return 1;
  return Math.pow(10, clamp(g, -24, 12) / 20);
}

function outputGain() {
  return clamp(userVolume * stationGainFactor() * trackGainFactor(currentTrack), 0, 4);
}

function applyOutputGain(immediate = false) {
  const g = outputGain();
  if (gainNode && audioCtx) {
    const now = audioCtx.currentTime;
    gainNode.gain.cancelScheduledValues(now);
    if (immediate) gainNode.gain.setValueAtTime(g, now);
    else gainNode.gain.setTargetAtTime(g, now, 0.05);
  } else {
    audio.volume = clamp(g, 0, 1);
  }
}

function updateProgress() {
  const dur =
    Number.isFinite(audio.duration) && audio.duration > 0
      ? audio.duration
      : Number(currentTrack?.meta?.durationSec) || 0;
  const cur = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;

  if (!seeking) {
    const pos = dur > 0 ? clamp(cur / dur, 0, 1) : 0;
    $('seek').value = String(Math.round(pos * 1000));
    $('seek').style.setProperty('--pct', `${pos * 100}%`);
    $('time-cur').textContent = fmt(cur);
  }
  $('time-dur').textContent = fmt(dur);
  updateLyricsSync();
}

function playFromMap(track) {
  if (!track) return;
  if (!queue.some((q) => q.track.id === track.id)) {
    computeQueue({ anchorTrack: track });
  }
  playTrack(track, true);
}

function playTrack(track, autoplay = true) {
  if (!track) return;
  const same = currentId === track.id;
  const graphReady = ensureAudioGraph();
  if (!same) {
    currentId = track.id;
    currentTrack = track;
    audio.src = `/api/audio/${encodeURIComponent(track.id)}`;
    audio.load();
    resetProgress();
    loadLyrics(track);
    loadMeta(track);
    applyOutputGain(true);
  } else {
    currentTrack = track;
    applyOutputGain();
  }

  renderAll();

  if (autoplay) {
    if (graphReady) resumeAudioContext();
    const p = audio.play();
    if (p && typeof p.then === 'function') {
      p.catch((err) => {
        if (err && err.name === 'AbortError') return;
        isPlaying = false;
        updatePlayButton();
        toast(`无法播放：${prettyName(track.name)}`);
      });
    }
  }
  updateMediaSession();
}

function selectStation(id, autoplay = true) {
  const s = STATIONS.find((x) => x.id === id);
  if (!s) return;
  const changed = station.id !== s.id;
  station = s;
  saveSetting('moodflow:station', s.id);
  computeQueue();
  applyStationEffects();
  applyOutputGain();
  applyVolumeUI();
  renderStations();
  renderQueue();
  renderHero();
  renderMap();

  if (autoplay && queue.length) {
    const top = queue[0].track;
    if (currentId === top.id) {
      if (audio.paused) {
        resumeAudioContext();
        audio.play().catch(() => {});
      }
    } else {
      playTrack(top, true);
    }
  }
  if (changed && queue.length && s.id === 'nap') {
    toast('小憩：音量降低 30%，已启用柔和高频与轻混响');
  }
}

function togglePlay() {
  if (!currentId) {
    if (queue.length) playTrack(queue[0].track, true);
    return;
  }
  if (audio.paused) {
    ensureAudioGraph();
    resumeAudioContext();
    audio.play().catch(() => toast('无法播放当前曲目'));
  } else {
    audio.pause();
  }
}

function nextTrack(auto = false) {
  if (!queue.length) return;
  const idx = queue.findIndex((q) => q.track.id === currentId);

  if (shuffle && queue.length > 1) {
    const cur = currentId ? trackMap.get(currentId) : null;
    const pool = queue.filter((q) => q.track.id !== currentId);
    let next = null;
    if (!cur) {
      next = pickWeighted(pool, (q) => 0.35 + q.score);
    } else if (pool.length) {
      // 平滑随机：只在离当前曲目最近的平滑窗口中按距离软权重抽取
      const ranked = pool
        .map((q) => ({ q, d: trackDistance(cur, q.track) }))
        .sort((a, b) => a.d - b.d);
      const nearest = ranked[0].d;
      const cands = ranked.filter((x) => x.d <= nearest + 0.1);
      const topScore = Math.max(...pool.map((q) => q.score), 1e-6);
      const picked = pickWeighted(
        cands,
        (x) =>
          Math.exp(-(x.d - nearest) / 0.045) *
          (0.65 + 0.35 * clamp(x.q.score / topScore, 0, 1))
      );
      next = picked?.q || null;
    }
    if (next) playTrack(next.track, true);
    return;
  }

  if (idx >= 0 && idx + 1 < queue.length) {
    playTrack(queue[idx + 1].track, true);
    return;
  }

  if (auto && repeat !== 'all') {
    isPlaying = false;
    updatePlayButton();
    renderQueue();
    renderHero();
    toast('状态歌单已播放完毕');
    return;
  }
  playTrack(queue[0].track, true);
}

function prevTrack() {
  if (!queue.length) return;
  if (currentId && audio.currentTime > 3) {
    audio.currentTime = 0;
    updateProgress();
    return;
  }
  const idx = queue.findIndex((q) => q.track.id === currentId);
  const prevIdx = idx <= 0 ? queue.length - 1 : idx - 1;
  playTrack(queue[prevIdx].track, true);
}

function onEnded() {
  if (repeat === 'one' && currentTrack) {
    audio.currentTime = 0;
    audio.play().catch(() => {});
    return;
  }
  nextTrack(true);
}

function toggleShuffle() {
  shuffle = !shuffle;
  saveSetting('moodflow:shuffle', shuffle ? '1' : '0');
  updatePlayButton();
  toast(shuffle ? '随机播放：开启' : '随机播放：关闭');
}

function cycleRepeat() {
  repeat = repeat === 'off' ? 'all' : repeat === 'all' ? 'one' : 'off';
  saveSetting('moodflow:repeat', repeat);
  updatePlayButton();
  toast(
    repeat === 'off' ? '循环：关闭' : repeat === 'all' ? '循环：列表循环' : '循环：单曲循环'
  );
}

function applyVolumeUI() {
  const pct = Math.round(clamp(userVolume, 0, 1) * 100);
  $('vol').value = String(pct);
  $('vol').style.setProperty('--pct', `${pct}%`);
  $('vol-icon').querySelector('use').setAttribute('href', audio.muted ? '#i-mute' : '#i-volume');
  $('btn-mute').classList.toggle('on', audio.muted);
  $('btn-mute').title = audio.muted ? '取消静音' : '静音';
  const napNote = station.id === 'nap' ? '（小憩：音量 -30%，柔和高频与轻混响）' : '';
  $('vol').title = `音量 ${pct}%${napNote}`;
}

function updateMediaSession() {
  if (!('mediaSession' in navigator)) return;
  if (currentTrack) {
    try {
      const e = currentTrack.emotion || {};
      const meta = currentTrackMeta();
      const artwork = [];
      if (meta?.coverUrl) {
        artwork.push({ src: new URL(meta.coverUrl, location.href).href, sizes: '512x512' });
      }
      navigator.mediaSession.metadata = new MediaMetadata({
        title: meta?.title || prettyName(currentTrack.name),
        artist: meta?.artist || `${e.label || ''} · ${station.name}`.trim(),
        album: meta?.album || 'Work Mode x Listening Room 氛围播放器',
        artwork,
      });
    } catch {}
  }
  try {
    navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused';
  } catch {}
}

// ---------------------------------------------------------------------------
// 事件绑定与初始化
// ---------------------------------------------------------------------------

$('stations').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-station]');
  if (btn) selectStation(btn.dataset.station, true);
});

$('queue').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-track-id]');
  if (!btn) return;
  const track = trackMap.get(btn.dataset.trackId);
  if (track) playTrack(track, true);
});

$('btn-play').addEventListener('click', togglePlay);
$('btn-prev').addEventListener('click', prevTrack);
$('btn-next').addEventListener('click', () => nextTrack(false));
$('btn-shuffle').addEventListener('click', toggleShuffle);
$('btn-repeat').addEventListener('click', cycleRepeat);

$('btn-lyrics').addEventListener('click', () => setLyricsOpen(!lyricsOpen));
$('lyrics-close').addEventListener('click', () => setLyricsOpen(false));
const markLyricScroll = () => {
  lyricScrollLockUntil = Date.now() + 4000;
};
$('lyrics-body').addEventListener('wheel', markLyricScroll, { passive: true });
$('lyrics-body').addEventListener('touchmove', markLyricScroll, { passive: true });

$('hero-play').addEventListener('click', () => {
  if (!queue.length) return;
  const top = queue[0].track;
  if (currentId === top.id && !audio.paused) audio.pause();
  else playTrack(top, true);
});

audio.addEventListener('play', () => {
  isPlaying = true;
  updatePlayButton();
  renderQueue();
  renderHero();
  updateMediaSession();
});

audio.addEventListener('pause', () => {
  isPlaying = false;
  updatePlayButton();
  renderQueue();
  renderHero();
  updateMediaSession();
});

audio.addEventListener('ended', onEnded);
audio.addEventListener('timeupdate', updateProgress);
audio.addEventListener('loadedmetadata', updateProgress);
audio.addEventListener('volumechange', applyVolumeUI);
audio.addEventListener('error', () => {
  if (!currentTrack || !audio.src) return;
  isPlaying = false;
  updatePlayButton();
  renderQueue();
  renderHero();
  toast(`播放失败：${prettyName(currentTrack.name)}`);
});

const seekEl = $('seek');
seekEl.addEventListener('pointerdown', () => {
  seeking = true;
});
seekEl.addEventListener('input', () => {
  const dur = audio.duration;
  const ratio = Number(seekEl.value) / 1000;
  seekEl.style.setProperty('--pct', `${ratio * 100}%`);
  if (Number.isFinite(dur) && dur > 0) {
    audio.currentTime = ratio * dur;
    $('time-cur').textContent = fmt(ratio * dur);
  }
});
seekEl.addEventListener('change', () => {
  seeking = false;
});
window.addEventListener('pointerup', () => {
  seeking = false;
});

$('vol').addEventListener('input', () => {
  userVolume = clamp(Number($('vol').value) / 100, 0, 1);
  if (userVolume > 0) audio.muted = false;
  saveSetting('moodflow:volume', userVolume);
  saveSetting('moodflow:muted', audio.muted ? '1' : '0');
  applyOutputGain();
  applyVolumeUI();
});

$('btn-mute').addEventListener('click', () => {
  if (audio.muted || userVolume === 0) {
    audio.muted = false;
    if (userVolume === 0) {
      userVolume = 0.8;
      saveSetting('moodflow:volume', userVolume);
      applyOutputGain();
    }
  } else {
    audio.muted = true;
  }
  saveSetting('moodflow:muted', audio.muted ? '1' : '0');
  applyVolumeUI();
});

const aboutDialog = $('about-dialog');
const versionMeta = document.querySelector('meta[name="application-version"]');
if (versionMeta?.content.trim()) {
  $('app-version').textContent = `v${versionMeta.content.trim()}`;
}

$('btn-about').addEventListener('click', () => {
  hideTooltip();
  if (tooltipEl) aboutDialog.appendChild(tooltipEl);
  aboutDialog.showModal();
});
$('about-close').addEventListener('click', () => aboutDialog.close());
aboutDialog.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  e.preventDefault();
  aboutDialog.close();
});
aboutDialog.addEventListener('click', (e) => {
  if (e.target === aboutDialog) aboutDialog.close();
});
aboutDialog.addEventListener('close', () => {
  hideTooltip();
  if (tooltipEl) document.body.appendChild(tooltipEl);
  $('btn-about').focus({ preventScroll: true });
});

document.addEventListener('keydown', (e) => {
  if (aboutDialog.open) return;
  const tag = (e.target && e.target.tagName) || '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || e.target?.isContentEditable) return;

  if (e.key === 'l' || e.key === 'L') {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    setLyricsOpen(!lyricsOpen);
    return;
  }
  if (e.code !== 'Space') return;
  if (tag === 'BUTTON') return;
  e.preventDefault();
  togglePlay();
});

if ('mediaSession' in navigator) {
  try {
    navigator.mediaSession.setActionHandler('play', togglePlay);
    navigator.mediaSession.setActionHandler('pause', () => audio.pause());
    navigator.mediaSession.setActionHandler('previoustrack', prevTrack);
    navigator.mediaSession.setActionHandler('nexttrack', () => nextTrack(false));
  } catch {}
}

let tooltipEl = null;
let tooltipTarget = null;

function adoptTooltipAttribute(el) {
  if (!(el instanceof Element)) return false;
  const title = el.getAttribute('title');
  if (title === null) return false;
  const text = title.trim();
  if (text) el.dataset.tooltip = title;
  else delete el.dataset.tooltip;
  el.removeAttribute('title');
  return true;
}

function migrateTooltipTree(root) {
  if (!(root instanceof Element)) return;
  adoptTooltipAttribute(root);
  root.querySelectorAll('[title]').forEach(adoptTooltipAttribute);
}

function positionTooltip(target) {
  if (!tooltipEl || !target) return;
  const rect = target.getBoundingClientRect();
  const tipRect = tooltipEl.getBoundingClientRect();
  const margin = 8;
  const gap = 10;
  let left = rect.left + rect.width / 2 - tipRect.width / 2;
  left = clamp(left, margin, Math.max(margin, window.innerWidth - tipRect.width - margin));
  let below = false;
  let top = rect.top - tipRect.height - gap;
  if (top < margin) {
    below = true;
    top = rect.bottom + gap;
  }
  if (top + tipRect.height > window.innerHeight - margin) {
    below = false;
    top = Math.max(margin, rect.top - tipRect.height - gap);
  }
  tooltipEl.style.left = `${Math.round(left)}px`;
  tooltipEl.style.top = `${Math.round(top)}px`;
  tooltipEl.classList.toggle('is-below', below);
  const anchorX = rect.left + rect.width / 2;
  const arrowX = clamp(anchorX - left, 12, Math.max(12, tipRect.width - 12));
  tooltipEl.style.setProperty('--arrow-x', `${Math.round(arrowX)}px`);
}

function showTooltip(target) {
  if (!tooltipEl || !target) return;
  const text = target.dataset?.tooltip;
  if (!text) {
    hideTooltip();
    return;
  }
  if (tooltipTarget && tooltipTarget !== target) {
    tooltipTarget.removeAttribute('aria-describedby');
  }
  tooltipTarget = target;
  tooltipEl.textContent = text;
  tooltipEl.setAttribute('aria-hidden', 'false');
  tooltipEl.classList.add('is-visible');
  target.setAttribute('aria-describedby', 'hover-tooltip');
  positionTooltip(target);
}

function hideTooltip() {
  if (tooltipTarget) tooltipTarget.removeAttribute('aria-describedby');
  tooltipTarget = null;
  if (!tooltipEl) return;
  tooltipEl.classList.remove('is-visible', 'is-below');
  tooltipEl.setAttribute('aria-hidden', 'true');
}

function initHoverTooltips() {
  tooltipEl = $('hover-tooltip');
  if (!tooltipEl) return;
  migrateTooltipTree(document.body);

  const observer = new MutationObserver((records) => {
    for (const rec of records) {
      if (rec.type === 'attributes') {
        if (adoptTooltipAttribute(rec.target) && rec.target === tooltipTarget) {
          showTooltip(tooltipTarget);
        }
      } else {
        rec.addedNodes.forEach((node) => {
          if (node.nodeType === 1) migrateTooltipTree(node);
        });
        if (tooltipTarget && !tooltipTarget.isConnected) hideTooltip();
      }
    }
  });
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['title'],
  });

  document.addEventListener('pointerover', (e) => {
    if (e.pointerType === 'touch') return;
    const target =
      e.target instanceof Element ? e.target.closest('[data-tooltip]') : null;
    if (target) showTooltip(target);
  });
  document.addEventListener('pointerout', (e) => {
    if (!tooltipTarget) return;
    const next = e.relatedTarget;
    if (next instanceof Element && tooltipTarget.contains(next)) return;
    hideTooltip();
  });
  document.addEventListener('focusin', (e) => {
    const target =
      e.target instanceof Element ? e.target.closest('[data-tooltip]') : null;
    if (target && target.matches(':focus-visible')) showTooltip(target);
  });
  document.addEventListener('focusout', hideTooltip);
  document.addEventListener('pointerdown', hideTooltip, true);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') hideTooltip();
  });
  window.addEventListener('scroll', hideTooltip, true);
  window.addEventListener('resize', hideTooltip);
}

function init() {
  initHoverTooltips();
  if ('ResizeObserver' in window) {
    lyricsLayoutObserver = new ResizeObserver(() =>
      positionLyricsHighlight(true)
    );
    lyricsLayoutObserver.observe($('lyrics-lines'));
  }
  const savedVol = Number(loadSetting('moodflow:volume', '0.8'));
  userVolume = Number.isFinite(savedVol) ? clamp(savedVol, 0, 1) : 0.8;
  audio.muted = loadSetting('moodflow:muted', '0') === '1';
  if (ensureAudioGraph()) {
    audio.volume = 1;
  }
  applyOutputGain(true);

  const visualCanvas = $('studio-visual');
  if ('ResizeObserver' in window) {
    const visualResizeObserver = new ResizeObserver(() => {
      if (!visualRaf) drawStudioVisual();
    });
    visualResizeObserver.observe(visualCanvas);
  } else {
    window.addEventListener('resize', () => {
      if (!visualRaf) drawStudioVisual();
    });
  }
  document.addEventListener('visibilitychange', syncStudioVisual);
  if (typeof visualMotionQuery.addEventListener === 'function') {
    visualMotionQuery.addEventListener('change', syncStudioVisual);
  } else {
    visualMotionQuery.addListener(syncStudioVisual);
  }
  window.addEventListener('beforeunload', () => {
    if (visualRaf) cancelAnimationFrame(visualRaf);
    if (lyricsLayoutObserver) lyricsLayoutObserver.disconnect();
  });

  for (const [boxId, imgId] of [
    ['hero-cover', 'hero-cover-img'],
    ['pb-cover', 'pb-cover-img'],
  ]) {
    $(imgId).addEventListener('error', () => {
      const img = $(imgId);
      const url = img.dataset.src;
      if (url) brokenCovers.add(url);
      img.hidden = true;
      img.removeAttribute('src');
      img.dataset.src = '';
      $(boxId).classList.remove('has-cover');
    });
  }

  applyVolumeUI();
  setLyricsOpen(loadSetting('moodflow:lyricsOpen', '0') === '1');
  computeQueue();
  renderAll();
  connect();
}

init();

