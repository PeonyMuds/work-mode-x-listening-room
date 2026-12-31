/**
 * 读取音频文件内嵌的曲目信息与封面
 *
 * 支持:
 *   - FLAC: Vorbis Comment (TITLE / ARTIST / ALBUM / DATE / GENRE) + PICTURE 块
 *   - MP3:  ID3v2.3 / ID3v2.4 文本帧 (TIT2 / TPE1 / TALB / TDRC / TYER / TCON)
 *           与 APIC 帧
 *
 * 返回值:
 *   { title, artist, album, year, genre, cover: { mime, data } | null }
 * 所有文本字段为去除首尾空白后的字符串（缺失为空字符串）。
 */
import { open } from 'node:fs/promises';

const MAX_PICTURE_BYTES = 12 * 1024 * 1024;

async function readAt(fh, pos, len) {
  const buf = Buffer.alloc(len);
  const { bytesRead } = await fh.read(buf, 0, len, pos);
  return buf.subarray(0, bytesRead);
}

function cleanText(s) {
  return String(s ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\u0000+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function sniffImageMime(declared, data) {
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) {
    return 'image/png';
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    data.length >= 12 &&
    data.subarray(0, 4).toString('latin1') === 'RIFF' &&
    data.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (data.length >= 6 && data.subarray(0, 3).toString('latin1') === 'GIF') return 'image/gif';
  return declared || 'image/jpeg';
}

function decodeId3Text(buf, encoding) {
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
  return cleanText(text);
}

// ---------------------------------------------------------------------------
// FLAC
// ---------------------------------------------------------------------------

async function readFlac(fh, fileSize) {
  const result = { title: '', artist: '', album: '', year: '', genre: '', cover: null };
  let pos = 4; // 'fLaC'
  while (pos + 4 <= fileSize) {
    const head = await readAt(fh, pos, 4);
    if (head.length < 4) break;
    const last = (head[0] & 0x80) !== 0;
    const type = head[0] & 0x7f;
    const len = head.readUIntBE(1, 3);
    const dataPos = pos + 4;
    if (dataPos + len > fileSize) break;

    if (type === 4 && len <= 1024 * 1024) {
      const data = await readAt(fh, dataPos, len);
      if (data.length >= 8) {
        let p = 0;
        const vendorLen = data.readUInt32LE(p);
        p += 4 + vendorLen;
        if (p + 4 <= data.length) {
          const count = data.readUInt32LE(p);
          p += 4;
          const tags = {};
          for (let i = 0; i < count && p + 4 <= data.length; i++) {
            const clen = data.readUInt32LE(p);
            p += 4;
            if (p + clen > data.length) break;
            const comment = data.subarray(p, p + clen).toString('utf8');
            p += clen;
            const eq = comment.indexOf('=');
            if (eq <= 0) continue;
            const key = comment.slice(0, eq).trim().toUpperCase();
            const value = cleanText(comment.slice(eq + 1));
            if (!value) continue;
            if (!tags[key] || key === 'ARTIST') tags[key] = value;
          }
          result.title = tags.TITLE || '';
          result.artist = tags.ARTIST || tags.ALBUMARTIST || '';
          result.album = tags.ALBUM || '';
          result.year = tags.DATE || tags.YEAR || '';
          result.genre = tags.GENRE || '';
        }
      }
    } else if (type === 6 && len > 8 && len <= MAX_PICTURE_BYTES) {
      const data = await readAt(fh, dataPos, len);
      if (data.length >= 32) {
        let p = 0;
        const picType = data.readUInt32BE(p);
        p += 4;
        const mimeLen = data.readUInt32BE(p);
        p += 4;
        if (p + mimeLen + 4 <= data.length) {
          const mime = data.subarray(p, p + mimeLen).toString('latin1').trim().toLowerCase();
          p += mimeLen;
          const descLen = data.readUInt32BE(p);
          p += 4 + descLen;
          if (p + 20 <= data.length) {
            p += 16; // width, height, depth, colors
            const dataLen = data.readUInt32BE(p);
            p += 4;
            if (p + dataLen <= data.length) {
              const candidate = {
                picType,
                mime: mime || 'image/jpeg',
                data: Buffer.from(data.subarray(p, p + dataLen)),
              };
              if (!result.cover || picType === 3) result.cover = candidate;
            }
          }
        }
      }
    }
    if (last) break;
    pos = dataPos + len;
  }

  if (result.cover) {
    result.cover = {
      mime: sniffImageMime(result.cover.mime, result.cover.data),
      data: result.cover.data,
    };
  }
  return result;
}

// ---------------------------------------------------------------------------
// MP3 / ID3v2
// ---------------------------------------------------------------------------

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

function parseApic(frame) {
  if (frame.length < 4) return null;
  const encoding = frame[0];
  let p = 1;
  let z = frame.indexOf(0, p);
  if (z === -1) return null;
  const mime = frame.subarray(p, z).toString('latin1').trim().toLowerCase() || 'image/jpeg';
  p = z + 1;
  if (p >= frame.length) return null;
  const picType = frame[p];
  p += 1;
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
    z = frame.indexOf(0, p);
    if (z === -1) return null;
    p = z + 1;
  }
  if (p >= frame.length) return null;
  return { picType, mime, data: Buffer.from(frame.subarray(p)) };
}

async function readId3(fh, fileSize) {
  const result = { title: '', artist: '', album: '', year: '', genre: '', cover: null };
  const header = await readAt(fh, 0, 10);
  if (header.length < 10 || header.subarray(0, 3).toString('latin1') !== 'ID3') return null;

  const ver = header[3];
  const flags = header[5];
  const tagSize = synchsafe(header, 6);
  if (ver < 2 || ver > 4 || tagSize <= 0) return null;
  if (ver === 2) return result; // ID3v2.2 不常见，直接返回空信息

  const total = Math.min(10 + tagSize, fileSize, MAX_PICTURE_BYTES + 1024 * 1024);
  let tag = await readAt(fh, 10, total - 10);
  if (!tag.length) return null;
  if (flags & 0x80) tag = deunsync(tag);

  let off = 0;
  if (flags & 0x40) {
    if (tag.length < 4) return result;
    const extSize = ver === 4 ? synchsafe(tag, 0) : tag.readUInt32BE(0);
    off += ver === 4 ? extSize : extSize + 4;
  }

  const textFrames = {};
  const covers = [];
  while (off + 10 <= tag.length) {
    const id = tag.subarray(off, off + 4).toString('latin1');
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const fsize = ver === 4 ? synchsafe(tag, off + 4) : tag.readUInt32BE(off + 4);
    const fflags = tag.readUInt16BE(off + 8);
    if (fsize <= 0) break;
    let dataStart = off + 10;
    if (ver === 4 && fflags & 0x0001) dataStart += 4;
    if (dataStart + fsize > tag.length) break;
    let frame = tag.subarray(dataStart, dataStart + fsize);
    if (ver === 4 && fflags & 0x0002) frame = deunsync(frame);

    if (id === 'APIC' && fsize <= MAX_PICTURE_BYTES) {
      const pic = parseApic(frame);
      if (pic) covers.push(pic);
    } else if (
      id === 'TIT2' ||
      id === 'TPE1' ||
      id === 'TALB' ||
      id === 'TCON' ||
      id === 'TYER' ||
      id === 'TDRC'
    ) {
      if (frame.length > 1) {
        const value = decodeId3Text(frame.subarray(1), frame[0]);
        if (value) textFrames[id] = value;
      }
    }
    off = dataStart + fsize;
  }

  result.title = textFrames.TIT2 || '';
  result.artist = textFrames.TPE1 || '';
  result.album = textFrames.TALB || '';
  result.genre = textFrames.TCON || '';
  result.year = textFrames.TDRC || textFrames.TYER || '';
  if (result.year.length >= 4) result.year = result.year.slice(0, 4);

  if (covers.length) {
    covers.sort((a, b) => (b.picType === 3 ? 1 : 0) - (a.picType === 3 ? 1 : 0));
    result.cover = {
      mime: sniffImageMime(covers[0].mime, covers[0].data),
      data: covers[0].data,
    };
  }
  return result;
}

/**
 * 读取音频文件内嵌曲目信息与封面
 * @param {string} filePath
 * @returns {Promise<{title:string, artist:string, album:string, year:string, genre:string, cover:{mime:string, data:Buffer}|null> | null>}
 */
export async function readAudioMetadata(filePath) {
  let fh;
  try {
    fh = await open(filePath, 'r');
    const st = await fh.stat();
    if (!st.isFile() || st.size < 10) return null;
    const head = (await readAt(fh, 0, 4)).toString('latin1');
    if (head === 'fLaC') return await readFlac(fh, st.size);
    if (head.slice(0, 3) === 'ID3') return await readId3(fh, st.size);
    return null;
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}
