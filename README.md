# English Buddy

Voice-call practice for Hebrew speakers learning English. Two people call each other over WebRTC, and get an AI report afterwards: grammar fixes, fluency score, tips, and a table of the Hebrew words they used with English translations.

Built with Next.js 16, Firebase (Auth, Firestore, Storage), OpenAI (Whisper + GPT-4o), and Capacitor for iOS and Android.

## Develop

```bash
cp .env.example .env.local   # fill in the values
npm ci
npm run dev                  # http://localhost:3000
```

| Command | What it does |
| --- | --- |
| `npm run typecheck` | TypeScript check |
| `npm run lint` | ESLint |
| `npm test` | Unit and mocked end-to-end tests |
| `npm run test:integration` | Storage/Firestore emulator tests (needs Java) |
| `npm run validate:analyze` | Real-audio regression check (needs `OPENAI_API_KEY`) |

## How a call works

1. The caller creates a `calls/{id}` document; the callee gets a ringing prompt.
2. WebRTC signaling goes through `calls/{id}/signaling`.
3. Each phone records only its own mic and uploads 15 second chunks to Storage while the call runs.
4. While the call runs, each phone records when its speaker was talking (speech activity), used later to order the transcript and drop text invented on silence.
5. After hang-up, `/api/analyze` transcribes both recordings with Whisper, merges them in time order, and asks GPT-4o for one report per person.

## Production checklist

- Set every variable in `.env.example`. `INTERNAL_API_SECRET` must be a long random string.
- Deploy `firestore.rules` and `storage.rules` (`firebase deploy --only firestore:rules,storage`). The app relies on them: users can only read their own calls, recordings and reports.
- Configure a dedicated TURN server with **server-only** Railway variables (never `NEXT_PUBLIC_*`). The browser loads ICE servers from `GET /api/ice-servers` after sign-in. If those vars are missing, the app logs a warning and falls back to public STUN/TURN so calls still start.
  - **Recommended:** Cloudflare Realtime TURN — `CLOUDFLARE_TURN_KEY_ID` and `CLOUDFLARE_TURN_API_TOKEN` (Realtime → TURN Server → create a TURN key). Ephemeral credentials, anycast, UDP/TCP/TLS on 80/443.
  - Metered: `METERED_TURN_APP_NAME` and `METERED_TURN_API_KEY` (optional `METERED_TURN_REGION`).
  - Self-hosted coturn: `TURN_URLS` plus `TURN_SECRET` (ephemeral HMAC credentials) or `TURN_USERNAME` + `TURN_CREDENTIAL`.
  - Optional: `TURN_TTL_SECONDS` (default 43200).
  - Legacy `NEXT_PUBLIC_TURN_*` still works on the server during migration, but those values are visible in the client bundle.
- `/api/analyze` needs a Firebase ID token and are rate limited per user. The limiter is in memory, so use a shared store if you run more than one instance.
- Health check: `GET /api/health`.
- The mobile apps load the live Railway URL (`capacitor.config.ts`), so web changes ship by deploying the site.
