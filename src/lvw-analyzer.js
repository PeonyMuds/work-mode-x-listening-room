/**
 * 基于 LvW-MusicTag 的曲目分析
 *
 * 一次推理同时得到: tempo / key / mood (56类) / genre (16类)
 * 另外叠加 meyda 纯信号处理的动感特征
 */
import { prepareLvwInput, LVW_SAMPLE_RATE } from './audio-pipeline.js';
import { infer, getLabels, getGates } from './lvw-inferencer.js';
import { deriveAffect, classifyMood, describeMood } from './lvw-affect.js';
import { computeDynamics, describeDynamics } from './dynamics.js';
import { frameCount, cropStarts, HOP, NFRAMES } from './lvw-frontend.js';

/**
 * 分析单个音频文件
 * @param {string} filePath
 */
export async function analyzeLvw(filePath) {
  const { pcm, meta, loudness } = await prepareLvwInput(filePath);

  const [raw, labels, gates] = await Promise.all([infer(pcm), getLabels(), getGates()]);

  // 56 个 mood 分数 -> 排序后的标签列表
  const moods = labels.moods
    .map((tag, i) => ({ tag, score: Number(raw.moodScores[i].toFixed(4)) }))
    .sort((a, b) => b.score - a.score);

  const genres = labels.genres
    .map((genre, i) => ({ genre, p: Number(raw.genreProbs[i].toFixed(4)) }))
    .sort((a, b) => b.p - a.p);

  const affect = deriveAffect(raw.moodScores, labels.moods);
  const mood = classifyMood(affect.valence, affect.arousal);

  // 动感特征：只分析模型 crop 覆盖的区间，与模型输入保持一致，
  // 同时避免对整首歌做逐帧 FFT（这是主要的耗时来源）
  const starts = cropStarts(frameCount(pcm.length));
  const range = {
    start: starts[0] * HOP,
    end: Math.min(pcm.length, (starts[starts.length - 1] + NFRAMES) * HOP),
  };
  const dynamics = computeDynamics(pcm, LVW_SAMPLE_RATE, range);
  const dynDesc = describeDynamics(dynamics);

  // 为 top mood 标签附上模型自评的准确度 (ROC-AUC)，便于判断可信度
  const perTag = gates.mood_per_tag || {};
  const moodsWithScore = moods.slice(0, 8).map((m) => ({
    ...m,
    auc: perTag[m.tag] !== undefined ? Number(perTag[m.tag].toFixed(3)) : null,
  }));

  return {
    file: filePath,
    meta,
    loudness,
    tempo: {
      bpm: raw.bpm,
      key: labels.keys[raw.keyIndex],
      keyConfidence: Number(raw.keyConfidence.toFixed(4)),
    },
    emotion: {
      valence: affect.valence,
      arousal: affect.arousal,
      quadrant: mood.quadrant,
      label: mood.label,
      intensity: mood.intensity,
      intensityNorm: mood.intensityNorm,
      candidates: mood.candidates,
      description: describeMood(affect.valence, affect.arousal, mood),
      components: affect.components,
    },
    moodTags: moodsWithScore,
    genres: genres.slice(0, 4),
    dynamics: { ...dynamics, ...dynDesc },
    quality: {
      // 作者自设门槛: mood ROC-AUC 0.75 / key MIREX 0.70 均未达标
      moodAuc: gates.mood_auc,
      moodAucGate: 0.75,
      moodGatePassed: gates.mood_auc >= 0.75,
      keyMirex: gates.key_mirex,
      keyGate: 0.70,
      keyGatePassed: gates.key_mirex >= 0.70,
      tempoAcc1: gates.tempo_acc1_v2,
      tempoAcc2: gates.tempo_acc2_v2,
    },
  };
}
