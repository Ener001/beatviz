/**
 * Minimal RIFF/WAVE codec (PCM 8/16/24/32-bit int, 32/64-bit float, WAVE_FORMAT_EXTENSIBLE).
 * Used by the headless CLI analyzer and tests; the browser uses decodeAudioData instead.
 */

export interface DecodedAudio {
  sampleRate: number;
  channels: Float32Array[];
}

const FORMAT_PCM = 1;
const FORMAT_FLOAT = 3;
const FORMAT_EXTENSIBLE = 0xfffe;

export function decodeWav(bytes: ArrayBuffer | Uint8Array): DecodedAudio {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const tag = (o: number) => String.fromCharCode(u8[o], u8[o + 1], u8[o + 2], u8[o + 3]);
  if (u8.byteLength < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('not a RIFF/WAVE file');

  let format = 0;
  let channelCount = 0;
  let sampleRate = 0;
  let bits = 0;
  let dataOffset = -1;
  let dataLength = 0;

  let p = 12;
  while (p + 8 <= u8.byteLength) {
    const id = tag(p);
    const size = view.getUint32(p + 4, true);
    const body = p + 8;
    if (id === 'fmt ') {
      format = view.getUint16(body, true);
      channelCount = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
      bits = view.getUint16(body + 14, true);
      if (format === FORMAT_EXTENSIBLE && size >= 40) format = view.getUint16(body + 24, true);
    } else if (id === 'data') {
      dataOffset = body;
      dataLength = Math.min(size, u8.byteLength - body);
      break;
    }
    p = body + size + (size & 1); // chunks are word-aligned
  }
  if (!sampleRate || !channelCount) throw new Error('missing fmt chunk');
  if (dataOffset < 0) throw new Error('missing data chunk');
  if (format !== FORMAT_PCM && format !== FORMAT_FLOAT) throw new Error(`unsupported WAV format ${format}`);

  const bytesPerSample = bits / 8;
  const frames = Math.floor(dataLength / (bytesPerSample * channelCount));
  const channels = Array.from({ length: channelCount }, () => new Float32Array(frames));

  for (let f = 0; f < frames; f++) {
    for (let c = 0; c < channelCount; c++) {
      const o = dataOffset + (f * channelCount + c) * bytesPerSample;
      let v: number;
      if (format === FORMAT_FLOAT) {
        v = bits === 64 ? view.getFloat64(o, true) : view.getFloat32(o, true);
      } else if (bits === 8) {
        v = (view.getUint8(o) - 128) / 128;
      } else if (bits === 16) {
        v = view.getInt16(o, true) / 32768;
      } else if (bits === 24) {
        const x = view.getUint8(o) | (view.getUint8(o + 1) << 8) | (view.getInt8(o + 2) << 16);
        v = x / 8388608;
      } else if (bits === 32) {
        v = view.getInt32(o, true) / 2147483648;
      } else {
        throw new Error(`unsupported bit depth ${bits}`);
      }
      channels[c][f] = v;
    }
  }
  return { sampleRate, channels };
}

/** Encode mono/multi-channel float audio as 16-bit PCM WAV. */
export function encodeWav16(audio: DecodedAudio): Uint8Array {
  const ch = audio.channels.length;
  const frames = audio.channels[0]?.length ?? 0;
  const dataBytes = frames * ch * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const v = new DataView(buf);
  const str = (o: number, s: string) => {
    for (let i = 0; i < 4; i++) v.setUint8(o + i, s.charCodeAt(i));
  };
  str(0, 'RIFF');
  v.setUint32(4, 36 + dataBytes, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, FORMAT_PCM, true);
  v.setUint16(22, ch, true);
  v.setUint32(24, audio.sampleRate, true);
  v.setUint32(28, audio.sampleRate * ch * 2, true);
  v.setUint16(32, ch * 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, dataBytes, true);
  let o = 44;
  for (let f = 0; f < frames; f++) {
    for (let c = 0; c < ch; c++) {
      const s = Math.max(-1, Math.min(1, audio.channels[c][f]));
      v.setInt16(o, Math.round(s < 0 ? s * 32768 : s * 32767), true);
      o += 2;
    }
  }
  return new Uint8Array(buf);
}

/** Average all channels into one. */
export function toMono(audio: DecodedAudio): Float32Array {
  const { channels } = audio;
  if (channels.length === 1) return channels[0];
  const out = new Float32Array(channels[0].length);
  for (const c of channels) for (let i = 0; i < out.length; i++) out[i] += c[i] / channels.length;
  return out;
}
