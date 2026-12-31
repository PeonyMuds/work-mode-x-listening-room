/**
 * 从 LvW-MusicTag 的 56 个 mood 分数推导 valence / arousal
 *
 * LvW-MusicTag 不输出连续的效价/唤醒度，而是输出 56 个 mood 标签的分数
 * (上游语义为 z-score: >1 算明确命中, 0 附近算未命中)。
 *
 * 这里按标签的情绪极性做分组聚合，映射到 Russell 情绪环:
 *
 *   valence = 正向标签组均值 - 负向标签组均值
 *   arousal = 高唤醒标签组均值 - 低唤醒标签组均值
 *
 * 两者的差值经 tanh 软压缩到 [-1, 1]，再线性映射到 [0, 1]。
 * 用 tanh 而非 sigmoid 是因为 z-score 差值可以超过 ±1，
 * sigmoid 会把常见的 -1.5 差异压到 0.01 这种极端值，丢失区分度。
 *
 * 分组仅使用 LvW 实际存在的 56 个标签 (见 models/labels.json)。
 */

/** 正向 (valence 高) 标签及其权重 */
const POSITIVE = {
  happy: 1.0,
  positive: 0.9,
  hopeful: 0.9,
  uplifting: 0.9,
  inspiring: 0.8,
  fun: 0.8,
  funny: 0.8,
  groovy: 0.8,
  love: 0.8,
  upbeat: 0.7,
  romantic: 0.6,
  cool: 0.6,
  motivational: 0.6,
  epic: 0.4,
  energetic: 0.3,
  powerful: 0.3,
};

/** 负向 (valence 低) 标签及其权重 */
const NEGATIVE = {
  sad: 1.0,
  melancholic: 0.9,
  dark: 0.9,
  deep: 0.5,
  dramatic: 0.4,
  heavy: 0.3,
  drama: 0.3,
  documentary: 0.2,
};

/** 高唤醒 (arousal 高) 标签及其权重 */
const HIGH_AROUSAL = {
  action: 1.0,
  energetic: 1.0,
  fast: 0.9,
  adventure: 0.9,
  party: 0.9,
  sport: 0.9,
  powerful: 0.8,
  epic: 0.7,
  upbeat: 0.7,
  groovy: 0.6,
  fun: 0.5,
};

/** 低唤醒 (arousal 低) 标签及其权重 */
const LOW_AROUSAL = {
  calm: 1.0,
  relaxing: 1.0,
  meditative: 1.0,
  soft: 0.9,
  slow: 0.9,
  dream: 0.8,
  ballad: 0.7,
  soundscape: 0.6,
  background: 0.6,
  nature: 0.6,
  space: 0.5,
  cool: 0.4,
  romantic: 0.4,
  documentary: 0.3,
  film: 0.3,
  movie: 0.3,
};

/**
 * 取某个分组下的加权平均分数
 * @param {ArrayLike<number>} moodScores 56 个分数
 * @param {string[]} moodNames           56 个标签名
 * @param {Record<string, number>} table 分组表
 */
function groupScore(moodScores, moodNames, table) {
  let total = 0;
  let weightSum = 0;
  for (const [tag, weight] of Object.entries(table)) {
    const idx = moodNames.indexOf(tag);
    if (idx < 0) continue;
    total += moodScores[idx] * weight;
    weightSum += weight;
  }
  return weightSum > 0 ? total / weightSum : 0;
}

/**
 * 软压缩: z-score 差值 -> [-1, 1]
 *
 * 系数 1.5 而非 2: 语料中 mood z-score 的正负组差值通常在 ±0.5 内，
 * 用 2 会把常见差值压到 0.24 以下，导致 valence 全部挤在中性附近、
 * 象限区分度不足。实测 32 首样本后标定为 1.5。
 */
function compress(delta) {
  return Math.tanh(delta / 1.5);
}

/**
 * 从 mood 分数推导连续的 valence / arousal (0..1)
 *
 * @param {ArrayLike<number>} moodScores 56 个 mood 分数 (z-score)
 * @param {string[]} moodNames           56 个标签名
 */
export function deriveAffect(moodScores, moodNames) {
  const pos = groupScore(moodScores, moodNames, POSITIVE);
  const neg = groupScore(moodScores, moodNames, NEGATIVE);
  const hi = groupScore(moodScores, moodNames, HIGH_AROUSAL);
  const lo = groupScore(moodScores, moodNames, LOW_AROUSAL);

  const valence = (compress(pos - neg) + 1) / 2;
  const arousal = (compress(hi - lo) + 1) / 2;

  return {
    valence: Number(valence.toFixed(4)),
    arousal: Number(arousal.toFixed(4)),
    components: {
      positive: Number(pos.toFixed(4)),
      negative: Number(neg.toFixed(4)),
      highArousal: Number(hi.toFixed(4)),
      lowArousal: Number(lo.toFixed(4)),
    },
  };
}

/**
 * 根据 valence / arousal 给出 Russell 象限与中文标签
 */
export function classifyMood(valence, arousal) {
  const quadrant =
    valence >= 0.5 && arousal >= 0.5 ? 'Q1'
      : valence < 0.5 && arousal >= 0.5 ? 'Q2'
        : valence < 0.5 && arousal < 0.5 ? 'Q3'
          : 'Q4';

  const labels = {
    Q1: ['欢快', '明快', '欢愉', '积极向上'],
    Q2: ['紧张', '激动', '压迫', '躁动'],
    Q3: ['沉静', '忧伤', '低落', '内敛'],
    Q4: ['平静', '放松', '舒缓', '温和'],
  };

  const dist = Math.hypot(valence - 0.5, arousal - 0.5) / Math.SQRT2;
  const intensity =
    dist > 0.6 ? '强烈' : dist > 0.35 ? '中等' : dist > 0.15 ? '轻微' : '中性';

  return {
    quadrant,
    label: labels[quadrant][0],
    candidates: labels[quadrant],
    intensity,
    intensityNorm: Number(Math.min(1, dist / 0.7071).toFixed(4)),
  };
}

/**
 * 生成一句可读描述
 */
export function describeMood(valence, arousal, mood) {
  const vDesc = valence >= 0.7 ? '偏明亮正面' : valence >= 0.55 ? '略偏正面'
    : valence >= 0.45 ? '中性偏正' : valence >= 0.3 ? '略偏消沉' : '明显消沉';
  const aDesc = arousal >= 0.7 ? '强烈激昂' : arousal >= 0.55 ? '较为活跃'
    : arousal >= 0.45 ? '平稳' : arousal >= 0.3 ? '偏克制' : '非常安静';
  return `${vDesc} · ${aDesc} (${mood.label} / ${mood.intensity})`;
}
