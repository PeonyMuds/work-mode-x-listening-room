/**
 * 动感 (dynamics) 特征 —— 基于 Meyda 的纯信号处理指标
 *
 * 这些指标不依赖任何 ML 模型，作为情绪模型之外的补充维度：
 *   energy       整体力度
 *   brightness   明亮度 (频谱质心)
 *   rhythmic     律动强度 (频谱通量)
 *   noisiness    噪声/打击成分占比 (频谱平坦度)
 *   sharpness    刺耳度 (感知锐度)
 *   bandBalance  低频厚重 vs 高频炸裂
 */
import Meyda from 'meyda';

const WINDOW_SIZE = 2048;
// hop 取 1024 (31.25 帧/秒)。这些特征都是全曲聚合的均值，
// 1024 的 hop 在精度与速度上比 512 更划算 (耗时减半)。
const HOP_SIZE = 1024;

let configured = false;

function configure(sampleRate) {
  if (configured) return;
  Meyda.bufferSize = WINDOW_SIZE;
  Meyda.sampleRate = sampleRate;
  Meyda.windowingFunction = 'hanning';
  configured = true;
}

/**
 * 从 mono 波形计算逐帧特征并聚合为标量
 *
 * @param {Float32Array} samples
 * @param {number} sampleRate
 * @param {{start: number, end: number}} [range] 只分析该采样区间。
 *   传入可显著降低耗时（模型本身也只看歌曲中段），
 *   省略则分析整段波形。
 */
export function computeDynamics(samples, sampleRate, range) {
  configure(sampleRate);

  const from = range ? Math.max(0, range.start) : 0;
  const to = range ? Math.min(samples.length, range.end) : samples.length;

  const features = [
    'rms',
    'spectralCentroid',
    'spectralFlatness',
    'perceptualSharpness',
    'zcr',
    'amplitudeSpectrum',
  ];

  const frames = [];
  const fluxValues = [];
  const fluxEnergies = [];
  const bandValues = [];
  const limit = Math.max(from, to - WINDOW_SIZE);
  let previousAmp = null;

  for (let i = from; i < limit; i += HOP_SIZE) {
    const frame = samples.subarray(i, i + WINDOW_SIZE);
    if (frame.length < WINDOW_SIZE) break;

    // 一次调用取全部特征 + 幅度谱：meyda 每次 extract 都会重算一次 FFT，
    // 合并成一次调用可把每帧的开销降到 1/3
    const f = Meyda.extract(features, frame);
    if (!f) continue;

    const { amplitudeSpectrum: amp, ...scalars } = f;
    frames.push(scalars);

    // meyda 的 spectralFlux 在严格模式下有 bug (未声明变量 x)，
    // 这里自行实现：相邻帧幅度谱的一阶差分绝对值之和
    if (previousAmp) {
      const { flux, energy, band } = spectralFluxFromSpectrum(amp, previousAmp, sampleRate);
      if (Number.isFinite(flux) && energy > 0) {
        fluxValues.push(flux);
        fluxEnergies.push(energy);
      }
      if (Number.isFinite(band)) bandValues.push(band);
    }
    previousAmp = amp;
  }

  if (frames.length === 0) {
    return {
      energy: 0, brightness: 0, rhythmic: 0, noisiness: 0,
      sharpness: 0, bandBalance: 0, frames: 0,
    };
  }

  const mean = (pick) => {
    const vals = frames.map(pick).filter((v) => Number.isFinite(v));
    if (vals.length === 0) return 0;
    return vals.reduce((a, b) => a + b, 0) / vals.length;
  };

  const rms = mean((f) => f.rms);
  const centroidBins = mean((f) => f.spectralCentroid);
  // meyda 的 spectralCentroid 返回频点序号 (bin)，需除以半频带 bin 数归一化。
  // 等价于先转 Hz (centroidBins * sampleRate / bufferSize) 再除以 Nyquist。
  const brightness = centroidBins / (WINDOW_SIZE / 2);
  const fluxRaw = fluxValues.length
    ? fluxValues.reduce((a, b) => a + b, 0) / fluxValues.length
    : 0;
  const fluxEnergy = fluxEnergies.length
    ? fluxEnergies.reduce((a, b) => a + b, 0) / fluxEnergies.length
    : 0;
  // 幅度谱通量的绝对量级依赖 FFT 尺寸与信号增益，
  // 除以帧内总幅度后得到与音量无关的相对变化量 (0..1)
  const flux = Math.min(1, fluxRaw / Math.max(1e-6, fluxEnergy));
  const flatness = mean((f) => f.spectralFlatness);
  const sharpness = mean((f) => f.perceptualSharpness);
  const zcr = mean((f) => f.zcr);

  // 频带能量: 低频(0-250Hz) 占比代表厚重感，高频(4k-8kHz) 代表炸裂感
  const bandBalance = bandValues.length
    ? bandValues.reduce((a, b) => a + b, 0) / bandValues.length
    : 0.5;

  return {
    energy: round(rms),
    brightness: round(brightness), // 已归一化到 0..1 (相对 Nyquist)
    rhythmic: round(flux),
    noisiness: round(flatness),
    sharpness: round(sharpness),
    bandBalance: round(bandBalance),
    zcr: round(zcr),
    frames: frames.length,
  };
}

function round(v) {
  return Number((Number.isFinite(v) ? v : 0).toFixed(4));
}

/**
 * 由相邻两帧的幅度谱计算频谱通量与频带能量
 *
 * 频谱通量 = 幅度谱的正向差分之和，即"频谱内容变化了多少"。
 * energy 为当前帧幅度谱总和，作为与音量无关的归一化基准。
 * band 为低频能量占比，用于判断音色厚重还是炸裂。
 *
 * @param {Float32Array} amp        当前帧幅度谱
 * @param {Float32Array} prevAmp    前一帧幅度谱
 * @param {number} sampleRate
 * @returns {{flux: number, energy: number, band: number}}
 */
function spectralFluxFromSpectrum(amp, prevAmp, sampleRate) {
  if (!amp || !prevAmp) return { flux: 0, energy: 0, band: 0.5 };

  const n = Math.min(amp.length, prevAmp.length);
  const df = sampleRate / WINDOW_SIZE;
  const lowCut = Math.max(1, Math.round(250 / df));
  const highCut = Math.min(n - 1, Math.round(4000 / df));

  let flux = 0;
  let energy = 0;
  let low = 0;
  let high = 0;
  for (let i = 0; i < n; i++) {
    const diff = amp[i] - prevAmp[i];
    // 只累加正向变化（能量上升），忽略下降
    if (diff > 0) flux += diff;
    energy += amp[i];
    if (i < lowCut) low += amp[i];
    else if (i >= highCut) high += amp[i];
  }

  const bandTotal = low + high;
  const band = bandTotal > 0 ? low / bandTotal : 0.5;

  return { flux, energy, band };
}

/**
 * 给出一段"动感"等级描述，基于能量/亮度/律动的组合
 *
 * 阈值依据 32 首实测样本 (p25/中位/p75) 标定:
 *   energy     0.08 / 0.16 / 0.19
 *   brightness 0.05 / 0.09 / 0.13   (归一化到 Nyquist)
 *   rhythmic   0.25 / 0.50 / 0.75
 */
export function describeDynamics(d) {
  const energy = d.energy;
  const brightness = d.brightness;
  const rhythmic = d.rhythmic; // 已归一化到 0..1

  const rhythmScore = rhythmic;

  let level;
  if (energy > 0.19 && rhythmScore > 0.7) level = '强烈动感';
  else if (energy > 0.15) level = '中等动感';
  else if (energy > 0.09) level = '轻柔动感';
  else level = '几乎静止';

  let tone;
  if (brightness > 0.12) tone = '明亮';
  else if (brightness > 0.06) tone = '中性';
  else tone = '厚重';

  return {
    level,
    tone,
    rhythmScore: Number(rhythmScore.toFixed(4)),
    energyLevel: energy > 0.19 ? '强' : energy > 0.15 ? '中' : energy > 0.09 ? '弱' : '极弱',
  };
}
