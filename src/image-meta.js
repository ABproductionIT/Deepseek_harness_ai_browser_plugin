/**
 * Minimal raster/vector image sniffing: MIME plus pixel dimensions without any
 * native dependency. Covers PNG, JPEG, GIF, WebP, SVG, ICO basics.
 * @param {Buffer} buffer
 */
export function imageInfo(buffer) {
  const result = { mime: null, width: null, height: null };
  if (!buffer || buffer.length < 12) return result;

  // PNG: signature + IHDR
  if (buffer[0] === 0x89 && buffer.toString('ascii', 1, 4) === 'PNG') {
    result.mime = 'image/png';
    if (buffer.length >= 24) {
      result.width = buffer.readUInt32BE(16);
      result.height = buffer.readUInt32BE(20);
    }
    return result;
  }

  // GIF
  const head6 = buffer.toString('ascii', 0, 6);
  if (head6 === 'GIF87a' || head6 === 'GIF89a') {
    result.mime = 'image/gif';
    result.width = buffer.readUInt16LE(6);
    result.height = buffer.readUInt16LE(8);
    return result;
  }

  // JPEG: walk markers looking for SOF0..SOF3/SOF5..SOF7
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    result.mime = 'image/jpeg';
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      let marker = buffer[offset + 1];
      if (marker === 0xff) {
        offset += 1;
        continue;
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      if (marker === 0xda) break;
      const length = buffer.readUInt16BE(offset + 2);
      if (length < 2) break;
      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc
      ) {
        result.height = buffer.readUInt16BE(offset + 5);
        result.width = buffer.readUInt16BE(offset + 7);
        break;
      }
      offset += 2 + length;
    }
    return result;
  }

  // WebP
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    result.mime = 'image/webp';
    const chunk = buffer.toString('ascii', 12, 16);
    if (chunk === 'VP8X' && buffer.length >= 30) {
      result.width = 1 + buffer.readUIntLE(24, 3);
      result.height = 1 + buffer.readUIntLE(27, 3);
    } else if (chunk === 'VP8 ' && buffer.length >= 30) {
      result.width = buffer.readUInt16LE(26) & 0x3fff;
      result.height = buffer.readUInt16LE(28) & 0x3fff;
    } else if (chunk === 'VP8L' && buffer.length >= 25) {
      const b0 = buffer.readUInt32LE(21);
      result.width = (b0 & 0x3fff) + 1;
      result.height = ((b0 >> 14) & 0x3fff) + 1;
    }
    return result;
  }

  // SVG (dimensions are optional and often viewBox-only)
  const text = buffer.toString('utf8', 0, Math.min(buffer.length, 2000));
  if (/<svg[\s>]/i.test(text)) {
    result.mime = 'image/svg+xml';
    const width = text.match(/\bwidth\s*=\s*["']([\d.]+)/i);
    const height = text.match(/\bheight\s*=\s*["']([\d.]+)/i);
    if (width) result.width = Math.round(Number(width[1]));
    if (height) result.height = Math.round(Number(height[1]));
    return result;
  }

  // ICO
  if (buffer[0] === 0 && buffer[1] === 0 && buffer[2] === 1 && buffer[3] === 0 && buffer.length >= 8) {
    result.mime = 'image/x-icon';
    result.width = buffer[6] || 256;
    result.height = buffer[7] || 256;
    return result;
  }

  return result;
}

const EXTENSIONS = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/avif': 'avif',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
  'image/bmp': 'bmp',
};

export function extensionForMime(mime) {
  return EXTENSIONS[String(mime ?? '').toLowerCase().split(';')[0].trim()] ?? 'img';
}
