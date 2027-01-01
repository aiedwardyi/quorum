# Quorum

**A decision assistant, not a group chat.**

Ask once. Four models answer on their own first, then argue if you add rounds. You get a recommendation, the vote split, and the strongest objection.

**[Try it live](https://heyquorum.com)** with your own keys on the homepage, or sign in with Google for one free debate.

[![CI](https://github.com/aiedwardyi/quorum/actions/workflows/ci.yml/badge.svg)](https://github.com/aiedwardyi/quorum/actions/workflows/ci.yml)
[![Next.js](https://img.shields.io/badge/Next.js-16-black?logo=next.js)](https://nextjs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)](https://typescriptlang.org/)
[![Tailwind](https://img.shields.io/badge/Tailwind-4-06B6D4?logo=tailwindcss&logoColor=white)](https://tailwindcss.com/)
[![Gemini](https://img.shields.io/badge/Gemini-3.8_Flash-4285F4?logo=google&logoColor=white)](https://cloud.google.com/vertex-ai)
[![Perplexity](https://img.shields.io/badge/Perplexity-Sonar_Pro-14B8A6)](https://docs.perplexity.ai/)
[![Claude](https://img.shields.io/badge/Claude-Anthropic-F97316?logo=anthropic&logoColor=white)](https://anthropic.com/)
[![GPT](https://img.shields.io/badge/GPT-OpenAI-10B981?logo=openai&logoColor=white)](https://openai.com/)

https://github.com/user-attachments/assets/e0c4138f-2d08-4616-be0d-7ab671155326

---

## How It Works

```
You:           "Should we use microservices or a monolith for our MVP?"

Gemini:        "Start with a monolith. Microservices add deployment complexity too early."
Perplexity:    "Monolith for speed, but design with clean module boundaries from day one."
Claude:        "Agreed on monolith-first. The bigger startup risk is building too slowly."
GPT:           "Use a monolith until real scaling bottlenecks appear."

Quorum:        "Recommended answer: Start with a monolith for the MVP.
               It is faster to ship, easier to debug, and lower risk early on."

               Vote split: 4/4 models chose monolith
               Minority view: If independent teams must ship separately on day one,
               move toward services earlier.
```

Round 1 is independent. Extra rounds can argue. Gemini writes the verdict from the models that actually replied. Empty seats are not counted as votes.

---

## Product Direction

Quorum started as a multi-AI group chat for consensus. It is now a decision tool:

- The verdict card leads with a recommended answer, not a neutral recap.
- It shows the vote split, key reasons, the strongest minority objection, and when the opposite case is worth taking.
- Continue the same thread after the verdict instead of resetting.
- Signed-in users get saved threads and history, similar to ChatGPT or Claude.

It feels less like "here's what everyone said" and more like "here's what you should do, and why."

---

## Themes

Switch instantly from the header or settings.

<table>
  <tr>
    <td align="center">
      <img src="docs/assets/theme-light.png" alt="Quorum light theme" width="356" /><br />
      <img alt="Light" src="https://img.shields.io/badge/Light-F8FAFC?style=flat-square&labelColor=E5E7EB&color=F8FAFC" />
    </td>
    <td align="center">
      <img src="docs/assets/theme-dark.png" alt="Quorum dark theme" width="356" /><br />
      <img alt="Dark" src="https://img.shields.io/badge/Dark-0B0B0F?style=flat-square&labelColor=111827&color=0B0B0F" />
    </td>
  </tr>
  <tr>
    <td align="center">
      <img src="docs/assets/theme-tokyonight.png" alt="Quorum Tokyo Night theme" width="356" /><br />
      <img alt="Tokyo" src="https://img.shields.io/badge/Tokyo-7AA2F7?style=flat-square&labelColor=1A1B26&color=7AA2F7" />
    </td>
    <td align="center">
      <img src="docs/assets/theme-lovelace.png" alt="Quorum Lovelace theme" width="356" /><br />
      <img alt="Rosé" src="https://img.shields.io/badge/Rosé-C792EA?style=flat-square&labelColor=1F2335&color=C792EA" />
    </td>
  </tr>
</table>

---

## Quick Start

Quorum is **BYOK-first (bring your own key)**: paste your own provider API keys and go. No account, no database, no sign-in. Keys are stored only in your browser.

Prefer not to install? **[Try the hosted demo](https://heyquorum.com)** and paste your keys there. To run it locally:

```bash
git clone https://github.com/aiedwardyi/quorum.git
cd quorum
npm install
npm run dev
```

Open [localhost:3000](http://localhost:3000) and use **Use your own keys** on the homepage. Keys stay in this browser's `localStorage`. They are sent to the server only to call that provider, and are not saved there.

> The consensus verdict and document OCR always run on **Gemini**, so add a Gemini key even if your panel is Claude/GPT/Perplexity only.

Set `REQUIRE_USER_API_KEYS=true` (recommended for any BYOK or public deploy) so a keyless request returns a clear "add your key" prompt instead of a generic provider error. Anonymous BYOK gives you an in-session thread; sign in (below) to save history across visits.

---

## Self-Hosting with Accounts (optional)

Sign-in is an optional upgrade: saved, encrypted provider keys and thread history synced to a database. Skip this entire section for pure BYOK.

Create a `.env.local` from [`.env.example`](./.env.example):

```bash
cp .env.example .env.local        # PowerShell: Copy-Item .env.example .env.local
```

```env
# Enable accounts: sign-in UI + the server-side session key lookup.
# Build-time inlined - rebuild after changing.
NEXT_PUBLIC_AUTH_ENABLED=true
REQUIRE_USER_API_KEYS=true

# Database (Neon PostgreSQL)
DATABASE_URL=postgresql://user:password@host/neondb?sslmode=require

# Auth (NextAuth v5 + Google OAuth)
AUTH_SECRET=generate_with_openssl_rand_-base64_32
GOOGLE_CLIENT_ID=your_google_oauth_client_id
GOOGLE_CLIENT_SECRET=your_google_oauth_client_secret

# Encryption for accounts' saved provider keys
KEY_ENCRYPTION_SECRET=generate_with_openssl_rand_-base64_32

# Host provider keys: open deploy (REQUIRE_USER_API_KEYS=false), access codes, and free debates
GEMINI_API_KEY=your_gemini_api_key
PERPLEXITY_API_KEY=your_perplexity_api_key
ANTHROPIC_API_KEY=your_anthropic_api_key
OPENAI_API_KEY=your_openai_api_key
```

> **Important:** Prefer `.env.local` for local secrets. It takes precedence over `.env` and is gitignored by default.

For Google login, create a Google OAuth client and add this authorized redirect URI:

```text
http://localhost:3000/api/auth/callback/google
```

Gemini has two server-side auth paths (only relevant when serving your own keys):

- Google AI Studio API key: set `GEMINI_API_KEY`. Answers and verdicts then run on Gemini Helium, Think hard answers on Gemini Neon, and Think hard verdicts on Claude Opus 5.6 first if `ANTHROPIC_API_KEY` is set; with Vertex also set up, it is the backup and reads pictures.
- Vertex AI ADC: leave `GEMINI_API_KEY` empty, set `VERTEX_PROJECT_ID` and `VERTEX_LOCATION`, then `gcloud auth application-default login`. Gemini 3.8 is served from the global endpoint, so Gemini calls ignore `VERTEX_LOCATION`.

Then migrate the database and run:

```bash
npx prisma migrate dev
npm run dev
```

---

## Privacy & Security

- Anonymous keys stay in this browser's `localStorage`. They are sent to the server only to call that provider, and are not saved in the database or logged. They do leave the computer for the provider call. Signed-in saved keys are encrypted at rest.
- Signed-in users' saved keys are encrypted at rest, scoped per account, and never travel back to the client.
- Browser BYOK is inherently exposed to XSS: any script running on the page can read `localStorage`. Use your own revocable keys, and self-hosters should serve a strict Content-Security-Policy.

---

## Sharing Your Deployment

Set `REQUIRE_USER_API_KEYS=true`, `ACCESS_CODES=code-one,code-two`, and your server-side provider keys, then hand a code to a friend. They enter it once on the home page or in **Settings > Access code** and debate on your deployment's keys - no API keys, no account. Codes only gate enforced deployments: without `REQUIRE_USER_API_KEYS=true`, your server keys serve every visitor. Ten different wrong codes lock a visitor out for up to 15 minutes; this needs `DATABASE_URL` and a proxy that sets `X-Forwarded-For` the way Amplify does, so still pick long random codes. Rotate or revoke by editing the env var and redeploying; set spend limits on your provider dashboards.

### Free debate after Google login

With `NEXT_PUBLIC_AUTH_ENABLED=true` and `REQUIRE_USER_API_KEYS=true`, each new account gets **1 free debate** on host keys (time window + per-grant call budget for multi-call chat + consensus). BYOK and access codes still take priority and do not burn the grant.

### Host-key daily budget

`HOST_KEY_DAILY_BUDGET_USD` (default **25**) caps estimated spend on host keys for free debates and access codes. When the budget is hit, host keys stop for the day (resets at 00:00 Seoul); BYOK still works. This is an app-side stop, independent of provider dashboards.

`STATS_API_TOKEN` (optional) turns on `GET /api/admin/stats` with `Authorization: Bearer <token>`: daily host-key cost, visitors and sign-ups. Unset, the endpoint is a 404.

---

## Tech Stack

| Layer     | Technology                                                                                                           |
| --------- | -------------------------------------------------------------------------------------------------------------------- |
| Framework | Next.js 16, React 19, TypeScript 5                                                                                   |
| Styling   | Tailwind CSS 4, shadcn/ui, Framer Motion                                                                             |
| AI Models | Gemini Helium (Google AI Studio) or Gemini 3.8 Flash (Vertex AI), Perplexity Sonar Pro, Claude Haiku 5.5, GPT-6 Luna |
| Database  | PostgreSQL on Neon, Prisma 7                                                                                         |
| Auth      | NextAuth v5 + Google OAuth                                                                                           |
| Streaming | Server-Sent Events (SSE)                                                                                             |
| i18n      | English / Korean                                                                                                     |
| Themes    | Light, Solar, Dark, Tokyo, Rosé, Gruvbox, Mocha, Nord                                                                |

## Roadmap

See [ROADMAP.md](./ROADMAP.md) for details.

| Phase       | Focus                                                     | Status |
| ----------- | --------------------------------------------------------- | ------ |
| **Phase 1** | Core group chat - Gemini + Perplexity                     | Done   |
| **Phase 2** | Claude + GPT, decisive verdict, continue-thread, 8 themes | Done   |
| **Phase 3** | Persistence, OAuth, thread history, BYOK backend          | Done   |
| **Phase 4** | Share verdicts, decision workflows, custom models         | Future |

## License

MIT. See [LICENSE](./LICENSE) for full terms.
