"use client"

import { useReducer, useCallback, useRef, useEffect } from "react"
import type {
  Message,
  MessageImage,
  Provider,
  VerdictResult,
  Locale,
  ResponseLength,
  WebSource,
} from "@/types"
import { USER_API_KEY_PROVIDERS } from "@/types"
import { cleanResponse, sanitizeHeadings } from "@/lib/clean-response"
import { hasDirectUrlReference, prioritizePerplexity } from "@/lib/url-access"
import { waitForDrain } from "@/lib/drain-registry"
import {
  CANCELLED_NOTICE,
  getApiKeyPromptMessage,
  getBudgetExceededMessage,
  getEmptyReplyMessage,
  getMissingApiKeyMessage,
  getPromptTooLongMessage,
  getProviderConfigMessage,
  getTimedOutMessage,
  parse402FromResponse,
} from "@/lib/api-key-errors"
import { getClientKey, getAccessCode, isFirstRunKeyless } from "@/lib/client-api-keys"
import { authEnabled } from "@/lib/deploy-config"
import {
  canAskForVerdict,
  getAIMessageCount,
  isFailedPanelistRow,
  providersWithReplies,
} from "@/lib/vote-split"
import {
  THINK_HARD_FIRST_TEXT_MS,
  THINK_HARD_STREAM_CAP_MS,
  withFastFallback,
} from "@/lib/think-hard"
import { sanitizeSources, searchQueryFor } from "@/lib/web-sources"
import { estimateTokens } from "@/lib/estimate-tokens"
import { THREAD_LEAD, THREAD_TAIL, capImages, stripImages, threadParts } from "@/lib/image-parts"

export { canAskForVerdict, getAIMessageCount, isFailedPanelistRow, providersWithReplies }

/* ---- Constants ---- */

// 60s covers long-mode responses; Flash cut TTFT but the headroom stays as a cold-call guard.
const MODEL_TIMEOUT_MS = 60_000

const THINK_HARD_FAILED = "think_hard_failed"

const PROMPT_TOO_LONG = "prompt_too_long"

// The verdict waits at most this long past the panel for web sources.
export const SEARCH_GRACE_MS = 2_000

/* ---- Logging ---- */

function logDebate(event: string, data?: Record<string, unknown>) {
  if (process.env.NODE_ENV === "development") {
    console.log(`[debate] ${event}`, data ?? "")
  }
}

export const DISPLAY_NAMES: Record<Provider, string> = {
  gemini: "Gemini",
  perplexity: "Perplexity",
  claude: "Claude",
  gpt: "GPT",
}

const SYSTEM_DISPLAY_NAMES: Record<Locale, string> = {
  en: "System",
  ko: "시스템",
}

// Exported so ChatThread can detect the analyzing divider without hardcoding copy.
export const SYSTEM_MESSAGES = {
  round: (locale: Locale, round: number) =>
    locale === "ko" ? `라운드 ${round}` : `Round ${round}`,
  analyzing: (locale: Locale) => (locale === "ko" ? "토론 분석 중..." : "Analyzing discussion..."),
  analysisFailed: (locale: Locale) =>
    locale === "ko"
      ? "합의를 끝내지 못했어요. 새 메시지를 보내 다시 시도해 주세요."
      : "Couldn't finish the consensus this time. Send a new message to try again.",
  analysisTimeout: (locale: Locale) =>
    locale === "ko"
      ? "합의 단계가 너무 오래 걸렸어요. 다시 시도하거나 응답 길이를 Medium으로 바꿔 보세요."
      : "The consensus step took too long. Try again, or switch Response length to Medium.",
  analysisRateLimited: (locale: Locale) =>
    locale === "ko"
      ? "AI가 잠시 한도에 걸렸어요. 몇 초 기다렸다가 다시 보내 주세요."
      : "The AI hit a temporary rate limit. Wait a few seconds and send again.",
  emptyResponse: (locale: Locale, provider: Provider) => getEmptyReplyMessage(provider, locale),
  providerConfigError: (locale: Locale, provider: Provider) =>
    getProviderConfigMessage(provider, locale),
  missingApiKey: (locale: Locale, provider: Provider) => getMissingApiKeyMessage(provider, locale),
  missingConsensusKey: (locale: Locale, signedIn = false) => {
    if (authEnabled() && !signedIn) {
      return locale === "ko"
        ? "합의를 쓰려면 Google로 로그인(무료 1회)하거나 Settings에서 API 키를 추가하세요."
        : "Sign in for 1 free debate, or add an API key in Settings for the consensus."
    }
    if (signedIn) {
      return locale === "ko"
        ? "무료 토론을 다 썼어요. 합의를 쓰려면 Settings에서 API 키를 추가하세요."
        : "Free debate used. Add an API key in Settings so we can write the consensus."
    }
    return locale === "ko"
      ? "합의를 쓰려면 Settings에서 API 키를 하나 이상 추가해 주세요."
      : "Add an API key in Settings so we can write the consensus."
  },
}

/* ---- Client-side verdict validation ---- */

function isValidVerdict(v: unknown): v is VerdictResult {
  if (!v || typeof v !== "object") return false
  const obj = v as Record<string, unknown>
  return (
    typeof obj.recommendedAnswer === "string" &&
    typeof obj.voteSplit === "string" &&
    typeof obj.confidence === "number" &&
    Number.isFinite(obj.confidence) &&
    Array.isArray(obj.reasons) &&
    obj.reasons.every((r: unknown) => typeof r === "string") &&
    typeof obj.minorityView === "string" &&
    typeof obj.oppositeCase === "string"
  )
}

/* ---- Helpers (exported for testing) ---- */

export function createMessageId(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
}

export function createSystemMessage(content: string, locale: Locale): Message {
  return {
    id: createMessageId("system"),
    sender: "system",
    displayName: SYSTEM_DISPLAY_NAMES[locale],
    content,
    timestamp: new Date(),
  }
}

export function getApiMessages(messages: Message[]): Message[] {
  return messages.filter(
    (m) => m.sender !== "system" && m.sender !== "verdict" && !isFailedPanelistRow(m)
  )
}

/** Like getApiMessages but keeps verdict messages for consensus context */
export function getConsensusMessages(messages: Message[]): Message[] {
  return messages.filter((m) => m.sender !== "system" && !isFailedPanelistRow(m))
}

/** Shared consensus request. Anonymous: only keys for models in this debate (not every saved key). */
function fetchConsensus(
  messages: Message[],
  locale: Locale,
  responseLength: ResponseLength,
  isAnonymous: boolean,
  preferredProviders?: Provider[],
  thinkHard = false,
  sources: WebSource[] = []
): Promise<Response> {
  const userApiKeys: Partial<Record<Provider, string>> = {}
  if (isAnonymous) {
    // Scope to active debate models so inactive BYOK keys never leave the browser.
    // Always include the verdict writer's key even when that model is off the panel.
    const keyProviders = consensusKeyProviders(preferredProviders)
    for (const p of keyProviders) {
      const k = getClientKey(p)
      if (k) userApiKeys[p] = k
    }
  }
  const accessCode = getAccessCode()
  return fetch("/api/consensus", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      messages: stripImages(messages),
      locale,
      responseLength,
      ...(thinkHard ? { thinkHard: true } : {}),
      ...(thinkHard && sources.length ? { sources } : {}),
      ...(preferredProviders?.length ? { preferredProviders } : {}),
      ...(Object.keys(userApiKeys).length ? { userApiKeys } : {}),
      ...(accessCode ? { accessCode } : {}),
    }),
  })
}

type VerdictRequest = ReturnType<typeof fetchConsensusWithFallback>

/** Think-hard verdict; any failure retries once in fast mode so she never sees a think-hard error. */
export function fetchConsensusWithFallback(
  messages: Message[],
  locale: Locale,
  responseLength: ResponseLength,
  isAnonymous: boolean,
  preferredProviders: Provider[] | undefined,
  thinkHard: boolean,
  sources: WebSource[] = []
): Promise<{ result: Response; fellBack: boolean }> {
  return withFastFallback(
    thinkHard,
    (th) =>
      fetchConsensus(
        messages,
        locale,
        responseLength,
        isAnonymous,
        preferredProviders,
        th,
        th ? sources : []
      ),
    (res) => !res.ok
  )
}

/** Think hard web search for the verdict; any failure is an empty list, never an error. */
export async function fetchSources(
  query: string,
  isAnonymous: boolean,
  chatTokens: number
): Promise<WebSource[]> {
  try {
    const userApiKey = isAnonymous ? getClientKey("perplexity") : ""
    const accessCode = getAccessCode()
    const res = await fetch("/api/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query,
        chatTokens,
        ...(userApiKey ? { userApiKey } : {}),
        ...(accessCode ? { accessCode } : {}),
      }),
    })
    if (!res.ok) return []
    const data = (await res.json()) as { sources?: unknown }
    return sanitizeSources(data.sources)
  } catch {
    return []
  }
}

/** Starts the one search per question, think hard only; null when none should run. */
export function startVerdictSearch(
  text: string,
  thinkHard: boolean,
  panelSize: number,
  isAnonymous: boolean,
  messages: Message[]
): Promise<WebSource[]> | null {
  const query = searchQueryFor(text)
  if (!thinkHard || panelSize < 2 || !query) return null
  const chatText = threadParts(getApiMessages(messages), THREAD_LEAD, THREAD_TAIL)
    .map((part) => ("text" in part ? part.text : ""))
    .join("")
  return fetchSources(query, isAnonymous, estimateTokens(chatText))
}

/** Resolves to the sources, or [] if they are not in within graceMs. */
export function awaitSources(
  pending: Promise<WebSource[]> | null,
  graceMs = SEARCH_GRACE_MS
): Promise<WebSource[]> {
  if (!pending) return Promise.resolve([])
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    pending,
    new Promise<WebSource[]>((resolve) => {
      timer = setTimeout(() => resolve([]), graceMs)
    }),
  ]).finally(() => clearTimeout(timer))
}

/** Prefer the server's plain-language message; fall back by status. */
export async function consensusFailureMessage(res: Response, locale: Locale): Promise<string> {
  try {
    const body = (await res.json()) as { message?: unknown; error?: unknown }
    if (typeof body.message === "string" && body.message.trim()) return body.message.trim()
  } catch {
    // ignore non-JSON error bodies
  }
  if (res.status === 413) return getPromptTooLongMessage(locale)
  if (res.status === 504 || res.status === 408) return SYSTEM_MESSAGES.analysisTimeout(locale)
  if (res.status === 429) return SYSTEM_MESSAGES.analysisRateLimited(locale)
  return SYSTEM_MESSAGES.analysisFailed(locale)
}

/** First wave is parallel and blind. Extra rounds are argument passes that see prior takes. */
export function isBlindRound(roundIndex: number): boolean {
  return roundIndex === 0
}

/** Conversation for a blind wave: history through the latest user message, no sibling answers. */
export function messagesForBlindRound(messages: Message[]): Message[] {
  const api = getApiMessages(messages)
  let lastUser = -1
  for (let i = api.length - 1; i >= 0; i--) {
    if (api[i].sender === "user") {
      lastUser = i
      break
    }
  }
  if (lastUser === -1) return api
  return api.slice(0, lastUser + 1)
}

/** Consensus always needs the verdict writer. Attach that key even if it is off the panel. */
export function consensusKeyProviders(preferred?: Provider[]): Provider[] {
  if (!preferred?.length) return [...USER_API_KEY_PROVIDERS]
  if (preferred.includes("gemini")) return preferred
  return [...preferred, "gemini"]
}

/** Drop empty AI placeholders and failed rows so stop cannot treat them as answers. */
export function messagesReadyForConsensus(messages: Message[]): Message[] {
  return messages.filter(
    (m) =>
      m.sender === "user" ||
      m.sender === "system" ||
      m.sender === "verdict" ||
      !isFailedPanelistRow(m)
  )
}

export function seedPendingMessages(models: Provider[]): Message[] {
  return models.map((model) => ({
    id: createMessageId(model),
    sender: model,
    displayName: DISPLAY_NAMES[model],
    content: "",
    timestamp: new Date(),
  }))
}

/** Reads /api/chat SSE. finalContent stays null when the stream ends without a done event (cut). */
export async function readChatStream(
  body: ReadableStream<Uint8Array>,
  onContent: (content: string) => void,
  shouldCancel: () => boolean,
  onParseError?: (raw: string) => void
): Promise<{
  fullContent: string
  finalContent: string | null
  cancelled: boolean
  providerEmpty: boolean
}> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let fullContent = ""
  let finalContent: string | null = null
  let cancelled = false
  let providerEmpty = false

  while (true) {
    if (shouldCancel()) {
      cancelled = true
      await reader.cancel()
      break
    }
    const { done, value } = await reader.read()
    if (done) break

    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split("\n")
    buffer = lines.pop() ?? ""

    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed.startsWith("data:")) continue
      let data: Record<string, unknown>
      try {
        data = JSON.parse(trimmed.slice(5).trim())
      } catch {
        onParseError?.(trimmed.slice(0, 100))
        continue
      }
      if (data.error) throw new Error(String(data.error))
      if (data.done) {
        finalContent = typeof data.content === "string" ? data.content : fullContent
        if (data.empty === true) providerEmpty = true
      }
      if (data.chunk) {
        // Sanitize on the accumulated content so chunk boundaries
        // that split `#` and `# Heading` across two chunks still
        // get caught on the combined string. Idempotent.
        fullContent = sanitizeHeadings(fullContent + data.chunk)
        onContent(fullContent)
      }
    }
    // The route keeps the body open for its cost write; don't cancel, that can end the write.
    if (finalContent !== null) break
  }
  return { fullContent, finalContent, cancelled, providerEmpty }
}

/** Replaces an empty stream result with a localized fallback.
 *  cleanResponse already trims, so empty here means nothing meaningful to show. */
export function isEmptyProviderReply(rawContent: string, providerEmpty: boolean): boolean {
  return providerEmpty || !cleanResponse(rawContent)
}

export function resolveProviderContent(
  rawContent: string,
  providerEmpty: boolean,
  locale: Locale,
  provider: Provider
): string {
  if (isEmptyProviderReply(rawContent, providerEmpty)) {
    return SYSTEM_MESSAGES.emptyResponse(locale, provider)
  }
  return cleanResponse(rawContent)
}

export function isProviderConfigError(message: string): boolean {
  const lower = message.toLowerCase()
  return (
    lower.includes("vertex credentials") ||
    lower.includes("credentials json") ||
    lower.includes("expected property name") ||
    (lower.includes("json") && lower.includes("at position") && /invalid|unexpected/.test(lower))
  )
}

/** Map stream/config failures to bubble copy. Credential errors are not empty-reply. */
export function providerFailureCopy(
  errorMessage: string,
  locale: Locale,
  provider: Provider
): string {
  if (isProviderConfigError(errorMessage)) {
    return SYSTEM_MESSAGES.providerConfigError(locale, provider)
  }
  if (errorMessage === PROMPT_TOO_LONG) return getPromptTooLongMessage(locale)
  return SYSTEM_MESSAGES.emptyResponse(locale, provider)
}

/* ---- State ---- */

// Default panel order is visual only. Round 1 is parallel, so ordering no longer gates first-token latency.
const DEFAULT_MODELS: Provider[] = ["perplexity", "claude", "gpt", "gemini"]

export type State = {
  messages: Message[]
  activeModels: Provider[]
  verdict: VerdictResult | null
  isDebating: boolean
  currentRound: number
  typingModels: Provider[]
  showSummary: boolean
  threadId: string | null
}

export type Action =
  | { type: "ADD_MESSAGE"; message: Message }
  | { type: "TYPING_START"; model: Provider }
  | { type: "TYPING_STOP"; model: Provider }
  | { type: "TYPING_CLEAR" }
  | { type: "SET_DEBATING"; value: boolean }
  | { type: "SET_VERDICT"; result: VerdictResult }
  | { type: "SET_ROUND"; round: number }
  | { type: "SHOW_SUMMARY" }
  | { type: "CONTINUE_THREAD" }
  | { type: "TOGGLE_MODEL"; model: Provider }
  | { type: "SET_MODELS"; models: Provider[] }
  | { type: "SET_THREAD_ID"; id: string | null }
  | {
      type: "UPDATE_MESSAGE"
      id: string
      content: string
      failed?: boolean
      quickFallback?: boolean
    }
  | {
      type: "HYDRATE_THREAD"
      messages: Message[]
      verdict: VerdictResult | null
      showSummary: boolean
    }
  | { type: "RESET" }

function makeInitialState(models: Provider[]): State {
  return {
    messages: [],
    activeModels: models,
    verdict: null,
    isDebating: false,
    currentRound: 0,
    typingModels: [],
    showSummary: false,
    threadId: null,
  }
}

export function reducer(state: State, action: Action): State {
  switch (action.type) {
    case "ADD_MESSAGE":
      return { ...state, messages: [...state.messages, action.message] }
    case "UPDATE_MESSAGE": {
      return {
        ...state,
        messages: state.messages.map((m) =>
          m.id === action.id
            ? {
                ...m,
                content: action.content,
                ...(action.failed !== undefined ? { failed: action.failed } : {}),
                ...(action.quickFallback !== undefined
                  ? { quickFallback: action.quickFallback }
                  : {}),
              }
            : m
        ),
      }
    }
    case "TYPING_START":
      if (state.typingModels.includes(action.model)) return state
      return { ...state, typingModels: [...state.typingModels, action.model] }
    case "TYPING_STOP":
      return { ...state, typingModels: state.typingModels.filter((m) => m !== action.model) }
    case "TYPING_CLEAR":
      return { ...state, typingModels: [] }
    case "SET_DEBATING":
      return { ...state, isDebating: action.value }
    case "SET_VERDICT":
      return { ...state, verdict: action.result }
    case "SET_ROUND":
      return { ...state, currentRound: action.round }
    case "SHOW_SUMMARY":
      return { ...state, showSummary: true, isDebating: false, typingModels: [] }
    case "CONTINUE_THREAD":
      // Keep verdict in state (old verdicts live in messages stream).
      // Only clear showSummary so user can type, and reset round counter.
      return { ...state, showSummary: false, currentRound: 0 }
    case "TOGGLE_MODEL": {
      const has = state.activeModels.includes(action.model)
      // Minimum two models required for a debate
      if (has && state.activeModels.length <= 2) return state
      return {
        ...state,
        activeModels: has
          ? state.activeModels.filter((m) => m !== action.model)
          : [...state.activeModels, action.model],
      }
    }
    case "SET_MODELS":
      return { ...state, activeModels: action.models }
    case "SET_THREAD_ID":
      return { ...state, threadId: action.id }
    case "HYDRATE_THREAD":
      return {
        ...state,
        messages: action.messages,
        verdict: action.verdict,
        showSummary: action.showSummary,
        isDebating: false,
        currentRound: 0,
        typingModels: [],
      }
    case "RESET":
      return makeInitialState(state.activeModels)
    default:
      return state
  }
}

/* ---- Hook ---- */

export function useDebateEngine(config: {
  locale: Locale
  responseLength: ResponseLength
  maxRounds: number
  isAnonymous: boolean
  thinkHard: boolean
  onApiKeyRequired?: (provider: Provider) => void
}) {
  const { locale, responseLength, maxRounds, isAnonymous, thinkHard, onApiKeyRequired } = config

  const [state, dispatch] = useReducer(reducer, makeInitialState(DEFAULT_MODELS))

  // Refs for async coordination
  const stopRef = useRef(false)
  const stoppingRef = useRef(false)
  const abortControllersRef = useRef<Set<AbortController>>(new Set())
  const sessionIdRef = useRef(0)
  // Guards against a slow mid-debate confidence update clobbering the final verdict.
  const finalVerdictLandedRef = useRef(false)
  // The session whose final verdict was asked for.
  const verdictAskedRef = useRef(-1)
  const messagesRef = useRef<Message[]>([])
  const maxRoundsRef = useRef(maxRounds)
  // Read the freshest anonymous state inside async fetch closures.
  const isAnonymousRef = useRef(isAnonymous)
  // Read per request so a toggle mid-thread applies to the next call.
  const thinkHardRef = useRef(thinkHard)
  const handleSendRef = useRef<
    (text: string, target: Provider | "all", models: Provider[], images?: MessageImage[]) => void
  >(() => {})

  // Keep refs in sync with state/config
  useEffect(() => {
    messagesRef.current = state.messages
  }, [state.messages])

  useEffect(() => {
    maxRoundsRef.current = maxRounds
  }, [maxRounds])

  useEffect(() => {
    isAnonymousRef.current = isAnonymous
  }, [isAnonymous])

  useEffect(() => {
    thinkHardRef.current = thinkHard
  }, [thinkHard])

  const abortAll = useCallback(() => {
    for (const controller of abortControllersRef.current) {
      if (!controller.signal.aborted) controller.abort()
    }
    abortControllersRef.current.clear()
  }, [])

  /* ---- callModel ---- */

  const callModel = useCallback(
    async (
      provider: Provider,
      allMessages: Message[],
      sessionId: number,
      placeholder?: Message,
      phase: "opening" | "rebuttal" = "opening"
    ): Promise<Message | null> => {
      logDebate("callModel:start", { provider, sessionId, messageCount: allMessages.length, phase })
      dispatch({ type: "TYPING_START", model: provider })

      const placeholderId = placeholder?.id ?? createMessageId(provider)
      if (!placeholder) {
        const created: Message = {
          id: placeholderId,
          sender: provider,
          displayName: DISPLAY_NAMES[provider],
          content: "",
          timestamp: new Date(),
        }
        dispatch({ type: "ADD_MESSAGE", message: created })
      }
      const placeholderMessage: Message = placeholder ?? {
        id: placeholderId,
        sender: provider,
        displayName: DISPLAY_NAMES[provider],
        content: "",
        timestamp: new Date(),
      }

      const updatePlaceholder = (content: string) =>
        dispatch({ type: "UPDATE_MESSAGE", id: placeholderId, content })
      const failPlaceholder = (content: string) =>
        dispatch({ type: "UPDATE_MESSAGE", id: placeholderId, content, failed: true })
      const clearTypingIfCurrentSession = () => {
        if (sessionIdRef.current === sessionId) {
          dispatch({ type: "TYPING_STOP", model: provider })
        }
      }

      // Think-hard failures return THINK_HARD_FAILED so the seat can be retried in fast mode.
      const attempt = async (
        thinkHard: boolean
      ): Promise<Message | null | typeof THINK_HARD_FAILED> => {
        const controller = new AbortController()
        abortControllersRef.current.add(controller)
        const abort = () => {
          if (!controller.signal.aborted) controller.abort()
        }
        let timeoutId = setTimeout(
          abort,
          thinkHard ? THINK_HARD_FIRST_TEXT_MS + 5_000 : MODEL_TIMEOUT_MS
        )

        try {
          const userApiKey = isAnonymousRef.current ? getClientKey(provider) : ""
          const accessCode = getAccessCode()
          const res = await fetch("/api/chat", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              messages: capImages(getApiMessages(allMessages)),
              provider,
              locale,
              responseLength,
              phase,
              ...(thinkHard ? { thinkHard: true } : {}),
              ...(userApiKey ? { userApiKey } : {}),
              ...(accessCode ? { accessCode } : {}),
            }),
            signal: controller.signal,
          })

          // Session guard - bail if a newer debate started
          if (sessionIdRef.current !== sessionId) {
            // Release the unused stream so we don't keep the upstream connection
            // open after a newer session has taken over.
            if (!controller.signal.aborted) controller.abort()
            failPlaceholder(CANCELLED_NOTICE)
            return null
          }

          if (res.status === 402) {
            if (thinkHard) return THINK_HARD_FAILED
            const blocked = await parse402FromResponse(res)
            if (blocked?.kind === "host_budget_exceeded") {
              // Daily host budget wall, not a key problem - the key toast would mislead.
              failPlaceholder(getBudgetExceededMessage(!isAnonymousRef.current, locale))
              clearTypingIfCurrentSession()
              return null
            }
            const missingProvider = blocked?.provider ?? provider
            onApiKeyRequired?.(missingProvider)
            // A keyless first-run visitor gets a generic welcome; the panel's
            // lead provider (perplexity) is arbitrary, so don't single it out.
            failPlaceholder(
              getApiKeyPromptMessage(
                missingProvider,
                isFirstRunKeyless(isAnonymousRef.current),
                locale,
                {
                  signedIn: !isAnonymousRef.current,
                  authOn: authEnabled(),
                }
              )
            )
            clearTypingIfCurrentSession()
            return null
          }
          if (res.status === 413) throw new Error(PROMPT_TOO_LONG)
          if (!res.ok) throw new Error(`API error: ${res.status}`)
          if (!res.body) throw new Error("No response body")

          let firstText = true
          const { fullContent, finalContent, cancelled, providerEmpty } = await readChatStream(
            res.body,
            (content) => {
              if (thinkHard && firstText) {
                firstText = false
                // First text landed in time; let the answer finish under the stream cap.
                clearTimeout(timeoutId)
                timeoutId = setTimeout(abort, THINK_HARD_STREAM_CAP_MS + 5_000)
              }
              updatePlaceholder(content)
            },
            () => stopRef.current || sessionIdRef.current !== sessionId,
            (raw) => logDebate("callModel:parse-error", { provider, raw })
          )

          // If loop exited due to stop/session change, don't overwrite newer state
          if (cancelled) {
            if (isEmptyProviderReply(fullContent, false)) {
              failPlaceholder(CANCELLED_NOTICE)
            }
            clearTypingIfCurrentSession()
            return null
          }

          // No done event means the stream was cut mid-answer.
          if (thinkHard && finalContent === null) return THINK_HARD_FAILED

          const rawContent = finalContent ?? fullContent
          const cleaned = resolveProviderContent(rawContent, providerEmpty, locale, provider)
          if (isEmptyProviderReply(rawContent, providerEmpty)) {
            if (thinkHard) return THINK_HARD_FAILED
            failPlaceholder(cleaned)
            clearTypingIfCurrentSession()
            return null
          }
          logDebate("callModel:done", { provider, wordCount: cleaned.split(/\s+/).length })
          updatePlaceholder(cleaned)
          clearTypingIfCurrentSession()
          return { ...placeholderMessage, content: cleaned }
        } catch (err) {
          if (err instanceof DOMException && err.name === "AbortError") {
            // Distinguish timeout from user-initiated stop
            const wasTimeout =
              sessionIdRef.current === sessionId && !stopRef.current && !stoppingRef.current
            if (wasTimeout && thinkHard) return THINK_HARD_FAILED
            clearTypingIfCurrentSession()
            const msg = wasTimeout ? getTimedOutMessage(provider) : CANCELLED_NOTICE
            logDebate("callModel:abort", { provider, wasTimeout })
            failPlaceholder(msg)
            return null
          }
          // Covers transport errors and the route's {error} channel. Raw upstream errors are unactionable in a bubble - show a short fallback and keep detail in logDebate.
          const errorMsg = err instanceof Error ? err.message : "Unknown error"
          logDebate("callModel:error", { provider, error: errorMsg, thinkHard })
          // Fast mode sends the same text, so a refused length is final.
          if (thinkHard && errorMsg !== PROMPT_TOO_LONG) return THINK_HARD_FAILED
          clearTypingIfCurrentSession()
          failPlaceholder(providerFailureCopy(errorMsg, locale, provider))
          return null
        } finally {
          clearTimeout(timeoutId)
          abortControllersRef.current.delete(controller)
        }
      }

      const thinkHard = thinkHardRef.current
      const { result, fellBack } = await withFastFallback(
        thinkHard,
        async (th) => {
          if (thinkHard && !th) {
            logDebate("callModel:fast-fallback", { provider })
            if (stopRef.current || sessionIdRef.current !== sessionId) {
              clearTypingIfCurrentSession()
              failPlaceholder(CANCELLED_NOTICE)
              return null
            }
            // A partial think-hard answer is replaced, never appended to.
            updatePlaceholder("")
          }
          return attempt(th)
        },
        (r) => r === THINK_HARD_FAILED
      )
      if (!result || result === THINK_HARD_FAILED) return null
      if (!fellBack) return result
      dispatch({
        type: "UPDATE_MESSAGE",
        id: placeholderId,
        content: result.content,
        quickFallback: true,
      })
      return { ...result, quickFallback: true }
    },
    [locale, responseLength, onApiKeyRequired, abortAll]
  )

  /* ---- runRound ---- */

  const runRound = useCallback(
    async (
      currentMessages: Message[],
      activeModels: Provider[],
      sessionId: number,
      /** Intermediate rounds only - last round's final card owns the consensus call. */
      updateConfidence: boolean,
      roundIndex: number,
      /** Original panel so Gemini stays the verdict writer even if it empty-failed as a panelist. */
      consensusModels: Provider[]
    ): Promise<{
      msgs: Message[]
      done: boolean
      roundReplies: Message[]
      verdict?: VerdictRequest
    }> => {
      const blind = isBlindRound(roundIndex)
      const snapshot = blind
        ? messagesForBlindRound(currentMessages)
        : getApiMessages(currentMessages)
      const phase = blind ? "opening" : "rebuttal"
      const pending = seedPendingMessages(activeModels)
      for (const placeholder of pending) {
        dispatch({ type: "ADD_MESSAGE", message: placeholder })
      }

      const results = await Promise.all(
        pending.map((placeholder, index) =>
          callModel(activeModels[index], snapshot, sessionId, placeholder, phase)
        )
      )

      if (!stopRef.current && sessionIdRef.current === sessionId) {
        await Promise.all(pending.map((placeholder) => waitForDrain(placeholder.id)))
      }

      const msgs = [...currentMessages]
      const roundReplies: Message[] = []
      for (const result of results) {
        if (result) {
          msgs.push(result)
          roundReplies.push(result)
        }
      }

      if (stopRef.current || sessionIdRef.current !== sessionId) {
        return { msgs, done: true, roundReplies }
      }

      // After each intermediate round: fire-and-forget confidence update (does not block next round).
      // Under two replies there is no next round, and the final verdict covers this one.
      let verdict: VerdictRequest | undefined
      if (updateConfidence && providersWithReplies(roundReplies, activeModels).length >= 2) {
        const consensusMsgs = getConsensusMessages(messagesReadyForConsensus(msgs))
        verdict = fetchConsensusWithFallback(
          consensusMsgs,
          locale,
          responseLength,
          isAnonymousRef.current,
          consensusModels,
          // It only moves the confidence bar, so think hard leaves it to the fast writer.
          false
        )
        verdict
          .then(async ({ result: response }) => {
            if (sessionIdRef.current !== sessionId || stopRef.current) return
            // The final card may read this same response, and a body reads only once.
            const res = response.clone()
            if (res.status === 402) {
              // Budget wall stays silent here - the chat calls surface it.
              const blocked = await parse402FromResponse(res)
              if (blocked?.kind === "no_key" && blocked.provider) {
                onApiKeyRequired?.(blocked.provider)
              }
              return
            }
            if (!res.ok) return
            if (sessionIdRef.current !== sessionId) return
            const result = await res.json()
            if (sessionIdRef.current !== sessionId) return
            if (finalVerdictLandedRef.current) return
            if (isValidVerdict(result)) {
              dispatch({ type: "SET_VERDICT", result })
            }
          })
          .catch((err) => {
            logDebate("round-verdict:failed", {
              error: err instanceof Error ? err.message : String(err),
            })
          })
      }

      return { msgs, done: false, roundReplies, verdict }
    },
    [callModel, locale, responseLength, onApiKeyRequired]
  )

  /* ---- handleSendWithModels ---- */

  const handleSendWithModels = useCallback(
    async (
      text: string,
      target: Provider | "all",
      models: Provider[],
      images: MessageImage[] = []
    ) => {
      // Claim a new session - any in-flight debate with old ID will bail
      const thisSession = ++sessionIdRef.current
      try {
        const orderedModels =
          target === "all" && hasDirectUrlReference(text) ? prioritizePerplexity(models) : models

        logDebate("debate:start", {
          session: thisSession,
          models: orderedModels,
          maxRounds: maxRoundsRef.current,
        })

        // Abort any in-flight request from the previous session
        abortAll()
        dispatch({ type: "TYPING_CLEAR" })

        // Reset all coordination refs
        stopRef.current = false
        stoppingRef.current = false
        abortControllersRef.current.clear()
        finalVerdictLandedRef.current = false

        // Clear any lingering "Analyzing discussion..." dividers from a
        // prior stop-interrupted debate. If the user hit Stop mid-verdict
        // and then started a new debate, the previous analyzing divider
        // (and its skeleton card) would otherwise stay in the thread
        // animating forever underneath the new debate's content.
        for (const m of messagesRef.current) {
          if (
            m.sender === "system" &&
            (m.content === SYSTEM_MESSAGES.analyzing("en") ||
              m.content === SYSTEM_MESSAGES.analyzing("ko"))
          ) {
            dispatch({ type: "UPDATE_MESSAGE", id: m.id, content: "" })
          }
        }

        const userMsg: Message = {
          id: createMessageId("user"),
          sender: "user",
          displayName: "You",
          content: text,
          timestamp: new Date(),
          ...(images.length ? { images } : {}),
        }

        if (state.showSummary) {
          dispatch({ type: "CONTINUE_THREAD" })
        }
        dispatch({ type: "ADD_MESSAGE", message: userMsg })
        dispatch({ type: "SET_DEBATING", value: true })

        // Build messages from current ref (avoids stale closure)
        const allMessages = [...messagesRef.current, userMsg]

        if (target === "all") {
          // One search per question, beside the blind panel; the panel never sees it.
          const pendingSources = startVerdictSearch(
            text,
            thinkHardRef.current,
            orderedModels.length,
            isAnonymousRef.current,
            allMessages
          )
          let msgs = allMessages
          // Read from ref to avoid stale closure when auto-sending on mount
          const rounds = orderedModels.length >= 2 ? maxRoundsRef.current : 1
          let stoppedEarly = false

          let panel = orderedModels
          // The verdict on the answers in msgs, when one was already asked for between rounds.
          let asked: VerdictRequest | undefined
          for (let r = 0; r < rounds; r++) {
            if (stopRef.current || sessionIdRef.current !== thisSession) break
            if (r > 0 && panel.length < 2) break
            dispatch({ type: "SET_ROUND", round: r + 1 })
            // Last round skips the confidence call - the final summary card runs consensus once.
            const isLastRound = r === rounds - 1
            const result = await runRound(msgs, panel, thisSession, !isLastRound, r, orderedModels)
            // Post-await guard: bail before pushing a divider for a round that won't run.
            if (sessionIdRef.current !== thisSession) break
            if (stopRef.current || stoppingRef.current) {
              stoppedEarly = true
              msgs = result.msgs
              break
            }
            msgs = result.msgs
            panel = providersWithReplies(result.roundReplies, orderedModels)
            if (panel.length > 0) asked = result.verdict
            if (result.done) {
              stoppedEarly = true
              break
            }
            // Insert round divider between rounds (not after the last)
            if (panel.length >= 2 && r < rounds - 1) {
              const roundDivider = createSystemMessage(SYSTEM_MESSAGES.round(locale, r + 2), locale)
              dispatch({ type: "ADD_MESSAGE", message: roundDivider })
              msgs = [...msgs, roundDivider]
            }
          }

          // Session guard
          if (sessionIdRef.current !== thisSession) return

          // Final verdict - only if not stopped and not superseded
          if (
            !stoppedEarly &&
            !stopRef.current &&
            !stoppingRef.current &&
            orderedModels.length >= 2
          ) {
            const ready = messagesReadyForConsensus(msgs)
            if (canAskForVerdict(ready)) {
              const analyzingMsg = createSystemMessage(SYSTEM_MESSAGES.analyzing(locale), locale)
              dispatch({ type: "ADD_MESSAGE", message: analyzingMsg })
              msgs = [...msgs, analyzingMsg]
              verdictAskedRef.current = thisSession

              try {
                const sources = await awaitSources(pendingSources)
                const earlier = asked?.catch(() => undefined)
                // Think hard writes its own; in normal mode these answers were already asked about.
                let final = thinkHardRef.current ? undefined : await earlier
                if (!final || final.result.status >= 500) {
                  // A chat that was left while waiting has nobody to read another.
                  if (sessionIdRef.current !== thisSession) return
                  final = await fetchConsensusWithFallback(
                    getConsensusMessages(ready),
                    locale,
                    responseLength,
                    isAnonymousRef.current,
                    orderedModels,
                    thinkHardRef.current,
                    sources
                  )
                  const kept = final.result.ok ? undefined : await earlier
                  if (kept?.result.ok) final = kept
                }
                const { result: res, fellBack } = final

                // Guard: a new chat was started during the fetch
                if (stopRef.current || stoppingRef.current) {
                  logDebate("verdict:skipped-stopped", {})
                } else if (res.status === 402) {
                  if (sessionIdRef.current !== thisSession) return
                  const blocked = await parse402FromResponse(res)
                  if (blocked?.kind === "host_budget_exceeded") {
                    dispatch({
                      type: "UPDATE_MESSAGE",
                      id: analyzingMsg.id,
                      content: getBudgetExceededMessage(!isAnonymousRef.current, locale),
                    })
                  } else {
                    onApiKeyRequired?.(blocked?.provider ?? "gemini")
                    dispatch({
                      type: "UPDATE_MESSAGE",
                      id: analyzingMsg.id,
                      content: SYSTEM_MESSAGES.missingConsensusKey(locale, !isAnonymousRef.current),
                    })
                  }
                } else if (!res.ok) {
                  const failMsg = await consensusFailureMessage(res, locale)
                  logDebate("verdict:failed", { status: res.status, message: failMsg })
                  dispatch({
                    type: "UPDATE_MESSAGE",
                    id: analyzingMsg.id,
                    content: failMsg,
                  })
                } else {
                  const result = await res.json()
                  // A new chat can start while the answer downloads.
                  if (sessionIdRef.current !== thisSession) return

                  if (!isValidVerdict(result)) {
                    logDebate("verdict:invalid", { type: typeof result })
                    dispatch({
                      type: "UPDATE_MESSAGE",
                      id: analyzingMsg.id,
                      content: SYSTEM_MESSAGES.analysisFailed(locale),
                    })
                  } else {
                    dispatch({
                      type: "UPDATE_MESSAGE",
                      id: analyzingMsg.id,
                      content: "",
                    })
                    const verdictMsg: Message = {
                      id: createMessageId("verdict"),
                      sender: "verdict",
                      displayName: "Verdict",
                      content: result.recommendedAnswer,
                      timestamp: new Date(),
                      verdictData: result,
                      ...(fellBack ? { quickFallback: true } : {}),
                    }
                    finalVerdictLandedRef.current = true
                    dispatch({ type: "ADD_MESSAGE", message: verdictMsg })
                    dispatch({ type: "SET_VERDICT", result })
                    dispatch({ type: "SHOW_SUMMARY" })
                  }
                }
              } catch (err) {
                logDebate("verdict:thrown", {
                  error: err instanceof Error ? err.message : String(err),
                })
                dispatch({
                  type: "UPDATE_MESSAGE",
                  id: analyzingMsg.id,
                  content: SYSTEM_MESSAGES.analysisFailed(locale),
                })
              }
            }
          }
        } else {
          await callModel(target, allMessages, thisSession)
        }

        if (sessionIdRef.current === thisSession) {
          dispatch({ type: "SET_DEBATING", value: false })
        }
      } catch (err) {
        logDebate("debate:unhandled", {
          error: err instanceof Error ? err.message : String(err),
        })
        dispatch({ type: "SET_DEBATING", value: false })
        dispatch({ type: "TYPING_CLEAR" })
      }
    },
    [state.showSummary, callModel, runRound, locale, responseLength, onApiKeyRequired, abortAll]
  )

  // Keep ref in sync for auto-send on mount
  handleSendRef.current = handleSendWithModels

  /* ---- handleSend (public, uses current activeModels) ---- */

  const handleSend = useCallback(
    (text: string, target: Provider | "all", images?: MessageImage[]) => {
      handleSendWithModels(text, target, state.activeModels, images)
    },
    [handleSendWithModels, state.activeModels]
  )

  /* ---- handleStop ---- */

  const handleStop = useCallback(() => {
    // Guard against double-stop (double-click, repeated keybind)
    if (stoppingRef.current) return

    logDebate("debate:stop", { session: sessionIdRef.current })
    // Every answer is in and the verdict is on its way; another would cost as much and land later.
    if (verdictAskedRef.current === sessionIdRef.current) {
      dispatch({ type: "SET_DEBATING", value: false })
      return
    }
    stoppingRef.current = true
    stopRef.current = true
    abortAll()
    dispatch({ type: "TYPING_CLEAR" })
    dispatch({ type: "SET_DEBATING", value: false })

    // Capture session at stop time - if a new debate starts before
    // the consensus fetch resolves, we discard the stale result.
    const stoppedSession = sessionIdRef.current

    // Fetch consensus on what we have so far
    const currentMessages = messagesReadyForConsensus(messagesRef.current)
    if (canAskForVerdict(currentMessages)) {
      // Reuse existing "Analyzing..." divider if the normal flow already created one
      const existingAnalyzing = currentMessages.find(
        (m) => m.sender === "system" && m.content === SYSTEM_MESSAGES.analyzing(locale)
      )
      const analyzingMsg =
        existingAnalyzing ?? createSystemMessage(SYSTEM_MESSAGES.analyzing(locale), locale)
      if (!existingAnalyzing) {
        dispatch({ type: "ADD_MESSAGE", message: analyzingMsg })
      }

      let fellBack = false
      fetchConsensusWithFallback(
        getConsensusMessages(currentMessages),
        locale,
        responseLength,
        isAnonymousRef.current,
        state.activeModels,
        thinkHardRef.current
      )
        .then(async ({ result: res, fellBack: quick }) => {
          fellBack = quick
          if (res.status === 402) {
            if (sessionIdRef.current !== stoppedSession) return null
            const blocked = await parse402FromResponse(res)
            if (blocked?.kind === "host_budget_exceeded") {
              dispatch({
                type: "UPDATE_MESSAGE",
                id: analyzingMsg.id,
                content: getBudgetExceededMessage(!isAnonymousRef.current, locale),
              })
              return null
            }
            onApiKeyRequired?.(blocked?.provider ?? "gemini")
            dispatch({
              type: "UPDATE_MESSAGE",
              id: analyzingMsg.id,
              content: SYSTEM_MESSAGES.missingConsensusKey(locale, !isAnonymousRef.current),
            })
            return null
          }
          if (!res.ok) {
            const failMsg = await consensusFailureMessage(res, locale)
            dispatch({
              type: "UPDATE_MESSAGE",
              id: analyzingMsg.id,
              content: failMsg,
            })
            return null
          }
          return res.json()
        })
        .then((result: unknown) => {
          if (result === null || result === undefined) return
          if (sessionIdRef.current !== stoppedSession) return
          if (!isValidVerdict(result)) {
            logDebate("stop-verdict:invalid", {})
            dispatch({
              type: "UPDATE_MESSAGE",
              id: analyzingMsg.id,
              content: SYSTEM_MESSAGES.analysisFailed(locale),
            })
            return
          }
          dispatch({
            type: "UPDATE_MESSAGE",
            id: analyzingMsg.id,
            content: "",
          })
          const verdictMsg: Message = {
            id: createMessageId("verdict"),
            sender: "verdict",
            displayName: "Verdict",
            content: result.recommendedAnswer,
            timestamp: new Date(),
            verdictData: result,
            ...(fellBack ? { quickFallback: true } : {}),
          }
          finalVerdictLandedRef.current = true
          dispatch({ type: "ADD_MESSAGE", message: verdictMsg })
          dispatch({ type: "SET_VERDICT", result })
          dispatch({ type: "SHOW_SUMMARY" })
        })
        .catch((err) => {
          logDebate("stop-verdict:failed", {
            error: err instanceof Error ? err.message : String(err),
          })
          dispatch({
            type: "UPDATE_MESSAGE",
            id: analyzingMsg.id,
            content: SYSTEM_MESSAGES.analysisFailed(locale),
          })
        })
    }
  }, [locale, responseLength, onApiKeyRequired, state.activeModels, abortAll])

  /* ---- handleReset ---- */

  const handleReset = useCallback(() => {
    stopRef.current = true
    stoppingRef.current = true
    abortAll()
    sessionIdRef.current++
    dispatch({ type: "RESET" })
  }, [abortAll])

  return {
    state,
    dispatch,
    handleSend,
    handleStop,
    handleReset,
    handleSendRef,
  }
}
