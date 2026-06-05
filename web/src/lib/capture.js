// Microphone capture helpers for the broadcaster.
//
// startMicCapture taps the mic stream once and provides both:
//   - an AnalyserNode for the level meter, and
//   - fixed-length 16 kHz mono WAV windows for near-live transcription.
// Using one AudioContext keeps resource use low (important on iOS Safari).

const TARGET_RATE = 16000;

export function startMicCapture(stream, { intervalMs = 5000, onChunk } = {}) {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const context = new Ctx();
  context.resume().catch(() => {});

  const source = context.createMediaStreamSource(stream);
  const analyser = context.createAnalyser();
  analyser.fftSize = 512;
  source.connect(analyser);

  const sampleRate = context.sampleRate;
  const windowSamples = Math.floor((intervalMs / 1000) * sampleRate);

  let pending = []; // Float32Array pieces
  let pendingLen = 0;
  let windowStartMs = 0;

  // ScriptProcessorNode is deprecated but works everywhere including iOS Safari.
  const processor = context.createScriptProcessor(4096, 1, 1);
  processor.onaudioprocess = (e) => {
    const input = e.inputBuffer.getChannelData(0);
    pending.push(new Float32Array(input));
    pendingLen += input.length;
    if (pendingLen >= windowSamples) {
      const merged = mergeFloat32(pending, pendingLen);
      pending = [];
      pendingLen = 0;
      const down = downsample(merged, sampleRate, TARGET_RATE);
      const wav = encodeWav(down, TARGET_RATE);
      const offsetMs = Math.round(windowStartMs);
      windowStartMs += (merged.length / sampleRate) * 1000;
      if (onChunk) onChunk(wav, offsetMs);
    }
  };

  // Route through a muted gain so the processor runs without the broadcaster
  // hearing their own mic.
  const zero = context.createGain();
  zero.gain.value = 0;
  source.connect(processor);
  processor.connect(zero);
  zero.connect(context.destination);

  return {
    context,
    analyser,
    stop() {
      try {
        processor.disconnect();
        zero.disconnect();
        analyser.disconnect();
        source.disconnect();
      } catch {
        // ignore
      }
      context.close().catch(() => {});
    },
  };
}

function mergeFloat32(pieces, total) {
  const out = new Float32Array(total);
  let off = 0;
  for (const p of pieces) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

// Linear-interpolation downsample to the target rate (mono).
function downsample(input, inRate, outRate) {
  if (outRate >= inRate) return input;
  const ratio = inRate / outRate;
  const outLen = Math.floor(input.length / ratio);
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const idx = i * ratio;
    const lo = Math.floor(idx);
    const hi = Math.min(lo + 1, input.length - 1);
    const frac = idx - lo;
    out[i] = input[lo] * (1 - frac) + input[hi] * frac;
  }
  return out;
}

// Encode mono Float32 samples as a 16-bit PCM WAV Blob.
function encodeWav(samples, rate) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeStr(36, "data");
  view.setUint32(40, samples.length * 2, true);
  let off = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    off += 2;
  }
  return new Blob([view], { type: "audio/wav" });
}

// Choose a MediaRecorder mime type the browser supports, with its file ext.
export function pickRecordingMime() {
  const candidates = [
    { mime: "audio/webm;codecs=opus", ext: "webm" },
    { mime: "audio/webm", ext: "webm" },
    { mime: "audio/mp4", ext: "m4a" },
    { mime: "audio/mpeg", ext: "mp3" },
  ];
  for (const c of candidates) {
    if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(c.mime)) {
      return c;
    }
  }
  return { mime: "", ext: "webm" };
}

// mm:ss from milliseconds.
export function fmtClock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, "0")}`;
}
