import { NextRequest, NextResponse } from 'next/server';
import OpenAI, { toFile } from 'openai';
import { FieldValue } from 'firebase-admin/firestore';
import { getAdminDb, getAdminBucket } from '@/lib/server/admin';
import { authenticate, isParticipant } from '@/lib/server/auth';
import { rateLimit } from '@/lib/server/rateLimit';
import { mergeHebrewWords, ensureHebrewWords, collectLearnerHebrew } from '@/lib/vocabulary';
import {
  mergeSegments,
  computeOffsets,
  parseWhisperVerbose,
  prepareTrack,
  type Segment,
  type WhisperWord,
} from '@/lib/transcript';
import { parseSpeechActivity, type SpeechInterval } from '@/lib/speechActivity';
import { transcribeByUtterance, UTTERANCE_PROMPT, type UtteranceResult } from '@/lib/utteranceTranscribe';
import { decodeToPcm16k, sliceToWav, pcmDurationSec, FfmpegUnavailableError } from '@/lib/server/audioCut';
import { buildReportLines, formatLinesForPrompt, attachCorrections } from '@/lib/reportLines';
import {
  resolveRecording,
  sortChunkFilesByIndex,
  WHISPER_MAX_BYTES,
  type ResolvedRecording,
} from '@/lib/recording';

export const maxDuration = 300; // Allow up to 5 minutes on Vercel

function getOpenAI() {
  return new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
}

async function transcribeBuffer(buffer: Buffer, ext: string): Promise<{ segments: Segment[]; words: WhisperWord[] }> {
  if (buffer.length > WHISPER_MAX_BYTES) {
    throw new Error(`Recording exceeds Whisper ${WHISPER_MAX_BYTES} byte limit (${buffer.length})`);
  }

  const audioFile = await toFile(buffer, `audio.${ext}`);

  const openai = getOpenAI();
  const response = await openai.audio.transcriptions.create({
    file: audioFile,
    model: 'whisper-1',
    response_format: 'verbose_json',
    // Word timestamps: Whisper stretches the first segment after silence back
    // to ~0.0, so turn order is taken from each sentence's first word instead.
    timestamp_granularities: ['word', 'segment'],
    // Legacy full-track path (calls without a speech-activity timeline, or when
    // the per-utterance path is unavailable). Forcing English avoids Whisper
    // locking onto Hebrew for a whole track, but it translates the Hebrew words
    // a learner mixes in, which is why new calls use per-utterance transcription
    // with no forced language instead.
    language: 'en',
    prompt: 'This is an English conversation that might contain mixed Hebrew words like shalom, beseder, sababa, etc.',
  }) as any;

  return parseWhisperVerbose(response);
}

// One short utterance, no forced language: mixed English + Hebrew stays as
// spoken and Hebrew comes back in Hebrew letters (forcing language:'en' made
// Whisper translate or transliterate every Hebrew word).
async function transcribeUtterancePrimary(wav: Buffer): Promise<UtteranceResult> {
  const file = await toFile(wav, 'utterance.wav', { type: 'audio/wav' });
  const res = await getOpenAI().audio.transcriptions.create({
    file,
    model: 'gpt-4o-transcribe',
    response_format: 'json',
    prompt: UTTERANCE_PROMPT,
  }) as any;
  const text = typeof res?.text === 'string' ? res.text.trim() : '';
  return { segments: text ? [{ start: 0, end: 0, text }] : [] };
}

async function transcribeUtteranceFallback(wav: Buffer): Promise<UtteranceResult> {
  const file = await toFile(wav, 'utterance.wav', { type: 'audio/wav' });
  const res = await getOpenAI().audio.transcriptions.create({
    file,
    model: 'whisper-1',
    response_format: 'verbose_json',
    timestamp_granularities: ['segment'],
    prompt: UTTERANCE_PROMPT,
  }) as any;
  return { segments: parseWhisperVerbose(res).segments };
}

// Diagnostics without conversation text: timings and Whisper confidence only.
function logTrackDiagnostics(
  callId: string,
  role: string,
  raw: { segments: Segment[]; words: WhisperWord[] },
  activity: SpeechInterval[] | null,
  prepared: ReturnType<typeof prepareTrack>
) {
  const r2 = (n: number | undefined) => (typeof n === 'number' ? Math.round(n * 100) / 100 : null);
  const dropReasons: Record<string, number> = {};
  for (const d of prepared.dropped) dropReasons[d.reason] = (dropReasons[d.reason] ?? 0) + 1;
  console.log('[analyze] whisper track', JSON.stringify({
    callId,
    role,
    segments: raw.segments.length,
    words: raw.words.length,
    alignedSegments: prepared.aligned,
    speechActivity: activity ? { intervals: activity.length, firstOnset: r2(activity[0]?.[0]) } : null,
    kept: prepared.kept.length,
    dropped: dropReasons,
    seg: raw.segments.slice(0, 50).map((s) => ({
      start: r2(s.start),
      end: r2(s.end),
      nsp: r2(s.noSpeechProb),
      lp: r2(s.avgLogprob),
      cr: r2(s.compressionRatio),
      nWords: s.text.split(/\s+/).filter(Boolean).length,
    })),
  }));
}

// Download a single recording file.
async function loadSingle(bucket: any, path: string): Promise<{ buffer: Buffer; ext: string }> {
  const [buffer] = await bucket.file(path).download();
  return { buffer, ext: path.split('.').pop() || 'webm' };
}

// Download all chunk slices for one speaker and concatenate them in order.
// Listing (not the stored count) is authoritative, so a lost final slice on a
// tab-close is tolerated. Concatenating ordered same-session slices is
// byte-identical to the client's new Blob(localChunks).
export async function loadChunked(bucket: any, prefix: string): Promise<{ buffer: Buffer; ext: string }> {
  const [files] = await bucket.getFiles({ prefix: `${prefix}/` });
  const ordered = sortChunkFilesByIndex(files.map((f: any) => f.name));
  if (ordered.length === 0) {
    throw new Error(`No chunk files found for ${prefix}`);
  }
  const buffers: Buffer[] = await Promise.all(
    ordered.map((name) => bucket.file(name).download().then(([b]: [Buffer]) => b))
  );
  const ext = ordered[0].split('.').pop() || 'webm';
  return { buffer: Buffer.concat(buffers), ext };
}

// Load a speaker's audio buffer regardless of storage layout (chunked or single).
async function loadRecording(bucket: any, res: ResolvedRecording): Promise<{ buffer: Buffer; ext: string }> {
  if (res.kind === 'chunked') return loadChunked(bucket, res.prefix);
  if (res.kind === 'single') return loadSingle(bucket, res.path);
  throw new Error('No recording to load');
}

const SYSTEM_PROMPT = `You are an English language tutor for Hebrew speakers. You will receive a numbered transcript of a conversation between two people.
Every line looks like "L<number> [LEARNER]: <text>" or "L<number> [PARTNER]: <text>".

FIXED ROLES (do not guess, do not swap):
- [LEARNER] lines were said by the person this report is for. [PARTNER] lines were said by the other person.
- The roles come from separate microphone recordings and are always correct, even if the PARTNER makes more mistakes or the LEARNER sounds fluent.
- Give feedback ONLY on [LEARNER] lines. Never correct, score, or collect words from [PARTNER] lines.

Hebrew spoken by anyone is written in Hebrew letters in the transcript (for example "I have קקי"). Keep it exactly as written.
Note: The transcription might be slightly inaccurate or phonetic if the speakers mixed Hebrew and English, because the STT model might try to transcribe Hebrew words with English letters. If you see gibberish English that sounds like Hebrew (e.g., "ma kore", "beseder", "toda"), interpret it as Hebrew.
CRITICAL: Do NOT just translate Hebrew words. You MUST actively identify and correct poor English grammar, wrong syntax, incorrect verb tenses, awkward phrasing, and missing prepositions (e.g., "I am going to home" -> "I am going home", "I didn't went" -> "I didn't go").

Produce a JSON object with:

1. corrections: array of {line: number, wrong: string, right: string, explanation: string, hebrew?: string}
   - "line" is the L-number of a [LEARNER] line.
   - "wrong" MUST be copied EXACTLY from that line's text: ONLY the specific wrong word/phrase.
   - For a Hebrew word or phrase the LEARNER said in Hebrew letters (e.g. "I have קקי"): wrong = the Hebrew text exactly as it appears in the line, right = the English word or phrase the learner should have said, explanation = "Hebrew word".
   - For a Hebrew word written in English letters (e.g. "beseder"): wrong = the text exactly as it appears in the line, hebrew = the word in Hebrew letters (בסדר), right = the English word the learner should have said, explanation = "Hebrew word".
   - For grammar and syntax errors: {line, wrong: "more better", right: "better", explanation: "grammar/syntax correction"}
   - Do not include corrections for [PARTNER] lines or for correct lines.

2. grammarMistakes: array of {original, corrected, explanation}
   - Must comprehensively capture all ENGLISH grammar mistakes, syntax errors, and awkward phrasings from the [LEARNER] lines. DO NOT limit this to just translated Hebrew words.

3. hebrewWords: array of {hebrew, english, context}
   - List EVERY Hebrew word or phrase the LEARNER said, once each. This becomes the learner's study table, so do not skip any.
   - "hebrew" MUST be in Hebrew letters (תודה not "toda"). Convert transliterated Hebrew to Hebrew script.
   - "english" is the natural English translation the learner should have said
   - "context" is the learner's full sentence where the word was used

4. fluencyScore: number 1-10 for the LEARNER
   - CRITICAL: If the learner speaks ONLY or predominantly Hebrew, the fluency score MUST be very low (1, 2, or 3 max) regardless of how fluent their Hebrew is.
   - Do NOT give a score higher than 3 if they don't speak English.
   - Reserve 8-10 ONLY for highly fluent English speakers.

5. summary: 2-3 sentences encouraging feedback for the LEARNER

6. tips: array of 3 actionable suggestions for the LEARNER

Do NOT return the transcript itself. Output valid JSON only.`;

export async function POST(req: NextRequest) {
  try {
    const caller = await authenticate(req);
    if (!caller) {
      return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
    }
    if (!caller.internal && !rateLimit(`analyze:${caller.uid}`, 10, 60_000)) {
      return NextResponse.json({ error: 'too many requests' }, { status: 429 });
    }

    const body = await req.json().catch(() => ({}));
    const { callId } = body;
    if (typeof callId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(callId)) {
      return NextResponse.json({ error: 'callId required' }, { status: 400 });
    }

    const db = getAdminDb();
    const callRef = db.collection('calls').doc(callId);
    const callDoc = await callRef.get();

    if (!callDoc.exists) {
      return NextResponse.json({ error: 'call not found' }, { status: 404 });
    }

    const callData = callDoc.data()!;

    if (!isParticipant(caller, callData)) {
      return NextResponse.json({ error: 'forbidden' }, { status: 403 });
    }

    // force/reprocess re-run paid analysis, so only internal callers may use them.
    const wantsForce = req.nextUrl?.searchParams?.get('force') === 'true' || body.force === true;
    const wantsReprocess = req.nextUrl?.searchParams?.get('reprocess') === 'true' || body.reprocess === true;
    if ((wantsForce || wantsReprocess) && !caller.internal) {
      return NextResponse.json({ error: 'forbidden' }, { status: 403 });
    }

    const force = wantsForce;
    // Re-run analysis for an already-completed call and replace its reports
    // (e.g. after a transcription fix). Implies force.
    const reprocess = wantsReprocess;

    // Prevent double execution. A reprocess is allowed to re-run a 'complete'
    // (or 'failed') call, but never one that is genuinely in flight.
    const inFlight = callData.analysisStatus === 'transcribing' || callData.analysisStatus === 'analyzing';
    if (inFlight || (callData.analysisStatus === 'complete' && !reprocess)) {
      return NextResponse.json({ success: true, message: 'Already processing' }, { status: 200 });
    }

    const callerId = callData.callerId;
    const calleeId = callData.calleeId;

    // Resolve recordings (chunked -> per-speaker single -> legacy fallback).
    const callerRes = resolveRecording(callData, callerId, callData.recordingPath);
    const calleeRes = resolveRecording(callData, calleeId, callData.partnerRecordingPath);
    const callerPresent = callerRes.kind !== 'none';
    const calleePresent = calleeRes.kind !== 'none';

    if (!callerPresent && !calleePresent) {
      return NextResponse.json({ error: 'No recording found yet' }, { status: 400 });
    }

    if ((!callerPresent || !calleePresent) && !force && !reprocess) {
      // One is missing, wait for the other to upload before starting analysis
      return NextResponse.json({ success: true, message: 'Waiting for partner recording' }, { status: 200 });
    }

    // Try an atomic update to lock the analysis process
    try {
      await db.runTransaction(async (t) => {
        const doc = await t.get(callRef);
        const data = doc.data()!;
        const dInFlight = data.analysisStatus === 'transcribing' || data.analysisStatus === 'analyzing';
        if (dInFlight || (data.analysisStatus === 'complete' && !reprocess)) {
          throw new Error('ALREADY_PROCESSING');
        }
        t.update(callRef, { analysisStatus: 'transcribing' });
      });
    } catch (e: any) {
      if (e.message === 'ALREADY_PROCESSING') {
        return NextResponse.json({ success: true, message: 'Already processing' }, { status: 200 });
      }
      throw e;
    }

    const bucket = getAdminBucket();

    // Get user names for labeling
    const [callerUserDoc, calleeUserDoc] = await Promise.all([
      db.collection('users').doc(callerId).get(),
      db.collection('users').doc(calleeId).get(),
    ]);
    const callerName = callerUserDoc.data()?.displayName || 'Caller';
    const calleeName = calleeUserDoc.data()?.displayName || 'Callee';

    const nameOf: Record<string, string> = { [callerId]: callerName, [calleeId]: calleeName };
    // Merged conversation; `speaker` is the uid of whoever said the line.
    let merged: Array<{ speaker: string; text: string }>;
    let transcription: string;

    // Transcribe one speaker, then time each sentence by its first word,
    // anchor it on the client's speech-activity timeline (when recorded) and
    // drop text Whisper invented on silence.
    const transcribeSpeaker = async (res: ResolvedRecording, uid: string, role: string): Promise<Segment[]> => {
      const { buffer, ext } = await loadRecording(bucket, res);
      const parsed = parseSpeechActivity(callData[`speechActivity_${uid}`]);
      // An empty timeline is treated as "unknown": silence is never trusted
      // over losing part of the conversation.
      const activity = parsed && parsed.length > 0 ? parsed : null;

      // Preferred: cut the track by the client's speech activity and transcribe
      // each utterance separately (see lib/utteranceTranscribe.ts).
      if (activity) {
        try {
          const { segments, stats } = await transcribeByUtterance(
            { buffer, ext, activity },
            {
              decode: decodeToPcm16k,
              cut: sliceToWav,
              pcmDurationSec,
              primary: transcribeUtterancePrimary,
              fallback: transcribeUtteranceFallback,
            }
          );
          console.log('[analyze] utterance track', JSON.stringify({ callId, role, intervals: activity.length, ...stats }));
          return segments;
        } catch (e: any) {
          const why = e instanceof FfmpegUnavailableError ? 'ffmpeg unavailable' : 'utterance path failed';
          console.error('[analyze] ' + why + ', falling back to full-track transcription:', e?.message);
        }
      }

      const raw = await transcribeBuffer(buffer, ext);
      const prepared = prepareTrack(raw.segments, raw.words, activity);
      logTrackDiagnostics(callId, role, raw, activity, prepared);
      return prepared.kept;
    };

    try {
      const tracks = await Promise.all(
        [
          { uid: callerId, res: callerRes, present: callerPresent, role: 'caller' },
          { uid: calleeId, res: calleeRes, present: calleePresent, role: 'callee' },
        ]
          .filter((t) => t.present)
          .map(async (t) => ({ uid: t.uid, segments: await transcribeSpeaker(t.res, t.uid, t.role) }))
      );

      // Put both tracks on one clock (each phone starts recording at a
      // slightly different moment), sort, and drop echoed duplicates. Tracks
      // are keyed by uid, so identical display names can't be mixed up. A
      // single recording is simply a one-track merge.
      const offsets = computeOffsets(Object.fromEntries(
        tracks.map((t) => [t.uid, callData[`recordingStartedAt_${t.uid}`]])
      ));
      merged = mergeSegments(tracks.map((t) => ({
        speaker: t.uid,
        segments: t.segments,
        offsetSeconds: tracks.length > 1 ? offsets[t.uid] : 0,
      })));
      transcription = merged.map((seg) => `[${nameOf[seg.speaker] ?? 'Speaker'}]: ${seg.text}`).join('\n');
    } catch (e: any) {
      console.error('Transcription failed:', e.message);
      await callRef.update({ analysisStatus: 'failed' });
      return NextResponse.json({ error: 'Transcription failed: ' + e.message }, { status: 500 });
    }

    await callRef.update({ transcription, analysisStatus: 'analyzing' });

    // On reprocess, remove the stale reports now (after a successful
    // transcription) so we replace rather than duplicate them.
    if (reprocess) {
      const stale = await db.collection('reports').where('callId', '==', callId).get();
      await Promise.all(stale.docs.map((d: any) => d.ref.delete()));
    }

    // Analyze each speaker separately
    const participants = [
      { userId: callerId, partnerId: calleeId, name: callerName, role: 'caller' },
      { userId: calleeId, partnerId: callerId, name: calleeName, role: 'callee' },
    ];

    // Parallelize LLM analysis and report creation
    const analysisResults = await Promise.all(participants.map(async (participant) => {
      try {
        // Who said what is fixed here, by uid; the model never decides it.
        const lines = buildReportLines(merged, participant.userId);
        const learnerHebrew = collectLearnerHebrew(lines);
        const completion = await getOpenAI().chat.completions.create({
          model: 'gpt-4o',
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            {
              role: 'user',
              content: `This report is for the LEARNER. Find the LEARNER's grammar mistakes and Hebrew words and score the LEARNER's fluency. Reference corrections by line number.${
                learnerHebrew.length > 0
                  ? '\n\nHebrew words/phrases the LEARNER said (in Hebrew letters; every one MUST get an entry in hebrewWords with its English translation): ' + learnerHebrew.join(', ')
                  : ''
              }\n\n${formatLinesForPrompt(lines)}`,
            },
          ],
        });

        const analysis = JSON.parse(completion.choices[0].message.content || '{}');
        const transcript = attachCorrections(lines, analysis.corrections);

        await db.collection('reports').add({
          callId,
          userId: participant.userId,
          partnerId: participant.partnerId,
          callDuration: callData.durationSeconds || 0,
          transcript,
          grammarMistakes: analysis.grammarMistakes || [],
          // Whatever the model skipped, every Hebrew word the learner said
          // still lands in the Words to Learn table.
          hebrewWords: ensureHebrewWords(mergeHebrewWords({ hebrewWords: analysis.hebrewWords, transcript }), transcript),
          fluencyScore: analysis.fluencyScore || null,
          summary: analysis.summary || '',
          tips: analysis.tips || [],
          createdAt: new Date(),
        });
        return true;
      } catch (err) {
        console.error(`Failed analysis for ${participant.name}:`, err);
        return false;
      }
    }));

    if (!analysisResults.some(Boolean)) {
      await callRef.update({ analysisStatus: 'failed' });
      return NextResponse.json({ error: 'All analyses failed' }, { status: 500 });
    }

    // Update call stats (skip on reprocess so we don't double-count an
    // already-counted call).
    if (!reprocess) {
      const durationMinutes = (callData.durationSeconds || 0) / 60;
      await Promise.all([callerId, calleeId].map(async (uid) => {
        try {
          await db.collection('users').doc(uid).update({
            callCount: FieldValue.increment(1),
            totalCallMinutes: FieldValue.increment(durationMinutes),
          });
        } catch (e) {
          console.error(`Failed to update stats for ${uid}:`, e);
        }
      }));
    }

    await callRef.update({ analysisStatus: 'complete' });
    return NextResponse.json({ success: true });
  } catch (error: any) {
    console.error('Analysis error:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
