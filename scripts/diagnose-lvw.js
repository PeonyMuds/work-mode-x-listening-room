/**
 * 诊断：检查 tempo 概率分布 (倍频问题) 与 mood 标签极性覆盖
 */
import { analyzeLvw } from '../src/lvw-analyzer.js';
import { getLabels } from '../src/lvw-inferencer.js';
import { readFile } from 'node:fs/promises';

const file = process.argv[2] || 'F:\\WorkMusicStudio\\audio\\张韶涵 - 梦里花.flac';
const r = await analyzeLvw(file);
const labels = await getLabels();

console.log('=== tempo / key ===');
console.log('bpm:', r.tempo.bpm, ' key:', r.tempo.key, ' conf:', r.tempo.keyConfidence);

console.log('\n=== mood 分数 (z-score, 上游语义: >1 算明确命中) ===');
for (const m of r.moodTags) {
  console.log(`  ${m.tag.padEnd(14)} ${String(m.score).padStart(8)}  auc=${m.auc}`);
}

console.log('\n=== 极性分组标签覆盖检查 ===');
const mod = await import('../src/lvw-affect.js');
const src = await readFile(new URL('../src/lvw-affect.js', import.meta.url), 'utf8');
for (const table of ['POSITIVE', 'NEGATIVE', 'HIGH_AROUSAL', 'LOW_AROUSAL']) {
  const m = src.match(new RegExp(`const ${table} = \\{([\\s\\S]*?)\\n\\};`));
  if (!m) continue;
  const tags = [...m[1].matchAll(/^\s{2}(\w+):/gm)].map((x) => x[1]);
  const missing = tags.filter((t) => !labels.moods.includes(t));
  const present = tags.filter((t) => labels.moods.includes(t));
  console.log(`${table}: ${present.length}/${tags.length} 存在`);
  if (missing.length) console.log(`   不存在: ${missing.join(', ')}`);
}

console.log('\n=== 分组得分明细 ===');
console.log(JSON.stringify(r.emotion.components, null, 2));
