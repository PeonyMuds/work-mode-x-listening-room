/**
 * 从音频文件内嵌元数据读取歌词（FLAC Vorbis Comment / MP3 ID3v2 USLT）
 *
 * 支持:
 *   - FLAC: VORBIS_COMMENT 中的 LYRICS / UNSYNCEDLYRICS / SYNCEDLYRICS 字段
 *   - MP3:  ID3v2.3 / ID3v2.4 的 USLT 帧（编码 0 latin1 / 1 UTF-16+BOM / 2 UTF-16BE / 3 UTF-8），
 *           以及 TXXX 帧中描述为 lyrics 的文本
 * 常见内容为 LRC 格式（带 [mm:ss.xx] 时间标签），也兼容纯文本歌词。
 *
 * 只按块读取文件头部的元数据区域，不整文件读入。
 */
import { open } from 'node:fs/promises';

const DEFAULTS = {
  maxMetadataBytes: 4 * 1024 * 1024,
};

async function readAt(fh, pos, len) {
  const buf = Buffer.alloc(len);
  const { bytesRead } = await fh.read(buf, 0, len, pos);
  return buf.subarray(0, bytesRead);
}

function decodeText(buf, encoding) {
  let text;
  if (encoding === 0) {
    text = buf.toString('latin1');
  } else if (encoding === 1) {
    if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
      text = buf.subarray(2).toString('utf16le');
    } else if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
      text = Buffer.from(buf.subarray(2)).swap16().toString('utf16le');
    } else {
      text = buf.toString('utf16le');
    }
  } else if (encoding === 2) {
    const even = buf.length % 2 === 0 ? buf : buf.subarray(0, buf.length - 1);
    text = Buffer.from(even).swap16().toString('utf16le');
  } else {
    text = buf.toString('utf8');
  }
  return text.replace(/^\uFEFF/, '').replace(/\u0000+$/g, '');
}

/** 去掉 UTF-16 文本中的结尾空字符 */
function trimWideNulls(text) {
  return text.replace(/\u0000+$/g, '');
}

/**
 * 解析 FLAC 元数据块中的 VORBIS_COMMENT 歌词字段
 */
async function readFlacLyrics(fh, fileSize) {
  let pos = 4; // 跳过 'fLaC'
  while (pos + 4 <= fileSize) {
    const head = await readAt(fh, pos, 4);
    if (head.length < 4) break;
    const last = (head[0] & 0x80) !== 0;
    const type = head[0] & 0x7f;
    const len = head.readUIntBE(1, 3);
    const dataPos = pos + 4;
    if (len > DEFAULTS.maxMetadataBytes) return null;
    if (type === 4) {
      if (dataPos + len > fileSize) return null;
      const data = await readAt(fh, dataPos, len);
      if (data.length < 8) return null;
      let p = 0;
      const vendorLen = data.readUInt32LE(p);
      p += 4 + vendorLen;
      if (p + 4 > data.length) return null;
      const count = data.readUInt32LE(p);
      p += 4;
      let found = null;
      for (let i = 0; i < count && p + 4 <= data.length; i++) {
        const clen = data.readUInt32LE(p);
        p += 4;
        if (p + clen > data.length) break;
        const comment = data.subarray(p, p + clen).toString('utf8');
        p += clen;
        const eq = comment.indexOf('=');
        if (eq <= 0) continue;
        const key = comment.slice(0, eq).trim().toLowerCase();
        if (key === 'lyrics' || key === 'unsyncedlyrics' || key === 'syncedlyrics') {
          const value = comment.slice(eq + 1).replace(/^\uFEFF/, '');
          if (value.trim()) found = value;
        }
      }
      if (found) return found;
    }
    if (last) break;
    pos = dataPos + len;
  }
  return null;
}

function synchsafe(buf, off) {
  return (
    ((buf[off] & 0x7f) << 21) |
    ((buf[off + 1] & 0x7f) << 14) |
    ((buf[off + 2] & 0x7f) << 7) |
    (buf[off + 3] & 0x7f)
  );
}

function deunsync(buf) {
  const out = Buffer.alloc(buf.length);
  let j = 0;
  for (let i = 0; i < buf.length; i++) {
    out[j++] = buf[i];
    if (buf[i] === 0xff && buf[i + 1] === 0x00) i++;
  }
  return out.subarray(0, j);
}

function parseUslt(frame) {
  if (frame.length < 4) return null;
  const encoding = frame[0];
  let p = 4; // encoding(1) + language(3)
  if (encoding === 1 || encoding === 2) {
    let end = -1;
    for (let i = p; i + 1 < frame.length; i += 2) {
      if (frame[i] === 0 && frame[i + 1] === 0) {
        end = i + 2;
        break;
      }
    }
    if (end === -1) return null;
    p = end;
  } else {
    const z = frame.indexOf(0, p);
    if (z === -1) return null;
    p = z + 1;
  }
  const text = trimWideNulls(decodeText(frame.subarray(p), encoding));
  return text.trim() ? text : null;
}

function parseTxxx(frame) {
  if (frame.length < 2) return null;
  const encoding = frame[0];
  let p = 1;
  let descEnd = -1;
  if (encoding === 1 || encoding === 2) {
    for (let i = p; i + 1 < frame.length; i += 2) {
      if (frame[i] === 0 && frame[i + 1] === 0) {
        descEnd = i;
        break;
      }
    }
  } else {
    const z = frame.indexOf(0, p);
    descEnd = z;
  }
  if (descEnd === -1) return null;
  const desc = decodeText(frame.subarray(p, descEnd), encoding).toLowerCase();
  const valueStart = encoding === 1 || encoding === 2 ? descEnd + 2 : descEnd + 1;
  if (!/lyric|lrc/.test(desc)) return null;
  const text = trimWideNulls(decodeText(frame.subarray(valueStart), encoding));
  return text.trim() ? text : null;
}

/**
 * 解析 MP3 ID3v2 标签中的歌词帧
 */
async function readId3Lyrics(fh, fileSize) {
  const header = await readAt(fh, 0, 10);
  if (header.length < 10 || header.subarray(0, 3).toString('latin1') !== 'ID3') return null;

  const ver = header[3];
  const flags = header[5];
  const tagSize = synchsafe(header, 6);
  if (ver < 2 || ver > 4 || tagSize <= 0) return null;
  const total = Math.min(10 + tagSize, fileSize, DEFAULTS.maxMetadataBytes);
  let tag = await readAt(fh, 10, total - 10);
  if (!tag.length) return null;
  if (flags & 0x80) tag = deunsync(tag);

  let off = 0;
  // 扩展头
  if (ver >= 3 && flags & 0x40) {
    if (tag.length < 4) return null;
    const extSize = ver === 4 ? synchsafe(tag, 0) : tag.readUInt32BE(0);
    off += ver === 4 ? extSize : extSize + 4;
  }

  const candidates = [];
  while (off + 10 <= tag.length) {
    const id = tag.subarray(off, off + 4).toString('latin1');
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const fsize = ver === 4 ? synchsafe(tag, off + 4) : tag.readUInt32BE(off + 4);
    const fflags = tag.readUInt16BE(off + 8);
    if (fsize <= 0) break;
    let dataStart = off + 10;
    if (ver === 4) {
      if (fflags & 0x0001) dataStart += 4; // 数据长度指示
    }
    if (dataStart + fsize > tag.length) break;
    let frame = tag.subarray(dataStart, dataStart + fsize);
    if ((ver === 4 && fflags & 0x0002) || (ver === 3 && fflags & 0x0080)) {
      // 帧级非同步 / 压缩不常见，跳过
      if (ver === 4 && fflags & 0x0002) frame = deunsync(frame);
    }
    if (id === 'USLT') {
      const text = parseUslt(frame);
      if (text) candidates.push({ text, weight: 2 });
    } else if (id === 'TXXX') {
      const text = parseTxxx(frame);
      if (text) candidates.push({ text, weight: 1 });
    }
    off = dataStart + fsize;
  }

  if (!candidates.length) return null;
  candidates.sort(
    (a, b) =>
      b.weight - a.weight ||
      (b.text.includes('[') ? 1 : 0) - (a.text.includes('[') ? 1 : 0) ||
      b.text.length - a.text.length
  );
  return candidates[0].text;
}

/**
 * 把歌词文本解析为行：
 *   - 含 LRC 时间标签: format='lrc', lines=[{ time, text }] (按时间排序，去掉元数据标签行)
 *   - 纯文本:          format='plain', lines=[{ time: null, text }]
 */
export function parseLyricsText(raw) {
  const source = String(raw ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .trim();
  if (!source) return null;

  const meta = {};
  const timed = [];
  const plain = [];
  const timeTag = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?(?:-\d+)?\]/g;
  const metaTag = /^\[([a-zA-Z#]+)\s*:(.*)\]$/;

  for (const rawLine of source.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;

    const metaMatch = metaTag.exec(line);
    if (metaMatch && !/^\d/.test(metaMatch[1])) {
      meta[metaMatch[1].toLowerCase()] = metaMatch[2].trim();
      continue;
    }

    timeTag.lastIndex = 0;
    if (timeTag.test(line)) {
      timeTag.lastIndex = 0;
      const times = [];
      let m;
      while ((m = timeTag.exec(line)) !== null) {
        const minutes = Number(m[1]);
        const seconds = Number(m[2]);
        const fracRaw = m[3] ?? '';
        let frac = 0;
        if (fracRaw.length === 1) frac = Number(fracRaw) / 10;
        else if (fracRaw.length === 2) frac = Number(fracRaw) / 100;
        else if (fracRaw.length === 3) frac = Number(fracRaw) / 1000;
        times.push(minutes * 60 + seconds + frac);
      }
      const text = line.replace(timeTag, '').trim();
      for (const time of times) timed.push({ time: Number(time.toFixed(3)), text });
      continue;
    }

    // 非时间标签行（例如 [作词: xxx] 之类未识别标签）按普通歌词处理
    if (metaMatch) continue;
    plain.push(line);
  }

  if (timed.length) {
    const offsetMs = Number.parseFloat(meta.offset || '0');
    const shift = Number.isFinite(offsetMs) ? offsetMs / 1000 : 0;
    const lines = timed
      .filter((l) => l.text.length > 0)
      .map((l) => ({ time: Math.max(0, Number((l.time - shift).toFixed(3))), text: l.text }))
      .sort((a, b) => a.time - b.time);
    if (lines.length) return { format: 'lrc', synced: true, lines, meta };
  }

  if (plain.length) {
    return {
      format: 'plain',
      synced: false,
      lines: plain.map((text) => ({ time: null, text })),
      meta,
    };
  }
  return null;
}

/**
 * 读取音频文件内嵌歌词并解析
 * @param {string} filePath
 * @returns {Promise<{format:'lrc'|'plain', synced:boolean, lines:{time:number|null,text:string}[], meta:Record<string,string>} | null>}
 */
export async function readLyricsFromFile(filePath) {
  let fh;
  try {
    fh = await open(filePath, 'r');
    const st = await fh.stat();
    if (!st.isFile() || st.size < 10) return null;
    const magic = await readAt(fh, 0, 4);
    const head = magic.toString('latin1');

    let raw = null;
    if (head === 'fLaC') raw = await readFlacLyrics(fh, st.size);
    else if (head.slice(0, 3) === 'ID3') raw = await readId3Lyrics(fh, st.size);
    if (!raw) return null;
    return parseLyricsText(raw);
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}
