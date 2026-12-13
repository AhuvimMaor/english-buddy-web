// Client-side speech-activity timeline for one speaker's recording.
//
// While a call records, we sample the mic level (RMS) every ~100ms and keep
// the stretches where the speaker was actually talking, in seconds relative to
// the moment the MediaRecorder started (the same clock Whisper's timestamps
// use). The server uses it to
//   - anchor a segment's start onto the real speech onset (Whisper stretches
//     the first segment after silence back to 0.0), and
//   - drop text Whisper invented on silence.
//
// The pure parts (detector, compaction, parsing) are unit tested. The browser
// meter is a best-effort no-op when Web Audio is missing or suspended: it then
// reports null ("unknown"), which the server treats as "no timeline", never as
// "no speech".

export type SpeechInterval = [number, number];

// Firestore cannot store nested arrays, so intervals are saved flattened:
// [s0, e0, s1, e1, ...]. MAX_INTERVALS keeps the call document tiny.
export const MAX_INTERVALS = 200;
export const SAMPLE_INTERVAL_MS = 100;

export interface DetectorOptions {
  absoluteMinRms?: number; // never treat anything below this as speech
  floorMultiplier?: number; // speech threshold relative to the noise floor
  floorMargin?: number; // plus this absolute margin
  hangoverSeconds?: number; // keep an interval open through short pauses
  minSpeechSeconds?: number; // ignore blips shorter than this
}

const DEFAULTS: Required<DetectorOptions> = {
  absoluteMinRms: 0.01,
  floorMultiplier: 2.5,
  floorMargin: 0.005,
  hangoverSeconds: 0.4,
  minSpeechSeconds: 0.08,
};

// Voice-activity detector over RMS samples with an adaptive noise floor. The
// floor follows quiet levels quickly downwards and creeps upwards slowly, so
// a steady room noise stops counting as speech after a few seconds while
// someone talking does not drag the floor up with them.
export class SpeechActivityDetector {
  private o: Required<DetectorOptions>;
  private floor: number | null = null;
  private openStart: number | null = null;
  private lastLoud = 0;
  private intervals: SpeechInterval[] = [];

  constructor(opts: DetectorOptions = {}) {
    this.o = { ...DEFAULTS, ...opts };
  }

  threshold(): number {
    const f = this.floor ?? 0;
    return Math.max(this.o.absoluteMinRms, f * this.o.floorMultiplier + this.o.floorMargin);
  }

  push(rms: number, tSec: number): void {
    if (!Number.isFinite(rms) || !Number.isFinite(tSec)) return;
    const loud = rms >= this.threshold();

    // Noise floor: fast down, slow up (much slower while we think it is speech).
    // Start low so the first words of an immediate speaker still count.
    if (this.floor === null) this.floor = Math.min(rms, this.o.absoluteMinRms);
    else if (rms < this.floor) this.floor = this.floor + (rms - this.floor) * 0.3;
    else this.floor = this.floor + (rms - this.floor) * (loud ? 0.01 : 0.05);

    if (loud) {
      if (this.openStart === null) this.openStart = tSec;
      this.lastLoud = tSec;
    } else if (this.openStart !== null && tSec - this.lastLoud > this.o.hangoverSeconds) {
      this.close();
    }
  }

  private close() {
    if (this.openStart === null) return;
    const end = this.lastLoud + SAMPLE_INTERVAL_MS / 1000;
    if (end - this.openStart >= this.o.minSpeechSeconds) this.intervals.push([this.openStart, end]);
    this.openStart = null;
  }

  // Closes any open interval and returns everything detected so far.
  finish(): SpeechInterval[] {
    this.close();
    return this.intervals.map(([s, e]) => [s, e] as SpeechInterval);
  }
}

export function rmsOfByteTimeDomain(data: ArrayLike<number>): number {
  if (data.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < data.length; i++) {
    const c = (data[i] - 128) / 128;
    sum += c * c;
  }
  return Math.sqrt(sum / data.length);
}

const round2 = (n: number) => Math.round(n * 100) / 100;

// Sorts, clamps at 0, merges intervals closer than mergeGapSeconds, and if
// there are still too many, merges across the smallest gaps until at most
// maxIntervals remain (coverage only grows, so nothing real is lost).
export function compactIntervals(
  intervals: SpeechInterval[],
  maxIntervals = MAX_INTERVALS,
  mergeGapSeconds = 0.3
): SpeechInterval[] {
  const sorted = intervals
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e >= 0 && e >= s)
    .map(([s, e]) => [Math.max(0, s), e] as SpeechInterval)
    .sort((a, b) => a[0] - b[0]);
  const merged: SpeechInterval[] = [];
  for (const iv of sorted) {
    const last = merged[merged.length - 1];
    if (last && iv[0] - last[1] <= mergeGapSeconds) last[1] = Math.max(last[1], iv[1]);
    else merged.push([iv[0], iv[1]]);
  }
  while (merged.length > Math.max(1, maxIntervals)) {
    let best = 1;
    for (let i = 2; i < merged.length; i++) {
      if (merged[i][0] - merged[i - 1][1] < merged[best][0] - merged[best - 1][1]) best = i;
    }
    merged[best - 1][1] = Math.max(merged[best - 1][1], merged[best][1]);
    merged.splice(best, 1);
  }
  return merged.map(([s, e]) => [round2(s), round2(e)] as SpeechInterval);
}

export function flattenIntervals(intervals: SpeechInterval[]): number[] {
  return intervals.flatMap(([s, e]) => [s, e]);
}

// Reads the flattened Firestore value back. Anything malformed means
// "unknown" (null), so the server simply skips the activity checks.
export function parseSpeechActivity(raw: unknown): SpeechInterval[] | null {
  if (!Array.isArray(raw) || raw.length % 2 !== 0 || raw.length > MAX_INTERVALS * 2) return null;
  if (!raw.every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)) return null;
  const out: SpeechInterval[] = [];
  for (let i = 0; i < raw.length; i += 2) {
    if (raw[i + 1] < raw[i]) return null;
    out.push([raw[i], raw[i + 1]]);
  }
  return out.sort((a, b) => a[0] - b[0]);
}

// Below this share of samples taken while the AudioContext was actually
// running, the timeline is not trusted (e.g. iOS kept the context suspended).
const MIN_RUNNING_SHARE = 0.8;

// Browser meter. Every failure path leaves it as a silent no-op whose
// result() is null.
export class SpeechActivityMeter {
  private ctx: AudioContext | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private detector = new SpeechActivityDetector();
  private originMs: number | null = null;
  private samples = 0;
  private runningSamples = 0;
  private failed = false;
  private finished: SpeechInterval[] | null = null;

  // originMs: performance.now() of the recording start; may be set later via
  // setOrigin() once MediaRecorder's onstart fires.
  start(stream: MediaStream, originMs?: number) {
    if (originMs !== undefined) this.originMs = originMs;
    try {
      const w = typeof window !== 'undefined' ? (window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }) : null;
      const Ctx = w?.AudioContext || w?.webkitAudioContext;
      if (!Ctx) {
        this.failed = true;
        return;
      }
      const ctx = new Ctx();
      this.ctx = ctx;
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      source.connect(analyser);
      const data = new Uint8Array(analyser.fftSize);
      this.timer = setInterval(() => {
        if (this.originMs === null) return;
        this.samples++;
        if (ctx.state !== 'running') return;
        this.runningSamples++;
        analyser.getByteTimeDomainData(data);
        this.detector.push(rmsOfByteTimeDomain(data), (performance.now() - this.originMs) / 1000);
      }, SAMPLE_INTERVAL_MS);
    } catch {
      this.failed = true;
      this.stopAudio();
    }
  }

  setOrigin(originMs: number) {
    this.originMs = originMs;
  }

  private stopAudio() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.ctx?.close().catch(() => {});
    this.ctx = null;
  }

  stop() {
    if (this.finished !== null) return;
    this.stopAudio();
    this.finished = compactIntervals(this.detector.finish());
  }

  // Flattened intervals for Firestore, or null when the meter could not run.
  result(): number[] | null {
    this.stop();
    if (this.failed || this.samples === 0) return null;
    if (this.runningSamples / this.samples < MIN_RUNNING_SHARE) return null;
    return flattenIntervals(this.finished ?? []);
  }
}
