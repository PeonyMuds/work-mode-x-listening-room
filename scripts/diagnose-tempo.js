/**
 * 诊断：打印 tempo 概率分布，检查倍频/半频
 */
import { prepareLvwInput } from '../src/audio-pipeline.js';
import { infer } from '../src/lvw-inferencer.js';

const files = process.argv.slice(2);
for (const file of files) {
  const { pcm } = await prepareLvwInput(file);
  const raw = await infer(pcm);
  const tp = raw.tempoProbs;

  // 找所有局部峰
  const peaks = [];
  for (let i = 1; i < 255; i++) {
    if (tp[i] > tp[i - 1] && tp[i] >= tp[i + 1] && tp[i] > 0.005) {
      peaks.push({ bin: i, bpm: 30 + i, p: tp[i] });
    }
  }
  peaks.sort((a, b) => b.p - a.p);

  console.log(`\n=== ${file.split(/[\\/]/).pop()} ===`);
  console.log(`模型输出 bpm: ${raw.bpm}`);
  console.log('top 6 峰:');
  for (const pk of peaks.slice(0, 6)) {
    const half = pk.bpm / 2;
    const dbl = pk.bpm * 2;
    const halfBin = half - 30, dblBin = dbl - 30;
    const sumAt = (c) => {
      if (c < 0 || c > 255) return 0;
      let s = 0;
      for (let k = Math.max(0, c - 2); k <= Math.min(255, c + 2); k++) s += tp[k];
      return s;
    };
    console.log(
      `  bpm=${pk.bpm.toFixed(1).padStart(6)} p=${pk.p.toFixed(4)}` +
      `  | 半频 ${half.toFixed(1).padStart(6)} sum=${sumAt(Math.round(halfBin)).toFixed(4)}` +
      `  | 倍频 ${dbl.toFixed(1).padStart(6)} sum=${sumAt(Math.round(dblBin)).toFixed(4)}`
    );
  }
}
