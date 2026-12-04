import { devNull } from 'node:os';

// Archive safety budgets, independent of model derivative dimensions.
export const JPEG_MAX_PIXELS = 268402689;
export const JPEG_DECODE_SECONDS = 120;
const invalid = () => Object.assign(new Error('JPEG 结构或图像数据无效、不完整'), { code: 'MEDIA_INVALID_IMAGE' });
const budget = () => Object.assign(new Error(`JPEG 完整校验超过安全预算（${JPEG_MAX_PIXELS} 像素或 ${JPEG_DECODE_SECONDS} 秒）`), { code: 'MEDIA_IMAGE_LIMIT' });

// Incremental marker/entropy framing. Only SOF/SOS payloads are retained;
// APP/COM and post-EOI bytes never need to be buffered.
export class JpegStructure {
  state = 'prefix';
  prefix = 0;
  frame = undefined;
  scans = 0;
  entropy = 0;
  done = false;
  write(bytes) {
    for (const byte of bytes) {
      if (this.done) break;
      switch (this.state) {
        case 'prefix':
          if (byte !== [0xff, 0xd8][this.prefix++]) throw invalid();
          if (this.prefix === 2) this.state = 'marker';
          break;
        case 'marker':
          if (byte !== 0xff) throw invalid();
          this.state = 'markerCode';
          break;
        case 'entropy':
          if (byte === 0xff) this.state = 'entropyCode';
          else this.entropy++;
          break;
        case 'entropyCode':
          if (byte === 0xff) break;
          if (byte === 0 || byte >= 0xd0 && byte <= 0xd7) {
            this.entropy++;
            this.state = 'entropy';
            break;
          }
          this.marker(byte);
          break;
        case 'markerCode':
          if (byte !== 0xff) this.marker(byte);
          break;
        case 'lengthHi':
          this.length = byte << 8;
          this.state = 'lengthLo';
          break;
        case 'lengthLo':
          this.remaining = (this.length | byte) - 2;
          if (this.remaining < 0) throw invalid();
          this.payload = this.code === 0xda || this.code >= 0xc0 && this.code <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(this.code) ? [] : undefined;
          this.state = 'payload';
          if (!this.remaining) this.segment();
          break;
        case 'payload':
          this.payload?.push(byte);
          if (--this.remaining === 0) this.segment();
          break;
      }
    }
  }
  marker(code) {
    if (code === 0xd9) {
      if (!this.frame || !this.scans || !this.entropy) throw invalid();
      this.done = true;
      return;
    }
    if (code === 0 || code === 0xd8 || code === 1 || code >= 0xd0 && code <= 0xd7) throw invalid();
    this.code = code;
    this.state = 'lengthHi';
  }
  segment() {
    const p = this.payload;
    if (this.code === 0xda) {
      if (!this.frame || !p || p.length !== 4 + 2 * p[0] || !p[0] || p[0] > this.frame.components.length) throw invalid();
      const ids = Array.from({length:p[0]}, (_, i) => p[1 + i * 2]);
      if (new Set(ids).size !== ids.length || ids.some(id => !this.frame.components.includes(id))) throw invalid();
      this.scans++;
      this.state = 'entropy';
    } else {
      if (p) {
        // Keep all SOF variants in the framing layer. The native decoder
        // decides which JPEG coding modes it can fully validate.
        if (this.frame || p.length < 6 || p.length !== 6 + 3 * p[5] || !p[5] || p[0] < 2 || p[0] > 16) throw invalid();
        const height = p[1] * 256 + p[2], width = p[3] * 256 + p[4];
        if (!width || !height) throw invalid();
        if (width * height > JPEG_MAX_PIXELS) throw budget();
        const components = Array.from({length:p[5]}, (_, i) => p[6 + i * 3]);
        if (new Set(components).size !== components.length) throw invalid();
        this.frame = {width, height, components};
      }
      this.state = 'marker';
    }
    this.payload = undefined;
  }
  finish() {
    if (!this.done) throw invalid();
    return {width:this.frame.width, height:this.frame.height};
  }
}

export function inspectJpegBytes(bytes) {
  const parser = new JpegStructure();
  parser.write(bytes);
  return parser.finish();
}

export async function decodeJpegStrict(input) {
  const {default:sharp} = await import('sharp');
  try {
    // Sharp's Node output stream buffers the entire output internally. Use
    // libvips' native streaming PNG writer to the null device instead.
    await sharp(input, {failOn:'warning', limitInputPixels:JPEG_MAX_PIXELS, sequentialRead:true})
      .timeout({seconds:JPEG_DECODE_SECONDS}).png({compressionLevel:0}).toFile(devNull);
  } catch (error) {
    if (/pixel limit|timeout|timed out/i.test(error.message)) throw budget();
    throw invalid();
  }
}
