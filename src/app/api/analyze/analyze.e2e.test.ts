// Full-handler e2e for the analysis pipeline, driven by a "recorded conversation"
// (synthetic bytes here), with OpenAI + firebase-admin mocked. Runs in CI via
// `npm test` — no emulators, no network, no API key. It exercises the REAL POST
// handler: resolveRecording -> loadChunked (getFiles + Buffer.concat) ->
// transcribe -> per-participant analysis -> report writes + status transitions.
//
// The real-audio + real-OpenAI counterpart lives in analyze.real.integration.test.ts.

import { describe, it, expect, beforeEach, vi } from 'vitest';

// Shared in-memory firebase + openai capture, built before the mock factories run.
const h = vi.hoisted(() => {
  const INC = '__inc';
  const data: Record<string, Record<string, any>> = {};
  const files: Record<string, Buffer> = {};
  const transcriptionBuffers: Buffer[] = [];
  const transcriptionParams: any[] = [];
  // Per-recording Whisper responses (keyed by the audio's hex), else a default.
  const whisperByAudio = new Map<string, any>();
  const chatPrompts: string[] = [];
  // Per-utterance path: decode() stands in for ffmpeg (default: not installed),
  // utterance() answers each gpt-4o-transcribe request.
  const utteranceCalls: any[] = [];
  const ctl: { decode: (buf: Buffer, ext: string) => Promise<Buffer>; utterance: (wav: Buffer, params: any) => any } = {
    decode: async () => { throw new Error('ffmpeg binary not found (mock)'); },
    utterance: () => ({ text: '' }),
  };
  let autoId = 0;

  const applyUpdate = (target: any, patch: any) => {
    for (const k of Object.keys(patch)) {
      const v = patch[k];
      if (v && typeof v === 'object' && INC in v) {
        target[k] = (typeof target[k] === 'number' ? target[k] : 0) + v[INC];
      } else {
        target[k] = v;
      }
    }
  };

  const docRef = (coll: string, id: string) => ({
    id,
    async get() {
      const obj = data[coll]?.[id];
      return { exists: obj !== undefined, data: () => (obj === undefined ? undefined : { ...obj }) };
    },
    async set(obj: any) {
      (data[coll] ??= {})[id] = { ...obj };
    },
    async update(patch: any) {
      const cur = (data[coll] ??= {})[id];
      if (cur === undefined) throw new Error(`No document to update: ${coll}/${id}`);
      applyUpdate(cur, patch);
    },
  });

  const db = {
    collection: (name: string) => ({
      doc: (id: string) => docRef(name, id),
      async add(obj: any) {
        const id = `auto_${autoId++}`;
        (data[name] ??= {})[id] = { ...obj };
        return { id };
      },
      where(field: string, _op: string, value: any) {
        return {
          async get() {
            const entries = Object.entries(data[name] ?? {}).filter(([, v]: any) => v[field] === value);
            return {
              docs: entries.map(([docId, v]: any) => ({
                id: docId,
                data: () => ({ ...v }),
                ref: { delete: async () => { delete data[name][docId]; } },
              })),
            };
          },
        };
      },
    }),
    async runTransaction(fn: (t: any) => Promise<any>) {
      const t = {
        get: (ref: any) => ref.get(),
        update: (ref: any, patch: any) => ref.update(patch),
      };
      return fn(t);
    },
    __seed(coll: string, id: string, obj: any) {
      (data[coll] ??= {})[id] = { ...obj };
    },
    __all(coll: string) {
      return Object.values(data[coll] ?? {});
    },
    __reset() {
      for (const k of Object.keys(data)) delete data[k];
      for (const k of Object.keys(files)) delete files[k];
      transcriptionBuffers.length = 0;
      transcriptionParams.length = 0;
      whisperByAudio.clear();
      chatPrompts.length = 0;
      utteranceCalls.length = 0;
      ctl.decode = async () => { throw new Error('ffmpeg binary not found (mock)'); };
      ctl.utterance = () => ({ text: '' });
    },
  };

  const bucket = {
    file(path: string) {
      return {
        name: path,
        async download() {
          const b = files[path];
          if (!b) throw new Error(`not found: ${path}`);
          return [b];
        },
        async save(buf: Buffer) {
          files[path] = buf;
        },
      };
    },
    async getFiles({ prefix }: { prefix: string }) {
      return [Object.keys(files).filter((p) => p.startsWith(prefix)).map((name) => ({ name }))];
    },
    __put(path: string, buf: Buffer) {
      files[path] = buf;
    },
  };

  return { db, bucket, transcriptionBuffers, transcriptionParams, whisperByAudio, chatPrompts, utteranceCalls, ctl };
});

const CANNED_REPORT = {
  // In the QA dialogue test below, line 3 is the callee's line and line 1 the
  // caller's; the server keeps a correction only on the report owner's line.
  corrections: [
    { line: 3, wrong: 'doing great', right: 'doing really well', explanation: 'more natural' },
    { line: 1, wrong: 'Hello', right: 'Hi', explanation: 'informal' },
  ],
  grammarMistakes: [{ original: 'I go yesterday', corrected: 'I went yesterday', explanation: 'past tense' }],
  hebrewWords: [{ hebrew: 'שלום', english: 'hello', context: 'greeting' }],
  fluencyScore: 6,
  summary: 'Good effort, keep practicing.',
  tips: ['Use past tense', 'Avoid Hebrew fillers', 'Practice prepositions'],
};

vi.mock('firebase-admin/app', () => ({
  initializeApp: vi.fn(),
  getApps: () => [{}], // non-empty so getAdminDb() skips initialization
  cert: vi.fn(),
}));

vi.mock('firebase-admin/firestore', () => ({
  getFirestore: () => h.db,
  FieldValue: { increment: (n: number) => ({ __inc: n }) },
}));

vi.mock('firebase-admin/auth', () => ({
  getAuth: () => ({
    verifyIdToken: async (token: string) => {
      if (token === 'bad') throw new Error('invalid token');
      return { uid: token };
    },
  }),
}));

vi.mock('firebase-admin/storage', () => ({
  getStorage: () => ({ bucket: () => h.bucket }),
}));

vi.mock('@/lib/server/audioCut', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/server/audioCut')>();
  return { ...actual, decodeToPcm16k: (buf: Buffer, ext: string) => h.ctl.decode(buf, ext) };
});

vi.mock('openai', () => {
  const transcriptions = {
    create: async (params: any) => {
      const { file } = params;
      if (params.model === 'gpt-4o-transcribe') {
        h.utteranceCalls.push({ ...params, file: undefined });
        return h.ctl.utterance(file.__buf, params);
      }
      h.transcriptionBuffers.push(file?.__buf);
      h.transcriptionParams.push({ ...params, file: undefined });
      const scripted = file?.__buf && h.whisperByAudio.get(file.__buf.toString('hex'));
      if (scripted) return scripted;
      // Distinct text per track, otherwise the echo filter (rightly) treats
      // two identical simultaneous sentences as one.
      const text = h.transcriptionBuffers.length % 2 === 1 ? 'Hello my friend' : 'Nice to meet you';
      return { segments: [{ start: 0, end: 2, text }], text };
    },
  };
  const chat = {
    completions: {
      create: async ({ messages }: any) => {
        h.chatPrompts.push(messages.map((m: any) => m.content).join('\n---\n'));
        return { choices: [{ message: { content: JSON.stringify(CANNED_REPORT) } }] };
      },
    },
  };
  class OpenAIMock {
    audio = { transcriptions };
    chat = chat;
  }
  return { default: OpenAIMock, toFile: async (buf: Buffer, name: string) => ({ __buf: buf, name }) };
});

// Imported AFTER the mocks are declared.
import { POST } from './route';
import { chunkObjectPath, chunkPrefix } from '@/lib/recording';
import { sliceBuffer, makeFakeAudio } from './__fixtures__/audioFixtures';

process.env.INTERNAL_API_SECRET = 'internal-secret';

// Regular requests authenticate as the caller 'userA' (token == uid in the mock).
// force/reprocess are internal-only, so those use the internal secret.
function makeReq(callId: string, force = false, reprocess = false, token?: string | null) {
  const bearer = token === undefined ? (force || reprocess ? 'internal-secret' : 'userA') : token;
  return {
    json: async () => ({ callId, force, reprocess }),
    nextUrl: { searchParams: { get: () => null } },
    headers: { get: (n: string) => (n.toLowerCase() === 'authorization' && bearer ? `Bearer ${bearer}` : null) },
  } as any;
}

beforeEach(() => {
  h.db.__reset();
});

describe('analyze pipeline e2e (recorded conversation, mocked OpenAI)', () => {
  it('transcribes two chunked speakers and writes a report each', async () => {
    const callId = 'call-chunked';
    const callerId = 'userA';
    const calleeId = 'userB';
    const callerAudio = makeFakeAudio('caller');
    const calleeAudio = makeFakeAudio('callee');

    // Slice each "recording" into chunks and upload, out of order to be realistic.
    sliceBuffer(callerAudio, 3).forEach((b, i) =>
      h.bucket.__put(chunkObjectPath(callId, callerId, i, 'webm'), b)
    );
    sliceBuffer(calleeAudio, 4).forEach((b, i) =>
      h.bucket.__put(chunkObjectPath(callId, calleeId, i, 'webm'), b)
    );

    h.db.__seed('calls', callId, {
      callerId,
      calleeId,
      durationSeconds: 120,
      analysisStatus: 'pending',
      [`recordingChunkPrefix_${callerId}`]: chunkPrefix(callId, callerId),
      [`recordingChunkCount_${callerId}`]: 3,
      [`recordingMime_${callerId}`]: 'audio/webm',
      [`recordingChunkPrefix_${calleeId}`]: chunkPrefix(callId, calleeId),
      [`recordingChunkCount_${calleeId}`]: 4,
      [`recordingMime_${calleeId}`]: 'audio/webm',
    });
    h.db.__seed('users', callerId, { displayName: 'Alice' });
    h.db.__seed('users', calleeId, { displayName: 'Bob' });

    const res = await POST(makeReq(callId));
    expect(res.status).toBe(200);

    const call = (await h.db.collection('calls').doc(callId).get()).data();
    expect(call.analysisStatus).toBe('complete');
    expect(call.transcription).toContain('[Alice]:');
    expect(call.transcription).toContain('[Bob]:');

    const reports = h.db.__all('reports');
    expect(reports.length).toBe(2);
    expect(reports.map((r: any) => r.userId).sort()).toEqual([callerId, calleeId]);
    expect(reports[0].fluencyScore).toBe(6);
    expect(reports[0].callDuration).toBe(120);

    // Concatenation correctness: Whisper received exactly the reassembled originals.
    const captured = h.transcriptionBuffers.map((b) => b.toString('hex'));
    expect(captured).toContain(callerAudio.toString('hex'));
    expect(captured).toContain(calleeAudio.toString('hex'));

    // Stats incremented on both users.
    const alice = (await h.db.collection('users').doc(callerId).get()).data();
    expect(alice.callCount).toBe(1);
    expect(alice.totalCallMinutes).toBe(2);
  });

  it('QA dialogue (full-track path, ffmpeg unavailable): word timestamps fix order, uid fixes You/Buddy, silence dropped', async () => {
    const callId = 'call-dialogue';
    const a = 'uidA';
    const b = 'uidB';
    const audioA = makeFakeAudio('dialogue-a');
    const audioB = makeFakeAudio('dialogue-b');
    h.bucket.__put(chunkObjectPath(callId, a, 0, 'webm'), audioA);
    h.bucket.__put(chunkObjectPath(callId, b, 0, 'webm'), audioB);

    const w = (start: number, text: string) =>
      text.split(' ').map((word, i) => ({ word, start: start + i * 0.3, end: start + i * 0.3 + 0.25 }));
    const meta = { avg_logprob: -0.2, no_speech_prob: 0.02, compression_ratio: 1.1 };
    // Whisper's real quirk: the first segment after silence starts at 0.0.
    h.whisperByAudio.set(audioA.toString('hex'), {
      text: '...',
      segments: [
        { start: 0, end: 4.9, text: ' Hello. How are you doing today?', ...meta },
        { start: 15.6, end: 19.4, text: ' I am good too.', ...meta },
        // Invented on the silent tail (no speech activity there).
        { start: 20, end: 21, text: ' Come campus to see us', ...meta },
        { start: 21, end: 22, text: ' Ok', ...meta },
        { start: 22, end: 23, text: ' See you there', ...meta },
      ],
      words: [...w(2.0, 'Hello How are you doing today'), ...w(15.6, 'I am good too'), ...w(20, 'Come campus to see us'), ...w(21, 'Ok'), ...w(22, 'See you there')],
    });
    h.whisperByAudio.set(audioB.toString('hex'), {
      text: '...',
      segments: [{ start: 0, end: 12.1, text: ' I am doing great, thank you.', ...meta }],
      words: w(8.4, 'I am doing great thank you'),
    });

    h.db.__seed('calls', callId, {
      callerId: a,
      calleeId: b,
      durationSeconds: 30,
      analysisStatus: 'pending',
      [`recordingChunkPrefix_${a}`]: chunkPrefix(callId, a),
      [`recordingChunkPrefix_${b}`]: chunkPrefix(callId, b),
      // A started recording 0.219s after B.
      [`recordingStartedAt_${a}`]: 1797108796406,
      [`recordingStartedAt_${b}`]: 1797108796187,
      [`speechActivity_${a}`]: [2.0, 4.9, 15.6, 19.4],
      [`speechActivity_${b}`]: [8.4, 12.1],
    });
    // Identical display names must not matter.
    h.db.__seed('users', a, { displayName: 'Maor' });
    h.db.__seed('users', b, { displayName: 'Maor' });

    const res = await POST(makeReq(callId, false, false, a));
    expect(res.status).toBe(200);

    // Whisper was asked for word + segment timestamps.
    expect(h.utteranceCalls).toHaveLength(0); // ffmpeg missing -> graceful fallback
    expect(h.transcriptionParams[0].model).toBe('whisper-1');
    expect(h.transcriptionParams[0].timestamp_granularities).toEqual(['word', 'segment']);
    expect(h.transcriptionParams[0].response_format).toBe('verbose_json');

    const call = (await h.db.collection('calls').doc(callId).get()).data();
    expect(call.transcription.split('\n')).toEqual([
      '[Maor]: Hello.',
      '[Maor]: How are you doing today?',
      '[Maor]: I am doing great, thank you.',
      '[Maor]: I am good too.',
    ]);

    const reports = h.db.__all('reports') as any[];
    const repA = reports.find((r) => r.userId === a);
    const repB = reports.find((r) => r.userId === b);
    const expectedTexts = ['Hello.', 'How are you doing today?', 'I am doing great, thank you.', 'I am good too.'];
    expect(repA.transcript.map((l: any) => l.text)).toEqual(expectedTexts);
    expect(repA.transcript.map((l: any) => l.speaker)).toEqual(['user', 'user', 'partner', 'user']);
    expect(repB.transcript.map((l: any) => l.speaker)).toEqual(['partner', 'partner', 'user', 'partner']);

    // Indexed corrections: line 1 (A's) is kept only in A's report, line 3
    // (B's) only in B's report; partner-line corrections are dropped.
    expect(repA.transcript.map((l: any) => l.corrections)).toEqual([
      [{ wrong: 'Hello', right: 'Hi', explanation: 'informal' }], null, null, null,
    ]);
    expect(repB.transcript.map((l: any) => l.corrections)).toEqual([
      null, null, [{ wrong: 'doing great', right: 'doing really well', explanation: 'more natural' }], null,
    ]);

    // The prompt uses fixed roles, not names, and no learner guessing.
    const promptB = h.chatPrompts.find((p) => p.includes('L3 [LEARNER]: I am doing great'));
    expect(promptB).toBeDefined();
    expect(promptB).toContain('L1 [PARTNER]: Hello.');
    expect(h.chatPrompts[0]).not.toMatch(/Identify which speaker is the LEARNER/);
    expect(h.chatPrompts[0]).not.toContain('Maor');
  });

  it('per-utterance path: no forced language, Hebrew preserved, ordered, uid attribution, Hebrew in Words to Learn', async () => {
    const callId = 'call-utterance';
    const a = 'uidA';
    const b = 'uidB';
    const audioA = makeFakeAudio('utt-a');
    const audioB = makeFakeAudio('utt-b');
    h.bucket.__put(chunkObjectPath(callId, a, 0, 'webm'), audioA);
    h.bucket.__put(chunkObjectPath(callId, b, 0, 'webm'), audioB);

    // "ffmpeg": 40s of PCM whose samples encode track (1000/2000) + second.
    h.ctl.decode = async (buf: Buffer) => {
      const base = buf.equals(audioA) ? 1000 : 2000;
      const pcm = Buffer.alloc(40 * 16000 * 2);
      for (let i = 0; i < 40 * 16000; i++) pcm.writeInt16LE(base + Math.floor(i / 16000), i * 2);
      return pcm;
    };
    const said: Record<string, string> = {
      '1000:1': 'Hello. How are you doing today?',
      '2000:8': 'I am doing great, thank you.',
      '1000:15': 'I went to the מכולת to buy חלב.',
      '2000:22': 'I plan to read a book.',
    };
    h.ctl.utterance = (wav: Buffer) => {
      const v = wav.readInt16LE(44);
      return { text: said[(v >= 2000 ? 2000 : 1000) + ':' + (v % 1000)] ?? '' };
    };

    h.db.__seed('calls', callId, {
      callerId: a,
      calleeId: b,
      durationSeconds: 30,
      analysisStatus: 'pending',
      [`recordingChunkPrefix_${a}`]: chunkPrefix(callId, a),
      [`recordingChunkPrefix_${b}`]: chunkPrefix(callId, b),
      [`recordingStartedAt_${a}`]: 1797108796406,
      [`recordingStartedAt_${b}`]: 1797108796187,
      [`speechActivity_${a}`]: [2.0, 4.9, 15.6, 19.4],
      [`speechActivity_${b}`]: [8.4, 12.1, 22.9, 26.6],
    });
    h.db.__seed('users', a, { displayName: 'Maor' });
    h.db.__seed('users', b, { displayName: 'Maor' });

    const res = await POST(makeReq(callId, false, false, a));
    expect(res.status).toBe(200);

    // Four utterances, each its own request, none forcing a language, and the
    // full-track Whisper path never ran.
    expect(h.utteranceCalls).toHaveLength(4);
    expect(h.utteranceCalls.every((c) => c.language === undefined)).toBe(true);
    expect(h.utteranceCalls.every((c) => /Hebrew letters/.test(c.prompt))).toBe(true);
    expect(h.transcriptionParams).toHaveLength(0);

    const call = (await h.db.collection('calls').doc(callId).get()).data();
    expect(call.analysisStatus).toBe('complete');
    expect(call.transcription).toContain('מכולת');
    expect(call.transcription.split('\n').map((l: string) => l.replace('[Maor]: ', ''))).toEqual([
      'Hello.',
      'How are you doing today?',
      'I am doing great, thank you.',
      'I went to the מכולת to buy חלב.',
      'I plan to read a book.',
    ]);

    const reports = h.db.__all('reports') as any[];
    const repA = reports.find((r) => r.userId === a);
    const repB = reports.find((r) => r.userId === b);
    expect(repA.transcript.map((l: any) => l.speaker)).toEqual(['user', 'user', 'partner', 'user', 'partner']);
    expect(repB.transcript.map((l: any) => l.speaker)).toEqual(['partner', 'partner', 'user', 'partner', 'user']);

    // Hebrew the learner said is in Hebrew letters in the report and in the
    // Words to Learn list, even though the model's own list only had שלום.
    expect(repA.transcript[3].text).toContain('מכולת');
    const hebrew = repA.hebrewWords.map((w: any) => w.hebrew);
    expect(hebrew).toEqual(expect.arrayContaining(['שלום', 'מכולת', 'חלב']));
    expect(repB.hebrewWords.map((w: any) => w.hebrew)).not.toContain('מכולת'); // B did not say it
    const promptA = h.chatPrompts.find((p) => p.includes('[LEARNER]: I went to the'));
    expect(promptA).toContain('every one MUST get an entry in hebrewWords');
    expect(promptA).toContain('מכולת, חלב');
  });

  it('per-utterance path falls back to whisper-1 (no forced language) when gpt-4o-transcribe fails', async () => {
    const callId = 'call-utt-fallback';
    const a = 'uidA';
    const b = 'uidB';
    const audioA = makeFakeAudio('uf-a');
    const audioB = makeFakeAudio('uf-b');
    h.bucket.__put(chunkObjectPath(callId, a, 0, 'webm'), audioA);
    h.bucket.__put(chunkObjectPath(callId, b, 0, 'webm'), audioB);
    h.ctl.decode = async () => Buffer.alloc(20 * 16000 * 2);
    h.ctl.utterance = () => { throw new Error('gpt-4o-transcribe unavailable'); };
    h.whisperByAudio.clear();
    h.db.__seed('calls', callId, {
      callerId: a, calleeId: b, durationSeconds: 20, analysisStatus: 'pending',
      [`recordingChunkPrefix_${a}`]: chunkPrefix(callId, a),
      [`recordingChunkPrefix_${b}`]: chunkPrefix(callId, b),
      [`speechActivity_${a}`]: [2.0, 4.0],
      [`speechActivity_${b}`]: [8.0, 10.0],
    });
    h.db.__seed('users', a, { displayName: 'Alice' });
    h.db.__seed('users', b, { displayName: 'Bob' });
    const res = await POST(makeReq(callId, false, false, a));
    expect(res.status).toBe(200);
    expect(h.utteranceCalls).toHaveLength(2);
    // whisper-1 per utterance: verbose_json, segment timestamps, language not forced
    expect(h.transcriptionParams).toHaveLength(2);
    expect(h.transcriptionParams.every((p) => p.model === 'whisper-1' && p.language === undefined)).toBe(true);
    const call = (await h.db.collection('calls').doc(callId).get()).data();
    expect(call.transcription).toContain('[Alice]:');
    expect(call.transcription).toContain('[Bob]:');
  });

  it('still analyzes a legacy single-file recording (backward compatible)', async () => {
    const callId = 'call-single';
    const uid = 'userC';
    const partnerId = 'userD';
    const path = `recordings/${callId}/${uid}.webm`;
    const audio = makeFakeAudio('single');
    h.bucket.__put(path, audio);

    h.db.__seed('calls', callId, {
      callerId: uid,
      calleeId: partnerId,
      durationSeconds: 60,
      analysisStatus: 'pending',
      [`recording_${uid}`]: path,
    });
    h.db.__seed('users', uid, { displayName: 'Carol' });
    h.db.__seed('users', partnerId, { displayName: 'Dave' });

    // Only one speaker present -> needs force to skip the "waiting for partner" gate.
    const res = await POST(makeReq(callId, true));
    expect(res.status).toBe(200);

    const call = (await h.db.collection('calls').doc(callId).get()).data();
    expect(call.analysisStatus).toBe('complete');
    expect(h.db.__all('reports').length).toBe(2);

    const captured = h.transcriptionBuffers.map((b) => b.toString('hex'));
    expect(captured).toContain(audio.toString('hex'));
  });

  it('returns 400 when no recording exists', async () => {
    const callId = 'call-empty';
    h.db.__seed('calls', callId, { callerId: 'x', calleeId: 'y', analysisStatus: 'pending' });
    const res = await POST(makeReq(callId, true));
    expect(res.status).toBe(400);
  });

  it('skips a completed call but reprocesses it on demand (replacing reports)', async () => {
    const callId = 'call-done';
    const callerId = 'userE';
    const calleeId = 'userF';
    sliceBuffer(makeFakeAudio('e'), 2).forEach((b, i) =>
      h.bucket.__put(chunkObjectPath(callId, callerId, i, 'webm'), b)
    );
    sliceBuffer(makeFakeAudio('f'), 2).forEach((b, i) =>
      h.bucket.__put(chunkObjectPath(callId, calleeId, i, 'webm'), b)
    );
    h.db.__seed('calls', callId, {
      callerId,
      calleeId,
      durationSeconds: 100,
      analysisStatus: 'complete', // already done
      [`recordingChunkPrefix_${callerId}`]: chunkPrefix(callId, callerId),
      [`recordingChunkPrefix_${calleeId}`]: chunkPrefix(callId, calleeId),
    });
    h.db.__seed('users', callerId, { displayName: 'Eve', callCount: 1, totalCallMinutes: 5 });
    h.db.__seed('users', calleeId, { displayName: 'Frank', callCount: 1, totalCallMinutes: 5 });
    // A stale report already exists from the first run.
    h.db.__seed('reports', 'stale1', { callId, userId: callerId, fluencyScore: 2, summary: 'stale' });

    // Without reprocess: no-op (already complete).
    const skipped = await POST(makeReq(callId, false, false, callerId));
    expect(skipped.status).toBe(200);
    expect(h.db.__all('reports').length).toBe(1); // unchanged

    // With reprocess: stale report removed, two fresh reports written.
    const res = await POST(makeReq(callId, false, true));
    expect(res.status).toBe(200);
    const reports = h.db.__all('reports') as any[];
    expect(reports.length).toBe(2);
    expect(reports.find((r) => r.summary === 'stale')).toBeUndefined();
    expect(reports.every((r) => r.fluencyScore === 6)).toBe(true);

    // Stats must NOT double-count on reprocess.
    const eve = (await h.db.collection('users').doc(callerId).get()).data();
    expect(eve.callCount).toBe(1);
    expect(eve.totalCallMinutes).toBe(5);
  });

  describe('authorization', () => {
    const seed = () => {
      h.db.__seed('calls', 'c-auth', {
        callerId: 'userA',
        calleeId: 'userB',
        analysisStatus: 'pending',
        recording_userA: 'recordings/c-auth/userA.webm',
        recording_userB: 'recordings/c-auth/userB.webm',
      });
    };

    it('rejects requests without a token', async () => {
      seed();
      expect((await POST(makeReq('c-auth', false, false, null))).status).toBe(401);
    });

    it('rejects an invalid token', async () => {
      seed();
      expect((await POST(makeReq('c-auth', false, false, 'bad'))).status).toBe(401);
    });

    it('rejects a signed-in user who is not in the call', async () => {
      seed();
      expect((await POST(makeReq('c-auth', false, false, 'stranger'))).status).toBe(403);
    });

    it('does not let a participant force or reprocess', async () => {
      seed();
      expect((await POST(makeReq('c-auth', true, false, 'userA'))).status).toBe(403);
      expect((await POST(makeReq('c-auth', false, true, 'userA'))).status).toBe(403);
    });

    it('rejects a malformed callId', async () => {
      expect((await POST(makeReq('../users/x'))).status).toBe(400);
    });
  });
});
