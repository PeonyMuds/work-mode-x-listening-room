/**
 * LvW-MusicTag 推理器 —— onnxruntime-web (MIT)
 *
 * 模型: Lucasgitguy-co/LvW-MusicTag  (Apache-2.0)
 * 输入: spec  float32 [4, 1, 160, 256]
 * 输出: tempo[4,256]  key[4,24]  mood[4,56]  genre[4,16]
 */
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as ort from 'onnxruntime-web';

import { buildInput, decodeOutputs, NBINS, NFRAMES, NCROPS } from './lvw-frontend.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const MODELS_DIR = join(ROOT, 'models');
const MODEL_PATH = join(MODELS_DIR, 'lvw-musictag.onnx');
const LABELS_PATH = join(MODELS_DIR, 'labels.json');
const GATES_PATH = join(MODELS_DIR, 'gates.json');

const ortDist = resolve(ROOT, 'node_modules', 'onnxruntime-web', 'dist');

let sessionPromise = null;
let labelsPromise = null;
let gatesPromise = null;

async function createSession() {
  if (!existsSync(MODEL_PATH)) {
    throw new Error(`模型不存在: ${MODEL_PATH}\n请先运行: node scripts/download-lvw-model.js`);
  }

  ort.env.wasm.wasmPaths = {
    mjs: pathToFileURL(join(ortDist, 'ort-wasm-simd-threaded.mjs')).href,
    wasm: pathToFileURL(join(ortDist, 'ort-wasm-simd-threaded.wasm')).href,
  };
  ort.env.wasm.numThreads = 1;
  ort.env.logLevel = 'error';

  const model = await readFile(MODEL_PATH);
  return ort.InferenceSession.create(model, {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  });
}

function getSession() {
  if (!sessionPromise) {
    sessionPromise = createSession().catch((err) => {
      sessionPromise = null;
      throw err;
    });
  }
  return sessionPromise;
}

export function getLabels() {
  if (!labelsPromise) {
    labelsPromise = readFile(LABELS_PATH, 'utf8').then(JSON.parse);
  }
  return labelsPromise;
}

export function getGates() {
  if (!gatesPromise) {
    gatesPromise = readFile(GATES_PATH, 'utf8').then(JSON.parse);
  }
  return gatesPromise;
}

/**
 * 对单声道 16kHz PCM 做推理
 * @param {Float32Array} pcm16k
 */
export async function infer(pcm16k) {
  const session = await getSession();
  const spec = buildInput(pcm16k);
  const tensor = new ort.Tensor('float32', spec, [NCROPS, 1, NBINS, NFRAMES]);
  const out = await session.run({ spec: tensor });
  return decodeOutputs(out, NCROPS);
}

export async function dispose() {
  if (sessionPromise) {
    const session = await sessionPromise.catch(() => null);
    if (session) await session.release();
    sessionPromise = null;
  }
}
