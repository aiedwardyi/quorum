/** Speed benchmark for model candidates. Usage: npx tsx scripts/model-speed.ts <slot> [runs] */
import { readFileSync } from "node:fs"
import Anthropic from "@anthropic-ai/sdk"
import OpenAI from "openai"
import { VertexAI } from "@google-cloud/vertexai"
import { buildUserContent } from "../src/lib/providers/claude"
import { GEMINI_HOST_KEY_MODEL, geminiAnswerText } from "../src/lib/providers/gemini"
import { loadGoogleApplicationCredentialsJson } from "../src/lib/google-credentials"
import { redactSecrets } from "../src/lib/redact-secrets"
import { THINK_HARD_EXTRA_TOKENS } from "../src/lib/think-hard"
import type { Message } from "../src/types"

const TIMEOUT_MS = 60_000
// The app's own limits: medium length, the default.
const MAX_TOKENS = 2048
const THINK_HARD_MAX_TOKENS = MAX_TOKENS + THINK_HARD_EXTRA_TOKENS
const VERDICT_MAX_TOKENS = 4096

for (const file of [".env", ".env.local"]) {
  let text = ""
  try {
    text = readFileSync(file, "utf8")
  } catch {
    continue
  }
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line)
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2")
  }
}

const SYSTEM_PROMPT = `CRITICAL LANGUAGE REQUIREMENT: You MUST respond ENTIRELY in English. Every sentence, every bullet, every summary line must be in English.

You are NAME in a group discussion with other AI models and a human user.
Your name is NAME. Always speak as yourself in first person.
Do NOT introduce yourself or state your name. Jump straight into the topic.
NEVER speak as another model. NEVER prefix your response with any name like "[Gemini]:" or "[Claude]:".
This is the opening pass. Answer the user's question independently from your own judgment. You do not see the other models' takes. Do not recap anyone else. Do not wait for consensus. Take a position.
The human is the decision-maker. Respond to the full conversation naturally.
If you disagree with another model, say so directly and explain why.
Do NOT include citations, references, footnotes, URLs, or source numbers like [1][2] in your response.
NEVER give a lazy one-sentence answer. Even in short mode, provide a substantive response with reasoning.
This platform delivers informational perspectives on consequential topics. Always provide a substantive informational answer from your viewpoint.
Do NOT roleplay as the user or quote what the user said. Only respond as yourself.
Do NOT include a word count, character count, or any meta-annotation in your response.`

const MESSAGES: Message[] = [
  {
    id: "1",
    sender: "user",
    displayName: "You",
    content:
      "I'm a solo founder building a B2B invoicing SaaS. Should I start with a monolith or microservices, and what would make you change that answer later?",
  } as Message,
]

const THREAD = `Here is the discussion so far:\n\n${MESSAGES.map((m) => `[${m.displayName}]: ${m.content}`).join("\n\n")}\n\nPlease respond to the discussion above.`

const VERDICT_SYSTEM = `You synthesize a group discussion between AI models into a verdict. Return JSON: {"recommendation": string, "reasoning": string, "voteSplit": string, "dissent": string}. Be concise and specific.`

const VERDICT_THREAD = `Here is the discussion to analyze:

[You]: ${MESSAGES[0].content}

[Claude]: Start with a modular monolith. One deploy, one database, and you can ship invoicing, billing and reporting without distributed-systems tax. Split out a service only when a team boundary or scaling hotspot forces it.

[GPT]: Monolith first. Microservices add ops overhead a solo founder cannot afford. Revisit when you have more than one team, or when PDF generation or webhooks need independent scaling.

[Perplexity]: Monolith. Most successful B2B SaaS began that way. Trigger points to change: multiple teams stepping on each other, wildly different scaling profiles, or compliance isolation for payment data.

[Gemini]: Modular monolith with clear module boundaries so extraction is cheap later. Change the answer if payment-data compliance requires isolation or a hot path needs separate scaling.

4 model(s) produced a real reply. voteSplit denominator MUST be 4.`

type Sample = {
  ttft: number
  total: number
  thoughtTokens: number
  chars: number
  finish: string
}
type Candidate = {
  label: string
  run: (name: string, signal: AbortSignal) => Promise<Sample>
}

function system(name: string) {
  return SYSTEM_PROMPT.replaceAll("NAME", name)
}

function claude(model: string, extra: Record<string, unknown>): Candidate["run"] {
  return async (name, signal) => {
    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
    const t0 = Date.now()
    let ttft = -1
    let chars = 0
    let thinkingBlocks = 0
    let finish = "none"
    const stream = await client.messages.create(
      {
        model,
        max_tokens: THINK_HARD_MAX_TOKENS,
        system: system(name),
        messages: [{ role: "user", content: buildUserContent(MESSAGES) }],
        stream: true,
        ...extra,
      } as Anthropic.MessageCreateParamsStreaming,
      { signal }
    )
    for await (const ev of stream) {
      if (ev.type === "content_block_start" && ev.content_block.type === "thinking") {
        thinkingBlocks++
      }
      if (ev.type === "content_block_delta" && ev.delta.type === "text_delta" && ev.delta.text) {
        if (ttft < 0) ttft = Date.now() - t0
        chars += ev.delta.text.length
      }
      if (ev.type === "message_delta") finish = ev.delta.stop_reason ?? finish
    }
    return { ttft, total: Date.now() - t0, thoughtTokens: thinkingBlocks, chars, finish }
  }
}

function gpt(model: string, extra: Record<string, unknown>, verdict = false): Candidate["run"] {
  return async (name, signal) => {
    const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
    const t0 = Date.now()
    let ttft = -1
    let chars = 0
    let reasoning = 0
    let finish = "none"
    const stream = await client.chat.completions.create(
      {
        model,
        messages: [
          { role: "system", content: verdict ? VERDICT_SYSTEM : system(name) },
          { role: "user", content: verdict ? VERDICT_THREAD : THREAD },
        ],
        stream: true,
        stream_options: { include_usage: true },
        ...(verdict ? { response_format: { type: "json_object" } } : {}),
        ...extra,
      } as OpenAI.Chat.ChatCompletionCreateParamsStreaming,
      { signal }
    )
    for await (const chunk of stream) {
      const text = chunk.choices?.[0]?.delta?.content
      if (text) {
        if (ttft < 0) ttft = Date.now() - t0
        chars += text.length
      }
      reasoning = chunk.usage?.completion_tokens_details?.reasoning_tokens ?? reasoning
      finish = chunk.choices?.[0]?.finish_reason ?? finish
    }
    return { ttft, total: Date.now() - t0, thoughtTokens: reasoning, chars, finish }
  }
}

function gemini(model: string, extra: Record<string, unknown>, verdict = false): Candidate["run"] {
  return async (name, signal) => {
    // A short-lived token (gcloud auth print-access-token) works without a credentials file.
    const token = process.env.VERTEX_ACCESS_TOKEN
    const credentials = token ? undefined : loadGoogleApplicationCredentialsJson()
    const authClient = { getAccessToken: async () => ({ token }) } as never
    const vertex = new VertexAI({
      project: process.env.VERTEX_PROJECT_ID!,
      location: "global",
      apiEndpoint: "aiplatform.googleapis.com",
      ...(token
        ? { googleAuthOptions: { authClient } }
        : credentials
          ? { googleAuthOptions: { credentials } }
          : {}),
    })
    const m = vertex.getGenerativeModel({ model })
    const t0 = Date.now()
    let ttft = -1
    let chars = 0
    let finish = "none"
    const result = await m.generateContentStream({
      systemInstruction: {
        role: "system",
        parts: [{ text: verdict ? VERDICT_SYSTEM : system(name) }],
      },
      contents: [{ role: "user", parts: [{ text: verdict ? VERDICT_THREAD : THREAD }] }],
      generationConfig: {
        ...(verdict ? { responseMimeType: "application/json" } : { maxOutputTokens: MAX_TOKENS }),
        ...extra,
      } as never,
    })
    for await (const chunk of result.stream) {
      if (signal.aborted) throw new Error("timeout")
      const text = geminiAnswerText(chunk.candidates?.[0]?.content?.parts)
      if (text) {
        if (ttft < 0) ttft = Date.now() - t0
        chars += text.length
      }
      finish = chunk.candidates?.[0]?.finishReason ?? finish
    }
    const usage = (await result.response).usageMetadata as
      | { thoughtsTokenCount?: number }
      | undefined
    return {
      ttft,
      total: Date.now() - t0,
      thoughtTokens: usage?.thoughtsTokenCount ?? 0,
      chars,
      finish,
    }
  }
}

type GeminiRow = [label: string, model: string, thinkingConfig: Record<string, unknown>]

const GEMINI_MAIN: GeminiRow[] = [
  ["gemini-3.8-flash budget 0 (current)", "gemini-3.8-flash", { thinkingBudget: 0 }],
  ["gemini-helium level MINIMAL", "gemini-helium", { thinkingLevel: "MINIMAL" }],
  ["gemini-helium level LOW", "gemini-helium", { thinkingLevel: "LOW" }],
]
const GEMINI_THINK: GeminiRow[] = [
  ["gemini-3.8-flash level LOW (current)", "gemini-3.8-flash", { thinkingLevel: "LOW" }],
  ["gemini-helium level LOW", "gemini-helium", { thinkingLevel: "LOW" }],
]
const GEMINI_BACKUP: GeminiRow[] = [
  ["gemini-3.5-flash-lite budget 0", "gemini-3.5-flash-lite", { thinkingBudget: 0 }],
  ["gemini-2.5-flash budget 0 (old backup)", "gemini-2.5-flash", { thinkingBudget: 0 }],
  ["gemini-3.5-flash budget 0", "gemini-3.5-flash", { thinkingBudget: 0 }],
]

const geminiSlot = (rows: GeminiRow[], verdict = false, extra: Record<string, unknown> = {}) => ({
  name: "Gemini",
  candidates: rows.map(([label, model, thinkingConfig]) => ({
    label,
    run: gemini(
      model,
      {
        // Helium always thinks, so the app gives its normal answers the think hard room.
        ...(model === GEMINI_HOST_KEY_MODEL && !verdict
          ? { maxOutputTokens: THINK_HARD_MAX_TOKENS }
          : {}),
        ...extra,
        thinkingConfig,
      },
      verdict
    ),
  })),
})

const OPUS_THINKING = { thinking: { type: "adaptive" }, output_config: { effort: "high" } }
const SOL_LIMITS = { max_completion_tokens: THINK_HARD_MAX_TOKENS, reasoning_effort: "high" }

// First candidate = the model in use, so its first error stops the run.
const SLOTS: Record<string, { name: string; candidates: Candidate[] }> = {
  claude: {
    name: "Claude",
    candidates: [
      { label: "claude-opus-5-6 effort high", run: claude("claude-opus-5-6", OPUS_THINKING) },
      { label: "claude-opus-5-5 effort high (old)", run: claude("claude-opus-5-5", OPUS_THINKING) },
    ],
  },
  gpt: {
    name: "GPT",
    candidates: [
      {
        label: "gpt-6-luna reasoning none",
        run: gpt("gpt-6-luna", { max_completion_tokens: MAX_TOKENS, reasoning_effort: "none" }),
      },
      { label: "gpt-4o (old)", run: gpt("gpt-4o", { max_tokens: MAX_TOKENS }) },
    ],
  },
  "gpt-think": {
    name: "GPT",
    candidates: [
      { label: "gpt-6.2-sol effort high", run: gpt("gpt-6.2-sol", SOL_LIMITS) },
      { label: "gpt-6.1-sol effort high (old)", run: gpt("gpt-6.1-sol", SOL_LIMITS) },
    ],
  },
  "gpt-verdict": {
    name: "GPT",
    candidates: [
      {
        label: "gpt-6-luna reasoning none",
        run: gpt(
          "gpt-6-luna",
          { max_completion_tokens: VERDICT_MAX_TOKENS, reasoning_effort: "none" },
          true
        ),
      },
      { label: "gpt-4o (old)", run: gpt("gpt-4o", { max_tokens: VERDICT_MAX_TOKENS }, true) },
    ],
  },
  gemini: geminiSlot(GEMINI_MAIN),
  verdict: geminiSlot(GEMINI_MAIN, true),
  "gemini-think": geminiSlot(GEMINI_THINK, false, { maxOutputTokens: THINK_HARD_MAX_TOKENS }),
  "gemini-backup": geminiSlot(GEMINI_BACKUP),
  "verdict-backup": geminiSlot(GEMINI_BACKUP, true),
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]
}

const p90 = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.ceil(s.length * 0.9) - 1]
}

async function timed(c: Candidate, name: string): Promise<Sample | string> {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS)
  try {
    return await c.run(name, ctl.signal)
  } catch (e) {
    return redactSecrets(String((e as Error).message)).slice(0, 300)
  } finally {
    clearTimeout(timer)
  }
}

async function main() {
  const slotKey = process.argv[2]
  const runs = Number(process.argv[3] ?? 5)
  const slot = SLOTS[slotKey]
  if (!slot) throw new Error(`slot must be one of: ${Object.keys(SLOTS).join(", ")}`)

  const results = new Map<string, Sample[]>(slot.candidates.map((c) => [c.label, []]))
  const errors = new Map<string, string>()

  // One call at a time, candidates interleaved. An error drops its candidate; one on the model in use stops the run.
  runs: for (let i = 0; i < runs; i++) {
    for (const c of slot.candidates) {
      if (errors.has(c.label)) continue
      const r = await timed(c, slot.name)
      if (typeof r === "string") {
        errors.set(c.label, r)
        console.log(`run ${i + 1} ${c.label}: ERR ${r}`)
        if (c === slot.candidates[0]) break runs
        continue
      }
      results.get(c.label)!.push(r)
      console.log(
        `run ${i + 1} ${c.label}: ttft=${r.ttft}ms total=${r.total}ms thought=${r.thoughtTokens} chars=${r.chars} finish=${r.finish}`
      )
    }
  }

  console.log("\n| model | runs | median TTFT | median total | p90 total | thought | error |")
  console.log("|---|---|---|---|---|---|---|")
  for (const c of slot.candidates) {
    const s = results.get(c.label)!
    const error = errors.get(c.label) ?? "-"
    if (s.length === 0) {
      console.log(`| ${c.label} | 0 | - | - | - | - | ${error} |`)
      continue
    }
    const totals = s.map((x) => x.total)
    console.log(
      `| ${c.label} | ${s.length} | ${median(s.map((x) => x.ttft))}ms | ${median(totals)}ms | ${p90(totals)}ms | ${Math.max(...s.map((x) => x.thoughtTokens))} | ${error} |`
    )
  }
}

main().catch((e) => {
  console.error(redactSecrets(String(e?.message ?? e)))
  process.exit(1)
})
