/**
 * 下载并校验 LvW-MusicTag 模型
 *
 * 模型: Lucasgitguy-co/LvW-MusicTag  (Apache-2.0)
 * 文件: lvw-musictag.onnx (9.25 MB)
 * 源码: https://github.com/Gitguy268/lvw-musictag (Apache-2.0)
 *
 * 模型以固定 revision 拉取，SHA256 来自上游 js/musictag.ts 的常量，
 * 上游作者在浏览器端也用同样的哈希做校验。
 *
 * 授权链 (见模型卡 NOTICE):
 *   基座 CLAP2-large  laion/clap2-large-audioxl-s1B   Apache-2.0
 *   训练数据 FMA 中仅 CC BY / CC0 的 7282 首
 */
import { createWriteStream } from 'node:fs';
import { mkdir, stat, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

const MODEL_ID = 'Lucasgitguy-co/LvW-MusicTag';
// 固定 revision：上游作者同样用它来固定模型地址
const REVISION = '78af4e832612d8f6258c7ebc123cbe93acf700cd';
const BASE = `https://huggingface.co/${MODEL_ID}/resolve/${REVISION}`;

const FILES = [
  { name: 'lvw-musictag.onnx', sha256: '2edac35f99d84fc55f4fad833c54af46132562cb472a8befd18107868e07907d' },
  { name: 'labels.json', sha256: null },
  { name: 'gates.json', sha256: null },
];

const MODELS_DIR = join(ROOT, 'models');

async function sha256(filePath) {
  const hash = createHash('sha256');
  hash.update(await readFile(filePath));
  return hash.digest('hex');
}

async function exists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function download(url, dest) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`下载失败 ${url}: HTTP ${res.status}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(dest));
}

async function main() {
  await mkdir(MODELS_DIR, { recursive: true });

  for (const file of FILES) {
    const dest = join(MODELS_DIR, file.name);

    if (await exists(dest)) {
      if (file.sha256) {
        const actual = await sha256(dest);
        if (actual === file.sha256) {
          console.log(`[model] ${file.name} 已存在且校验通过.`);
          continue;
        }
        console.warn(`[model] ${file.name} sha256 不匹配, 重新下载.`);
      } else {
        console.log(`[model] ${file.name} 已存在.`);
        continue;
      }
    }

    console.log(`[model] 下载 ${file.name} ...`);
    await download(`${BASE}/${file.name}`, dest);

    if (file.sha256) {
      const actual = await sha256(dest);
      if (actual !== file.sha256) {
        throw new Error(`${file.name} sha256 校验失败: 期望 ${file.sha256}, 实际 ${actual}`);
      }
      await writeFile(`${dest}.sha256`, `${actual}  ${file.name}\n`);
      console.log(`[model] ${file.name} 下载完成, sha256 校验通过.`);
    } else {
      console.log(`[model] ${file.name} 下载完成.`);
    }
  }
}

main().catch((err) => {
  console.error('[model] 失败:', err.message);
  process.exitCode = 1;
});
