/**
 * 响度测量（ITU-R BS.1770 / EBU R128 风格）
 *
 * - 对每个声道做 K 加权（高频搁架 + 高通，按采样率推导双二阶系数）
 * - 400 ms 分块、100 ms 步进，计算均方能量
 * - 绝对门限 -70 LUFS + 相对门限 -10 LU，积分得到整体响度 (LUFS)
 * - 同时给出采样峰值 (dBFS) 与建议增益 (dB)，使各曲目响度统一到目标值
 *
 * 仅依赖已解码的 PCM 数据，可用于分析阶段或后台补测。
 */
import { decodeAudio } from './decoders.js';

/** 统一目标响度（LUFS）：办公/背景聆听略低于流媒体常用的 -14 LUFS */
export const TARGET_LUFS = -16;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
let prefixBuf = null;

/** K 加权高频搁架滤波器系数 (ITU-R BS.1770, 按采样率重算) */
function highShelfCoeffs(fs) {
  const f0 = 1681.974450955533;
  const G = 3.999843853973347;
  const Q = 0.7071752369554196;
  const K = Math.tan((Math.PI * f0) / fs);
  const Vh = Math.pow(10, G / 20);
  const Vb = Math.pow(Vh, 0.4996667741545416);
  const a0 = 1 + K / Q + K * K;
  return {
    b0: (Vh + (Vb * K) / Q + K * K) / a0,
    b1: (2 * (K * K - Vh)) / a0,
    b2: (Vh - (Vb * K) / Q + K * K) / a0,
    a1: (2 * (K * K - 1)) / a0,
    a2: (1 - K / Q + K * K) / a0,
  };
}

/** K 加权高通滤波器系数 */
function highPassCoeffs(fs) {
  const f0 = 38.13547087602444;
  const Q = 0.5003270373238773;
  const K = Math.tan((Math.PI * f0) / fs);
  const a0 = 1 + K / Q + K * K;
  return {
    b0: 1 / a0,
    b1: -2 / a0,
    b2: 1 / a0,
    a1: (2 * (K * K - 1)) / a0,
    a2: (1 - K / Q + K * K) / a0,
  };
}

/** 对一个声道做 K 加权滤波，并把平方值的块能量累加到 blockSums */
function accumulateBlocks(ch, shelf, hp, sampleRate, blockSums, blockCount, blockSize, step, shortFile) {
  const n = ch.length;
  // 前缀和，只占用一个可复用的 Float64Array（由调用方分配）
  let s1 = 0;
  let s2 = 0;
  let h1 = 0;
  let h2 = 0;
  const prefix = prefixBuf && prefixBuf.length >= n + 1 ? prefixBuf : (prefixBuf = new Float64Array(n + 1));
  prefix[0] = 0;
  for (let i = 0; i < n; i++) {
    const x = ch[i];
    const y = shelf.b0 * x + s1;
    s1 = shelf.b1 * x - shelf.a1 * y + s2;
    s2 = shelf.b2 * x - shelf.a2 * y;

    const z = hp.b0 * y + h1;
    h1 = hp.b1 * y - hp.a1 * z + h2;
    h2 = hp.b2 * y - hp.a2 * z;

    prefix[i + 1] = prefix[i] + z * z;
  }
  if (shortFile) {
    blockSums[0] += prefix[n] / n;
    return;
  }
  for (let b = 0; b < blockCount; b++) {
    const start = b * step;
    blockSums[b] += (prefix[start + blockSize] - prefix[start]) / blockSize;
  }
}

/**
 * 计算已解码音频的响度
 * @param {Float32Array[]} channelData
 * @param {number} sampleRate
 * @returns {{ lufs:number, peakDb:number, gainDb:number } | null}
 */
export function computeLoudness(channelData, sampleRate) {
  if (!channelData || !channelData.length || !sampleRate) return null;
  const length = channelData[0]?.length || 0;
  if (!length) return null;

  const shelf = highShelfCoeffs(sampleRate);
  const hp = highPassCoeffs(sampleRate);

  const blockSize = Math.max(1, Math.round(0.4 * sampleRate));
  const step = Math.max(1, Math.round(0.1 * sampleRate));
  const shortFile = length < blockSize;
  const blockCount = shortFile ? 1 : Math.floor((length - blockSize) / step) + 1;
  const blockSums = new Float64Array(blockCount);

  // 各声道加权平方的块均值之和；L/R 权重为 1.0（BS.1770 立体声/单声道）
  let peak = 0;
  for (let c = 0; c < channelData.length; c++) {
    const ch = channelData[c];
    for (let i = 0; i < length; i++) {
      const a = Math.abs(ch[i]);
      if (a > peak) peak = a;
    }
    accumulateBlocks(ch, shelf, hp, sampleRate, blockSums, blockCount, blockSize, step, shortFile);
  }

  const blocks = Array.from(blockSums);

  const energyToLufs = (e) => -0.691 + 10 * Math.log10(Math.max(e, 1e-12));

  // 绝对门限 -70 LUFS
  const absBlocks = blocks.filter((e) => e > 0 && energyToLufs(e) > -70);
  let integrated = -Infinity;
  if (absBlocks.length) {
    // 相对门限：绝对门限通过块的平均响度 - 10 LU
    const absMean = absBlocks.reduce((a, b) => a + b, 0) / absBlocks.length;
    const relThreshold = energyToLufs(absMean) - 10;
    const relBlocks = absBlocks.filter((e) => energyToLufs(e) > relThreshold);
    const finalBlocks = relBlocks.length ? relBlocks : absBlocks;
    const mean = finalBlocks.reduce((a, b) => a + b, 0) / finalBlocks.length;
    integrated = energyToLufs(mean);
  }

  if (!Number.isFinite(integrated)) integrated = -70;
  const lufs = Number(integrated.toFixed(2));
  const peakDb = Number((peak > 0 ? 20 * Math.log10(peak) : -120).toFixed(2));

  // 统一到目标响度，同时保证峰值不超过 -1 dBFS，并限制增益范围
  let gainDb = TARGET_LUFS - lufs;
  gainDb = Math.min(gainDb, -1 - peakDb);
  gainDb = clamp(gainDb, -24, 12);
  gainDb = Number(gainDb.toFixed(2));

  return { lufs, peakDb, gainDb };
}

/**
 * 解码文件并测量响度（用于已有缓存补测）
 * @param {string} filePath
 */
export async function measureFileLoudness(filePath) {
  const decoded = await decodeAudio(filePath);
  return computeLoudness(decoded.channelData, decoded.sampleRate);
}
