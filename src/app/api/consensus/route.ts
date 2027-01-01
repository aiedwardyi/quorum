/** Consensus verdict route - tries Gemini, Claude, GPT, then Perplexity. */
import { NextRequest, NextResponse } from "next/server"
import type { Message, Locale, ResponseLength, Provider } from "@/types"
import { SchemaType, type ResponseSchema } from "@google-cloud/vertexai"
import { admittedAccessCode } from "@/lib/access-code"
import { validateVerdictResult } from "@/lib/validate-verdict"
import { getVerdictPrompt, getVerdictSourcesBlock } from "@/lib/verdict-prompt"
import { sanitizeSources } from "@/lib/web-sources"
import { isPredominantlyKorean } from "@/lib/detect-language"
import {
  GEMINI_HOST_KEY_MODEL,
  GEMINI_HOST_KEY_THINKING,
  GEMINI_LIGHT_THINKING,
  GEMINI_MODEL,
  GEMINI_NO_THINKING,
  geminiAnswerText,
  geminiUsage,
  generateGeminiVerdictWithApiKey,
  getConfiguredGeminiApiKey,
  getVertexModel,
  vertexThinking,
  withGeminiFallback,
} from "@/lib/providers/gemini"
import { generateClaudeVerdict } from "@/lib/providers/claude"
import { generateGptVerdict } from "@/lib/providers/gpt"
import { PERPLEXITY_JSON_RULE, generatePerplexityVerdict } from "@/lib/providers/perplexity"
import { redactSecrets } from "@/lib/redact-secrets"
import {
  buildConsensusProviderOrder,
  humanVerdictError,
  noConsensusKeyMessage,
  resolveConsensusCandidates,
  type ConsensusCandidate,
} from "@/lib/consensus-resolve"
import {
  canAskForVerdict,
  clampVoteSplit,
  countParticipatingModels,
  isFailedPanelistRow,
} from "@/lib/vote-split"
import { THINK_HARD_VERDICT_MS } from "@/lib/think-hard"
import { hasRealVertexProject } from "@/lib/vertex-config"
import { estimateTokens, logHostUsage, type UsageSink } from "@/lib/host-cost"
import { hostModel } from "@/lib/host-credentials"

/** Forces structurally valid JSON with our exact field names - flash was seen
 *  emitting markdown lists and renaming fields under prose instructions alone.
 *  Vertex's Schema subset lacks numeric min/max, so the confidence range check
 *  stays in validateVerdictResult. */
const VERDICT_RESPONSE_SCHEMA: ResponseSchema = {
  type: SchemaType.OBJECT,
  properties: {
    recommendedAnswer: {
      type: SchemaType.STRING,
      description:
        "The single concrete recommendation the user should act on. Must be decisive and non-hedging.",
    },
    voteSplit: {
      type: SchemaType.STRING,
      description:
        "Human-readable tally of how the models that actually replied voted, e.g. '3/3 unanimous' or '2/3 in favor'. Denominator is the number of real replies, never missing or failed panelists.",
    },
    confidence: {
      type: SchemaType.NUMBER,
      description: "Confidence in the recommendation as a number between 0 and 100.",
    },
    reasons: {
      type: SchemaType.ARRAY,
      description:
        "Plain-string bullet points justifying the recommendation. Each element MUST be a simple string, not an object.",
      items: { type: SchemaType.STRING },
    },
    minorityView: {
      type: SchemaType.STRING,
      description:
        "The strongest dissenting position from the debate, even if no model held it explicitly.",
    },
    oppositeCase: {
      type: SchemaType.STRING,
      description:
        "The scenario in which the recommendation would be wrong - the user's situation that would flip the answer.",
    },
    analysis: {
      type: SchemaType.STRING,
      description: "Optional longer-form synthesis of the debate.",
    },
    keyTakeaways: {
      type: SchemaType.ARRAY,
      description: "Optional plain-string takeaways. Each element MUST be a simple string.",
      items: { type: SchemaType.STRING },
    },
    actionItems: {
      type: SchemaType.ARRAY,
      description: "Optional plain-string action items. Each element MUST be a simple string.",
      items: { type: SchemaType.STRING },
    },
  },
  required: [
    "recommendedAnswer",
    "voteSplit",
    "confidence",
    "reasons",
    "minorityView",
    "oppositeCase",
  ],
}

const HEDGING_PHRASES = [
  "it depends",
  "both have merits",
  "there is no clear winner",
  "hard to say",
  "provide more details",
  "provide more information",
  "consider your needs",
  "depends on your needs",
  "자세한 정보를 제공",
  "필요를 고려",
]

const MAX_MESSAGE_CHARS = 2000

const VERDICT_DEADLINE_MS = 27_000
// A stalled Helium or 3.8 verdict is redone on 3.5 Flash-Lite; both together leave the rest for the next provider.
const GEMINI_VERDICT_PRIMARY_MS = 12_000
const GEMINI_VERDICT_BUDGET_MS = 20_000
// Opus at high measured under 10s; the rest of the think hard limit is for Helium.
const OPUS_VERDICT_BUDGET_MS = 15_000

function stripFileContent(content: string): string {
  const fileMarker = "--- File:"
  const idx = content.indexOf(fileMarker)
  if (idx >= 0) {
    const question = content.slice(0, idx).trim()
    return question || "[File uploaded without question]"
  }
  if (content.length > MAX_MESSAGE_CHARS) {
    return content.slice(0, MAX_MESSAGE_CHARS) + "\n[...truncated]"
  }
  return content
}

function formatThread(messages: Message[]): string {
  return messages
    .map((m) => {
      const content = m.sender === "user" ? stripFileContent(m.content) : m.content
      return `[${m.displayName}]: ${content}`
    })
    .join("\n\n")
}

function extractJson(text: string): string {
  const stripped = text
    .replace(/```json\s*/gi, "")
    .replace(/```\s*/g, "")
    .trim()
  if (stripped.startsWith("{") && stripped.endsWith("}")) return stripped
  const first = stripped.indexOf("{")
  const last = stripped.lastIndexOf("}")
  if (first < 0 || last < 0 || last <= first) return stripped
  return stripped.slice(first, last + 1)
}

function parseBodyKeys(body: Record<string, unknown>): Partial<Record<Provider, string>> {
  const out: Partial<Record<Provider, string>> = {}
  const raw = body.userApiKeys
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const p of ["gemini", "claude", "gpt", "perplexity"] as Provider[]) {
      const v = (raw as Record<string, unknown>)[p]
      if (typeof v === "string" && v.trim()) out[p] = v.trim()
    }
  }
  // Back-compat: single gemini body key from older clients.
  if (typeof body.userApiKey === "string" && body.userApiKey.trim()) {
    out.gemini = body.userApiKey.trim()
  }
  return out
}

/** Race a promise against a timeout; abort signal fires so upstream work can stop. */
function withTimeout<T>(
  factory: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  label: string
): Promise<T> {
  // Even starting a host-key call reserves its cost.
  if (timeoutMs <= 0) return Promise.reject(new Error(`${label} timed out`))
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new Error(`${label} timed out`))
    }, timeoutMs)
  })
  return Promise.race([factory(controller.signal), timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

export async function POST(req: NextRequest) {
  const startTime = Date.now()

  try {
    const body = await req.json()
    const messages: Message[] = body.messages
    const rawLocale = body.locale
    const locale: Locale = rawLocale === "en" || rawLocale === "ko" ? rawLocale : "en"
    const rawResponseLength = body.responseLength
    const responseLength: ResponseLength =
      rawResponseLength === "short" ||
      rawResponseLength === "medium" ||
      rawResponseLength === "long"
        ? rawResponseLength
        : "medium"
    const thinkHard = body.thinkHard === true

    if (!messages || !Array.isArray(messages)) {
      return NextResponse.json({ error: "messages array is required" }, { status: 400 })
    }

    const discussionMessages = messages.filter(
      (m) => m.sender !== "system" && m.sender !== "verdict" && !isFailedPanelistRow(m)
    )

    // User messages only - AI hallucinating Korean must not cascade the whole verdict into Korean.
    const userOnlyMessages = discussionMessages.filter((m) => m.sender === "user")
    const effectiveLocale: Locale = isPredominantlyKorean(userOnlyMessages) ? "ko" : locale

    // Extract previous verdict recommendations for context
    const previousVerdicts = messages.filter((m) => m.sender === "verdict").map((m) => m.content)

    const aiMessages = discussionMessages.filter((m) => m.sender !== "user")
    if (!canAskForVerdict(discussionMessages)) {
      return NextResponse.json(
        { error: "Need at least 2 AI messages, one of them to the newest question" },
        { status: 400 }
      )
    }

    const repliedCount = countParticipatingModels(discussionMessages)
    const thread = formatThread(discussionMessages)

    const useProModel = previousVerdicts.length > 0
    const verdictModelName = GEMINI_MODEL
    const verdictTier = useProModel ? "continuation" : "first"
    const verdictPrompt = getVerdictPrompt(effectiveLocale, responseLength)
    const verdictUserPrompt = `Here is the discussion to analyze:\n\n${thread}\n\n${repliedCount} model(s) produced a real reply. voteSplit denominator MUST be ${repliedCount}. Do not count empty, failed, or missing panelists.${
      previousVerdicts.length > 0
        ? `\n\nPrevious verdict(s) from earlier rounds of this discussion:\n${previousVerdicts.map((v, i) => `- Round ${i + 1} verdict: ${JSON.stringify(v)}`).join("\n")}\n\nThe user continued the discussion after the above verdict(s). Analyze the NEW discussion carefully. Only change the recommendation if there is strong, specific new evidence. Do NOT flip-flop without justification.`
        : ""
    }${thinkHard ? getVerdictSourcesBlock(sanitizeSources(body.sources)) : ""}`
    const verdictGenerationConfig = {
      responseMimeType: "application/json",
      responseSchema: VERDICT_RESPONSE_SCHEMA,
      ...(thinkHard ? GEMINI_LIGHT_THINKING : GEMINI_NO_THINKING),
    }

    const requestAccessCode = await admittedAccessCode(req.headers, body)
    const bodyKeys = parseBodyKeys(body as Record<string, unknown>)
    const order = buildConsensusProviderOrder(body.preferredProviders)
    const { candidates: resolved, lookupFailed } = await resolveConsensusCandidates(
      order,
      bodyKeys,
      requestAccessCode,
      "verdict"
    )
    // Opus writes a think hard verdict on the host's keys; a visitor's own key keeps the order above.
    const opus =
      thinkHard && !resolved.some((c) => c.apiKey)
        ? resolved.find((c) => c.provider === "claude")
        : undefined
    const candidates = opus ? [opus, ...resolved.filter((c) => c !== opus)] : resolved

    if (lookupFailed && candidates.length === 0) {
      return NextResponse.json({ error: "key_lookup_failed" }, { status: 500 })
    }
    if (candidates.length === 0) {
      return NextResponse.json(
        {
          error: "no_key",
          provider: order[0] ?? "gemini",
          message: noConsensusKeyMessage(effectiveLocale),
        },
        { status: 402 }
      )
    }

    // One deadline across fallback providers and the JSON-repair retry: CloudFront cuts a
    // silent response at 30s, so a later provider only helps if it starts well before that.
    const deadline = startTime + (thinkHard ? THINK_HARD_VERDICT_MS : VERDICT_DEADLINE_MS)
    const timeoutFor = () => Math.max(0, deadline - Date.now())

    const generateRaw = async (
      candidate: ConsensusCandidate,
      userPrompt: string,
      timeoutMs: number
    ): Promise<string> => {
      return withTimeout(
        async (signal) => {
          // Host-key path: reserve budget, then burn free-call budget when applicable.
          if (!candidate.apiKey) {
            const {
              MAX_HOST_PROMPT_TOKENS,
              estimateHostCallCents,
              releaseHostSpend,
              tryReserveHostSpend,
            } = await import("@/lib/host-spend")
            const added = candidate.provider === "perplexity" ? PERPLEXITY_JSON_RULE : ""
            const tokens = estimateTokens(verdictPrompt + added + userPrompt)
            if (tokens > MAX_HOST_PROMPT_TOKENS) throw new Error("prompt_too_long")
            const { authEnabled, requireUserKeys } = await import("@/lib/deploy-config")
            const { isValidAccessCode } = await import("@/lib/server-provider-keys")
            // Light thinking makes a Gemini verdict cost up to twice a normal one.
            const units = thinkHard && candidate.provider === "gemini" ? 2 : 1
            const cents = estimateHostCallCents(candidate.provider, units, candidate === opus, {
              model: hostModel(candidate.provider, candidate === opus),
              tokens,
            })
            const reserved = await tryReserveHostSpend(cents)
            if (!reserved.ok) throw new Error("host_budget_exceeded")
            if (requireUserKeys() && !isValidAccessCode(requestAccessCode) && authEnabled()) {
              try {
                const { auth } = await import("@/lib/auth")
                const session = await auth()
                if (!session?.user?.id) {
                  await releaseHostSpend(reserved.cents, reserved.day)
                  throw new Error("no_key")
                }
                const { tryConsumeFreeServerAccess } = await import("@/lib/free-debates")
                if (!(await tryConsumeFreeServerAccess(session.user.id))) {
                  await releaseHostSpend(reserved.cents, reserved.day)
                  throw new Error("no_key")
                }
              } catch (err) {
                if (err instanceof Error && err.message === "no_key") throw err
                await releaseHostSpend(reserved.cents, reserved.day)
                throw new Error("no_key")
              }
            }
          }
          const onUsage: UsageSink | undefined = candidate.apiKey
            ? undefined
            : (usage) => logHostUsage(candidate.provider, usage)
          if (candidate.provider === "claude") {
            return generateClaudeVerdict({
              apiKey: candidate.apiKey,
              systemPrompt: verdictPrompt,
              userPrompt,
              thinkHard: candidate === opus,
              signal,
              onUsage,
            })
          }
          if (candidate.provider === "gpt") {
            return generateGptVerdict({
              apiKey: candidate.apiKey,
              systemPrompt: verdictPrompt,
              userPrompt,
              signal,
              onUsage,
            })
          }
          if (candidate.provider === "perplexity") {
            return generatePerplexityVerdict({
              apiKey: candidate.apiKey,
              systemPrompt: verdictPrompt,
              userPrompt,
              signal,
              onUsage,
            })
          }

          // Gemini: the user's own key on 3.8, else the host key on Helium, else Vertex ADC.
          const verdictWithKey = (
            apiKey: string,
            modelName: string,
            thinking = {},
            stall?: AbortSignal
          ) =>
            generateGeminiVerdictWithApiKey({
              apiKey,
              modelName,
              systemPrompt: verdictPrompt,
              userPrompt,
              generationConfig: { ...verdictGenerationConfig, ...thinking },
              signal: stall ? AbortSignal.any([signal, stall]) : signal,
              onUsage,
            })
          if (candidate.apiKey) return verdictWithKey(candidate.apiKey, verdictModelName)

          if (signal.aborted) throw new Error("Verdict generation timed out")

          const hostKey = getConfiguredGeminiApiKey()
          const hostVerdict = async (modelName: string, stall?: AbortSignal) => {
            if (hostKey && modelName === GEMINI_HOST_KEY_MODEL) {
              const text = await verdictWithKey(hostKey, modelName, GEMINI_HOST_KEY_THINKING, stall)
              if (!text) throw new Error("empty response")
              return text
            }
            // Vertex SDK has no request-level AbortSignal; timeout still races the promise.
            const result = await getVertexModel(modelName).generateContent({
              systemInstruction: {
                role: "system",
                parts: [{ text: verdictPrompt }],
              },
              contents: [
                {
                  role: "user",
                  parts: [{ text: userPrompt }],
                },
              ],
              generationConfig: {
                ...verdictGenerationConfig,
                ...vertexThinking(modelName, thinkHard),
              },
            })
            const usage = geminiUsage(result.response.usageMetadata, modelName)
            if (usage) onUsage?.(usage)
            const text = geminiAnswerText(result.response.candidates?.[0]?.content?.parts)
            if (!text) throw new Error("empty response")
            return text
          }
          // The backup runs on Vertex, so a key-only install has none.
          if (hostKey && !hasRealVertexProject()) return hostVerdict(GEMINI_HOST_KEY_MODEL)
          return withGeminiFallback(
            hostVerdict,
            GEMINI_VERDICT_PRIMARY_MS,
            "verdict",
            signal,
            hostKey ? GEMINI_HOST_KEY_MODEL : verdictModelName
          )
        },
        timeoutMs,
        "Verdict generation"
      )
    }

    let lastError: unknown
    let lastFailedProvider: Provider | undefined
    for (const [index, candidate] of candidates.entries()) {
      const source = candidate.apiKey ? "user-key" : "server"
      const hasNext = index < candidates.length - 1
      // After Opus, Helium gets all the time that is left.
      const budget =
        candidate === opus
          ? OPUS_VERDICT_BUDGET_MS
          : opus || candidate.provider !== "gemini"
            ? Infinity
            : GEMINI_VERDICT_BUDGET_MS
      const callTimeout = () =>
        hasNext ? Math.min(timeoutFor(), budget - (Date.now() - startTime)) : timeoutFor()
      console.log(
        `[verdict] Trying provider=${candidate.provider} tier=${verdictTier} thinkHard=${thinkHard} source=${source} for ${aiMessages.length} AI messages, locale=${locale}, effective=${effectiveLocale}, responseLength=${responseLength}, previousVerdicts=${previousVerdicts.length}`
      )

      try {
        const raw = await generateRaw(candidate, verdictUserPrompt, callTimeout())

        const generateElapsed = Date.now() - startTime
        console.log(
          `[verdict] ${candidate.provider} responded in ${generateElapsed}ms, length=${raw.length}`
        )

        if (!raw) throw new Error("empty response")

        if (process.env.NODE_ENV === "development") {
          console.log(
            `[verdict] Raw response length=${raw.length}, first200=${raw.slice(0, 200).replace(/\n/g, "\\n")}`
          )
        }

        const cleaned = extractJson(raw)
        let parsed: unknown
        try {
          parsed = JSON.parse(cleaned)
        } catch (jsonErr) {
          const parseErrMsg = jsonErr instanceof Error ? jsonErr.message : String(jsonErr)
          if (process.env.NODE_ENV === "development") {
            console.warn(
              `[verdict] JSON parse failed: ${parseErrMsg}. Cleaned preview=${cleaned.slice(0, 300).replace(/\n/g, "\\n")}`
            )
          } else {
            console.warn(`[verdict] JSON parse failed: ${parseErrMsg}`)
          }
          const retryRaw = await generateRaw(
            candidate,
            `The following JSON is malformed. Fix it and return ONLY valid JSON, no other text:\n\n${cleaned}`,
            callTimeout()
          )
          const retryCleaned = extractJson(retryRaw)
          try {
            parsed = JSON.parse(retryCleaned)
          } catch (retryErr) {
            const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr)
            if (process.env.NODE_ENV === "development") {
              console.error(
                `[verdict] Retry parse ALSO failed: ${retryMsg}. Retry preview=${retryCleaned.slice(0, 300).replace(/\n/g, "\\n")}`
              )
            } else {
              console.error(`[verdict] Retry parse ALSO failed: ${retryMsg}`)
            }
            throw retryErr
          }
        }

        const verdict = validateVerdictResult(parsed)
        verdict.voteSplit = clampVoteSplit(verdict.voteSplit, repliedCount)

        const elapsed = Date.now() - startTime
        console.log(
          `[verdict] Generated via ${candidate.provider} in ${elapsed}ms, confidence=${verdict.confidence}`
        )

        if (
          HEDGING_PHRASES.some((phrase) => verdict.recommendedAnswer.toLowerCase().includes(phrase))
        ) {
          console.warn(
            `[verdict] Hedging detected in recommendedAnswer: "${verdict.recommendedAnswer}"`
          )
        }

        return NextResponse.json(verdict)
      } catch (err) {
        lastError = err
        lastFailedProvider = candidate.provider
        const msg = redactSecrets(err instanceof Error ? err.message : String(err))
        console.error(`[verdict] provider=${candidate.provider} failed:`, msg)
      }
    }

    const elapsed = Date.now() - startTime
    const lastMsg = lastError instanceof Error ? lastError.message : String(lastError ?? "")
    if (lastMsg === "prompt_too_long") {
      return NextResponse.json({ error: "prompt_too_long" }, { status: 413 })
    }
    if (lastMsg.includes("host_budget_exceeded")) {
      return NextResponse.json(
        {
          error: "host_budget_exceeded",
          provider: lastFailedProvider ?? order[0] ?? "gemini",
        },
        { status: 402 }
      )
    }
    if (lastMsg === "no_key" || lastMsg.includes("no_key")) {
      return NextResponse.json(
        {
          error: "no_key",
          provider: lastFailedProvider ?? order[0] ?? "gemini",
          message: noConsensusKeyMessage(effectiveLocale),
        },
        { status: 402 }
      )
    }
    const message = humanVerdictError(lastError, effectiveLocale)
    console.error(`[verdict] All providers failed after ${elapsed}ms:`, message)
    return NextResponse.json(
      {
        error: "Failed to generate verdict",
        message,
        ...(process.env.NODE_ENV === "development"
          ? { detail: redactSecrets(lastError instanceof Error ? lastError.message : "Unknown") }
          : {}),
      },
      { status: 500 }
    )
  } catch (error) {
    const elapsed = Date.now() - startTime
    // Locale may be unavailable if body parse failed - default English copy.
    const message = humanVerdictError(error, "en")
    const detail = redactSecrets(error instanceof Error ? error.message : "Unknown error")
    console.error(`[verdict] Failed after ${elapsed}ms:`, detail)
    return NextResponse.json(
      {
        error: "Failed to generate verdict",
        message,
        ...(process.env.NODE_ENV === "development" ? { detail } : {}),
      },
      { status: 500 }
    )
  }
}
