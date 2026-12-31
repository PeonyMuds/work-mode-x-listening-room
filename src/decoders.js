/**
 * 音频解码 —— 按扩展名分派到对应 WASM 解码器
 *
 * FLAC : @wasm-audio-decoders/flac   (MIT)
 * MP3  : mpg123-decoder               (MIT)
 *
 * 注意: 解码器返回的 Float32Array 指向 WASM 堆内存，
 *       必须先复制出来才能释放解码器，否则数据会被清零。
 */
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { FLACDecoder } from '@wasm-audio-decoders/flac';
import { MPEGDecoder } from 'mpg123-decoder';

/**
 * @typedef {object} DecodedAudio
 * @property {Float32Array[]} channelData  已复制到 JS 堆的声道数据
 * @property {number} sampleRate
 * @property {number} samplesDecoded
 * @property {number} bitDepth
 */

/**
 * 解码音频文件
 * @param {string} filePath
 * @returns {Promise<DecodedAudio>}
 */
export async function decodeAudio(filePath) {
  const bytes = await readFile(filePath);
  const ext = extname(filePath).toLowerCase();
  const data = new Uint8Array(bytes);

  if (ext === '.flac') return decodeFlac(data);
  if (ext === '.mp3' || ext === '.mp2' || ext === '.mp1') return decodeMpeg(data);

  throw new Error(
    `不支持的文件格式: ${ext || '(无扩展名)'}\n` +
    `当前支持: .flac, .mp3` +
    `\n其他格式请先用 ffmpeg 转成 FLAC 或 MP3。`
  );
}

async function decodeFlac(data) {
  const decoder = new FLACDecoder();
  try {
    await decoder.ready;
    const result = await decoder.decodeFile(data);
    if (!result?.channelData?.length) {
      throw new Error('FLAC 解码结果为空');
    }
    return {
      // 必须复制: 释放 decoder 会清零 WASM 堆
      channelData: result.channelData.map((ch) => new Float32Array(ch)),
      sampleRate: result.sampleRate,
      samplesDecoded: result.samplesDecoded,
      bitDepth: result.bitDepth,
    };
  } finally {
    decoder.free();
  }
}

async function decodeMpeg(data) {
  const decoder = new MPEGDecoder();
  try {
    await decoder.ready;
    // MPEGDecoder 只有 decode(data)，且是同步的
    const result = decoder.decode(data);
    if (!result?.channelData?.length) {
      throw new Error('MP3 解码结果为空');
    }
    return {
      channelData: result.channelData.map((ch) => new Float32Array(ch)),
      sampleRate: result.sampleRate,
      samplesDecoded: result.samplesDecoded,
      bitDepth: 16,
    };
  } finally {
    decoder.free();
  }
}
