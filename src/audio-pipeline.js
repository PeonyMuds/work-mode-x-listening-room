/**
 * 音频解码与预处理链路
 *
 * 音频文件 -> 解码 -> 单声道 -> 16 kHz 重采样
 *
 * LvW-MusicTag 的输入约定 (来自上游 features.py):
 *   - 采样率 16000 Hz, 单声道, float32 [-1, 1]
 *   - 整帧切分, 不做中心裁剪 (模型内部用 4 个 crop 覆盖歌曲中段)
 *
 * 若要使用 MERT 模型 (mert-v1-95m-music-emotion-int8)，额外准备
 * 24 kHz / 中心 15 秒 的输入，见 prepareMertInput()。
 */
import sinc from '@audio/resample-sinc';
import { decodeAudio } from './decoders.js';
import { computeLoudness } from './loudness.js';

/** LvW-MusicTag 要求的采样率 */
export const LVW_SAMPLE_RATE = 16000;

/** MERT 情绪模型要求的采样率与切片长度 */
export const MERT_SAMPLE_RATE = 24000;
export const MERT_SEGMENT_SECONDS = 15;
export const MERT_SAMPLES = MERT_SAMPLE_RATE * MERT_SEGMENT_SECONDS; // 360000

/**
 * 多声道 -> 单声道（各声道取平均）
 * @param {Float32Array[]} channelData
 * @returns {Float32Array}
 */
export function toMono(channelData) {
  if (channelData.length === 1) return channelData[0];
  const length = channelData[0].length;
  const mono = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    let sum = 0;
    for (let c = 0; c < channelData.length; c++) {
      sum += channelData[c][i];
    }
    mono[i] = sum / channelData.length;
  }
  return mono;
}

/**
 * 用窗口化 sinc (Lanczos) 重采样到目标采样率
 * @param {Float32Array} samples
 * @param {number} fromRate
 * @param {number} toRate
 * @returns {Float32Array}
 */
export function resample(samples, fromRate, toRate) {
  if (fromRate === toRate) return samples;
  return sinc(samples, { from: fromRate, to: toRate });
}

/**
 * 取中心片段；不足则补零，超出则截断
 * @param {Float32Array} samples
 * @param {number} count
 * @returns {Float32Array}
 */
export function centerSlice(samples, count) {
  const out = new Float32Array(count);
  if (samples.length <= count) {
    out.set(samples);
  } else {
    const start = Math.floor((samples.length - count) / 2);
    out.set(samples.subarray(start, start + count));
  }
  return out;
}

/**
 * 解码并转为 16 kHz 单声道 (LvW-MusicTag 输入)
 * 同时对原始多声道 PCM 做响度测量 (BS.1770 / EBU R128 风格)
 * @param {string} filePath
 * @returns {Promise<{pcm: Float32Array, meta: object, loudness: object|null}>}
 */
export async function prepareLvwInput(filePath) {
  const decoded = await decodeAudio(filePath);
  const loudness = computeLoudness(decoded.channelData, decoded.sampleRate);
  const mono = toMono(decoded.channelData);
  const pcm = resample(mono, decoded.sampleRate, LVW_SAMPLE_RATE);

  return {
    pcm,
    loudness,
    meta: {
      sourceSampleRate: decoded.sampleRate,
      bitDepth: decoded.bitDepth,
      channels: decoded.channelData.length,
      durationSec: Number((decoded.samplesDecoded / decoded.sampleRate).toFixed(2)),
      resampledLength: pcm.length,
    },
  };
}

/**
 * 解码并准备 MERT 情绪模型的输入 (24 kHz 单声道 / 中心 15 秒)
 * @param {string} filePath
 */
export async function prepareMertInput(filePath) {
  const decoded = await decodeAudio(filePath);
  const mono = toMono(decoded.channelData);
  const resampled = resample(mono, decoded.sampleRate, MERT_SAMPLE_RATE);
  const waveform = centerSlice(resampled, MERT_SAMPLES);
  const durationSec = decoded.samplesDecoded / decoded.sampleRate;

  return {
    waveform,
    meta: {
      sourceSampleRate: decoded.sampleRate,
      durationSec: Number(durationSec.toFixed(2)),
      segmentStartSec: Number(Math.max(0, (durationSec - MERT_SEGMENT_SECONDS) / 2).toFixed(2)),
    },
  };
}
