#!/usr/bin/env node
/**
 * 音乐情绪 & 动感分析 CLI
 *
 * 用法:
 *   node src/cli.js                        # 分析 audio/ 下所有音频
 *   node src/cli.js <file> [file...]        # 分析指定文件
 *   node src/cli.js --out out/result.json  # 输出 JSON 到文件
 *   node src/cli.js --json                 # 仅输出 JSON
 *   node src/cli.js --jobs 4               # 并发数 (默认 2)
 */
import { readdir, stat, mkdir, writeFile } from 'node:fs/promises';
import { basename, extname, join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { analyzeLvw } from './lvw-analyzer.js';
import { dispose } from './lvw-inferencer.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

const AUDIO_EXT = new Set(['.flac', '.mp3', '.wav', '.ogg', '.m4a', '.aac', '.opus']);

function parseArgs(argv) {
  const args = { files: [], out: null, json: false, quiet: false, jobs: 2 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out' || a === '-o') args.out = argv[++i];
    else if (a === '--json') args.json = true;
    else if (a === '--quiet' || a === '-q') args.quiet = true;
    else if (a === '--jobs' || a === '-j') args.jobs = Math.max(1, parseInt(argv[++i], 10) || 1);
    else if (a === '--help' || a === '-h') args.help = true;
    else args.files.push(a);
  }
  return args;
}

async function collectFiles(inputPaths) {
  const out = [];
  const walk = async (p) => {
    const s = await stat(p);
    if (s.isDirectory()) {
      const entries = await readdir(p);
      for (const e of entries) await walk(join(p, e));
    } else if (AUDIO_EXT.has(extname(p).toLowerCase())) {
      out.push(p);
    }
  };
  for (const p of inputPaths) {
    try {
      await walk(resolve(p));
    } catch {
      console.warn(`[warn] 跳过不存在的路径: ${p}`);
    }
  }
  return out.sort();
}

/** 带并发限制的批量执行 */
async function runPool(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;

  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });

  await Promise.all(runners);
  return results;
}

function pad(s, n) {
  const str = String(s);
  const width = [...str].reduce((w, ch) => w + (ch.charCodeAt(0) > 0x2e80 ? 2 : 1), 0);
  return str + ' '.repeat(Math.max(0, n - width));
}

function printTable(results) {
  console.log('');
  console.log(pad('曲目', 30) + pad('BPM', 7) + pad('调性', 12) + pad('效价', 7) + pad('唤醒', 7) + pad('情绪', 9) + 'Top Mood');
  console.log('-'.repeat(100));
  for (const r of results) {
    const name = r.name.length > 26 ? r.name.slice(0, 25) + '…' : r.name;
    const topMood = r.moodTags.slice(0, 3).map((m) => m.tag).join('/');
    console.log(
      pad(name, 30) +
      pad(r.tempo.bpm.toFixed(1), 7) +
      pad(r.tempo.key, 12) +
      pad(r.emotion.valence.toFixed(3), 7) +
      pad(r.emotion.arousal.toFixed(3), 7) +
      pad(r.emotion.label, 9) +
      topMood
    );
  }
  console.log('');
  for (const r of results) {
    console.log(`● ${r.name}`);
    console.log(`  节奏: ${r.tempo.bpm} BPM   调性: ${r.tempo.key} (置信 ${r.tempo.keyConfidence})   流派: ${r.genres.map((g) => `${g.genre} ${g.p}`).join(', ')}`);
    console.log(`  情绪: ${r.emotion.description}  [${r.emotion.quadrant}]`);
    console.log(
      `  Mood: ${r.moodTags.map((m) => `${m.tag} ${m.score}${m.auc !== null ? ` (auc ${m.auc})` : ''}`).join('  ')}`
    );
    console.log(
      `  动感: ${r.dynamics.level} / ${r.dynamics.tone}  ` +
      `能量=${r.dynamics.energyLevel}(${r.dynamics.energy}) ` +
      `明亮=${r.dynamics.brightness} 律动=${r.dynamics.rhythmScore} ` +
      `厚度=${r.dynamics.bandBalance} 刺耳=${r.dynamics.sharpness}`
    );
    console.log('');
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    console.log(`音乐情绪 & 动感分析  (LvW-MusicTag)

用法:
  node src/cli.js [选项] [文件或目录...]

选项:
  -o, --out <path>   将结果写入 JSON 文件
  -j, --jobs <n>     并发分析数 (默认 2)
      --json         仅输出 JSON (stdout)
  -q, --quiet        仅输出 JSON, 不打印表格
  -h, --help         显示帮助

默认分析目录: audio/
模型: models/lvw-musictag.onnx (如缺失请运行 node scripts/download-lvw-model.js)`);
    return;
  }

  const targets = args.files.length ? args.files : [join(ROOT, 'audio')];
  const files = await collectFiles(targets);

  if (files.length === 0) {
    console.error('未找到可分析的音频文件。');
    process.exitCode = 1;
    return;
  }

  const showProgress = !args.quiet && !args.json;
  const results = [];
  const errors = [];
  let done = 0;

  const started = Date.now();
  const outcomes = await runPool(files, args.jobs, async (file) => {
    try {
      const r = await analyzeLvw(file);
      if (showProgress) {
        done++;
        process.stdout.write(`[${done}/${files.length}] ${basename(file)} -> ${r.tempo.bpm} BPM, ${r.emotion.label}\n`);
      }
      return { ok: true, result: r };
    } catch (err) {
      if (showProgress) {
        done++;
        process.stdout.write(`[${done}/${files.length}] ${basename(file)} -> 失败: ${err.message}\n`);
      }
      return { ok: false, file, error: err.message };
    }
  });

  for (const o of outcomes) {
    if (o.ok) {
      results.push({ ...o.result, name: basename(o.result.file) });
    } else {
      errors.push({ file: o.file, error: o.error });
    }
  }

  const elapsed = ((Date.now() - started) / 1000).toFixed(1);

  if (args.out) {
    await mkdir(dirname(resolve(args.out)), { recursive: true });
    await writeFile(
      resolve(args.out),
      JSON.stringify({ meta: { elapsedSec: Number(elapsed), count: results.length }, results, errors }, null, 2),
      'utf8'
    );
    if (!args.quiet && !args.json) console.log(`\n结果已写入: ${resolve(args.out)}`);
  }

  if (args.json) {
    console.log(JSON.stringify({ meta: { elapsedSec: Number(elapsed), count: results.length }, results, errors }, null, 2));
  } else if (!args.quiet) {
    printTable(results);
    console.log(`耗时 ${elapsed}s (${results.length} 首, ${errors.length} 个失败)`);
    if (errors.length) {
      console.log('\n失败文件:');
      for (const e of errors) console.log(`  - ${basename(e.file)}: ${e.error}`);
    }
    console.log('');
  }

  await dispose();
}

main().catch((err) => {
  console.error('致命错误:', err);
  process.exitCode = 1;
});
