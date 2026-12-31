/**
 * 快速验证 affect 映射的区分度 (只跑推理, 不重跑全量特征)
 */
import { prepareLvwInput } from '../src/audio-pipeline.js';
import { infer, getLabels } from '../src/lvw-inferencer.js';
import { deriveAffect } from '../src/lvw-affect.js';

const files = process.argv.slice(2);
const labels = await getLabels();

for (const file of files) {
  const { pcm } = await prepareLvwInput(file);
  const raw = await infer(pcm);
  const a = deriveAffect(raw.moodScores, labels.moods);
  const name = file.split(/[\\/]/).pop();
  console.log(
    `${name.padEnd(34)} V=${a.valence.toFixed(3)} A=${a.arousal.toFixed(3)}` +
    `  [pos ${a.components.positive.toFixed(2)} neg ${a.components.negative.toFixed(2)}` +
    ` | hi ${a.components.highArousal.toFixed(2)} lo ${a.components.lowArousal.toFixed(2)}]`
  );
}
