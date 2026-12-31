/*
 * LvW-MusicTag 前端 (Node 端)
 *
 * 本文件移植自 LvW-MusicTag (https://github.com/Gitguy268/lvw-musictag),
 * Copyright 2026 Lucas Van De Weerd, 依 Apache License, Version 2.0 授权。
 * 由 WEI Shengnan 修改以适配 Node.js 运行环境。
 *
 * 修改内容:
 *   - 由 TypeScript 改写为 JavaScript (ESM)
 *   - 移除浏览器专用的 decodeToPCM / beatGrid，改为 Node 侧单独处理
 *   - 导出常量与函数以便测试与复用
 *
 * 上游原始实现:
 *   - js/musictag.ts   (浏览器侧)
 *   - features.py      (训练侧, 规格来源)
 *
 * 本文件依 Apache-2.0 授权，不适用根目录 LICENSE 的 MIT 许可。
 * 许可证全文见 THIRD_PARTY_LICENSES/Apache-2.0.txt
 *
 * 严格移植自上游 Apache-2.0 实现，保证与训练时一致:
 *   - 参考实现: https://github.com/Gitguy268/lvw-musictag
 *     - features.py     (Python, 训练侧)
 *     - js/musictag.ts  (浏览器侧)
 *
 * 规格 (来自 features.py docstring):
 *   PCM: 单声道 float32 @ 16 kHz, 值域 [-1, 1]
 *   帧: 帧 i 覆盖样本 [i*HOP, i*HOP + NFFT)，只取整帧（无 padding，无居中）
 *   频谱: periodic Hann 窗, |rfft|^2 (bin 0..1024, 间隔 7.8125 Hz)
 *   滤波器组: 160 个三角滤波器, 每倍频程 24 个, 中心 65.406 Hz * 2^(j/24)
 *             (C2 起至约 6.45 kHz)，每个滤波器至少 ±1 个 FFT bin 宽，
 *             权重和为 1
 *   输出: log(1 + 滤波器组功率)，形状 [160, frames]，每秒 25 帧
 */

export const SR = 16000;
export const NFFT = 2048;
export const HOP = 640;
export const NBINS = 160;
export const NFRAMES = 256;
export const NCROPS = 4;
export const BPM_MIN = 30;
export const BPO = 24;
export const FMIN = 65.406;

/**
 * 160 个三角滤波器，24 个/倍频程，自 65.406 Hz 起
 * 每个滤波器至少 ±1 个 FFT bin 宽，权重和为 1
 * 稀疏存储: 每个滤波器的首个 bin + 权重
 */
const FB = (() => {
  const df = SR / NFFT;
  const out = [];
  for (let j = 0; j < NBINS; j++) {
    const c = FMIN * 2 ** (j / BPO);
    const lo = Math.min(c * 2 ** (-1 / BPO), c - df);
    const hi = Math.max(c * 2 ** (1 / BPO), c + df);
    const w = [];
    let first = -1;
    let sum = 0;
    for (let k = 0; k <= NFFT / 2; k++) {
      const f = k * df;
      const v = Math.max(0, Math.min((f - lo) / (c - lo), (hi - f) / (hi - c)));
      if (v > 0) {
        if (first < 0) first = k;
        w.push(v);
        sum += v;
      } else if (first >= 0) {
        break;
      }
    }
    out.push({ first, w: Float32Array.from(w, (v) => v / sum) });
  }
  return out;
})();

/** periodic Hann 窗 */
const WIN = Float32Array.from(
  { length: NFFT },
  (_, n) => 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / NFFT)
);

/**
 * 原地迭代式 radix-2 复数 FFT
 * @param {Float64Array} re
 * @param {Float64Array} im
 */
function fft(re, im) {
  const n = re.length;
  // 位反转置换
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const r = re[i], m = im[i];
      re[i] = re[j]; re[j] = r;
      im[i] = im[j]; im[j] = m;
    }
  }
  // 蝶形运算
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const p = i + k;
        const q = p + len / 2;
        const tr = re[q] * cr - im[q] * ci;
        const ti = re[q] * ci + im[q] * cr;
        re[q] = re[p] - tr; im[q] = im[p] - ti;
        re[p] += tr; im[p] += ti;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
}

/** 可用帧数 */
export function frameCount(n) {
  return n >= NFFT ? 1 + Math.floor((n - NFFT) / HOP) : 0;
}

/**
 * 计算频谱图
 *
 * 帧 [start, start+count) 输出为 log(1 + 滤波器组功率)，
 * 布局 [bin][frame]（行主序 [160, count]）。
 * 超出音频末尾的帧保持 0，与 evaluate.py 的零填充一致。
 *
 * @param {Float32Array} pcm   单声道 16kHz
 * @param {number} start        起始帧
 * @param {number} count        帧数
 * @returns {Float32Array}
 */
export function spectrogram(pcm, start, count) {
  const out = new Float32Array(NBINS * count);
  const re = new Float64Array(NFFT);
  const im = new Float64Array(NFFT);
  const total = frameCount(pcm.length);

  for (let t = 0; t < count && start + t < total; t++) {
    const o = (start + t) * HOP;
    for (let n = 0; n < NFFT; n++) {
      re[n] = pcm[o + n] * WIN[n];
      im[n] = 0;
    }
    fft(re, im);

    for (let j = 0; j < NBINS; j++) {
      const { first, w } = FB[j];
      let s = 0;
      for (let k = 0; k < w.length; k++) {
        const b = first + k;
        s += w[k] * (re[b] * re[b] + im[b] * im[b]);
      }
      out[j * count + t] = Math.log1p(s);
    }
  }
  return out;
}

/**
 * crop 起点：与 evaluate.py 一致，NCROPS 个窗口分布在歌曲中间 90%
 * @param {number} total  总帧数
 * @param {number} k     crop 数量
 */
export function cropStarts(total, k = NCROPS) {
  const a = Math.floor(total * 0.05);
  const b = Math.floor(total * 0.95) - NFRAMES;
  if (b <= a) return [Math.max(0, Math.floor((total - NFRAMES) / 2))];
  return Array.from({ length: k }, (_, i) => Math.floor(a + ((b - a) * i) / (k - 1)));
}

/**
 * 构造模型输入张量数据
 * @param {Float32Array} pcm 单声道 16kHz
 * @returns {Float32Array} 形状 [crops, 1, 160, 256]
 */
export function buildInput(pcm) {
  const starts = cropStarts(frameCount(pcm.length));
  const x = new Float32Array(starts.length * NBINS * NFRAMES);
  starts.forEach((s, i) => x.set(spectrogram(pcm, s, NFRAMES), i * NBINS * NFRAMES));
  return x;
}

/**
 * softmax
 */
function softmax(x, offset, n) {
  let max = -Infinity;
  for (let i = 0; i < n; i++) max = Math.max(max, x[offset + i]);
  const p = new Float64Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    p[i] = Math.exp(x[offset + i] - max);
    sum += p[i];
  }
  for (let i = 0; i < n; i++) p[i] /= sum;
  return p;
}

/**
 * 把多个 crop 的原始输出合成为单曲结果
 *
 * @param {{tempo: ArrayLike, key: ArrayLike, mood: ArrayLike, genre: ArrayLike}} out
 * @param {number} n crop 数量
 */
export function decodeOutputs(out, n) {
  const tp = new Float64Array(256);
  const kp = new Float64Array(24);
  const mood = new Float64Array(56);
  const gen = new Float64Array(16);

  for (let c = 0; c < n; c++) {
    softmax(out.tempo.data, c * 256, 256).forEach((v, i) => { tp[i] += v / n; });
    softmax(out.key.data, c * 24, 24).forEach((v, i) => { kp[i] += v / n; });
    for (let i = 0; i < 56; i++) mood[i] += out.mood.data[c * 56 + i] / n;
    for (let i = 0; i < 16; i++) {
      gen[i] += 1 / (1 + Math.exp(-out.genre.data[c * 16 + i])) / n;
    }
  }

  let top = 0;
  tp.forEach((v, i) => { if (v > tp[top]) top = i; });

  // 在 ±2 个 bin 上做加权均值，与 model.bpm_of 一致
  let ws = 0, wi = 0;
  for (let i = Math.max(0, top - 2); i <= Math.min(255, top + 2); i++) {
    ws += tp[i];
    wi += tp[i] * i;
  }

  let k = 0;
  kp.forEach((v, i) => { if (v > kp[k]) k = i; });

  return {
    tempoProbs: tp,
    keyProbs: kp,
    moodScores: mood,
    genreProbs: gen,
    bpm: Math.round((BPM_MIN + wi / ws) * 10) / 10,
    keyIndex: k,
    keyConfidence: kp[k],
  };
}
