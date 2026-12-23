import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { Message, Provider } from "@/types"

vi.mock("@/lib/vertex-config", () => ({
  getVertexConfig: () => ({ projectId: "test" }),
  hasRealVertexProject: () => true,
}))

import { NextRequest } from "next/server"
import { POST as chatPOST } from "@/app/api/chat/route"
import { POST as consensusPOST } from "@/app/api/consensus/route"
import { hostModel } from "@/lib/host-credentials"
import { estimateHostCallCents } from "@/lib/host-spend"
import { MODEL_PRICES } from "@/lib/model-prices"

const messages: Message[] = [
  { id: "u1", sender: "user", displayName: "You", content: "A or B?", timestamp: new Date(0) },
  { id: "c1", sender: "claude", displayName: "Claude", content: "A.", timestamp: new Date(0) },
  { id: "g1", sender: "gemini", displayName: "Gemini", content: "A.", timestamp: new Date(0) },
]

const providers: Provider[] = ["gemini", "claude", "gpt", "perplexity"]
let sent: string[]
let timers: number[]

const post = (path: string, body: object) =>
  new NextRequest(`http://localhost${path}`, {
    method: "POST",
    body: JSON.stringify({ messages, ...body }),
  })

/** The request as sent, prompts and the verdict schema aside. */
const settings = (url: string, body: string) => {
  const kept = JSON.stringify(JSON.parse(body), (key, value) =>
    ["messages", "contents", "system", "systemInstruction", "responseSchema"].includes(key)
      ? undefined
      : value
  )
  return `${new URL(url).pathname.split("/").pop()} ${kept}`
}

beforeEach(() => {
  for (const name of ["GEMINI", "ANTHROPIC", "OPENAI", "PERPLEXITY"]) {
    vi.stubEnv(`${name}_API_KEY`, "host-key")
  }
  vi.stubEnv("REQUIRE_USER_API_KEYS", "")
  vi.stubEnv("DATABASE_URL", "")
  vi.spyOn(console, "log").mockImplementation(() => {})
  // A still clock, so the time left on each limit is a whole number.
  vi.useFakeTimers({ toFake: ["Date"] })
  sent = []
  timers = []
  const realSetTimeout = globalThis.setTimeout
  vi.stubGlobal("setTimeout", (fn: () => void, ms?: number) => {
    if (ms && ms >= 1_000) timers.push(ms)
    return realSetTimeout(fn, ms)
  })
  vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit) => {
    sent.push(settings(String(url), String(init.body)))
    const reply = {
      candidates: [{ content: { parts: [{ text: '{"recommendedAnswer":"A."}' }] } }],
    }
    return String(url).includes(":generateContent")
      ? Response.json(reply)
      : new Response(`data: ${JSON.stringify(reply)}\n\n`, {
          headers: { "Content-Type": "text/event-stream" },
        })
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const LOW = '"thinkingConfig":{"thinkingLevel":"LOW"}'
const HAIKU =
  '"model":"claude-haiku-5-5","thinking":{"type":"disabled"},"output_config":{"effort":"low"}'
const LUNA = '"model":"gpt-6-luna","reasoning_effort":"none"'

it.each<[Provider, string, number[]]>([
  [
    "gemini",
    `gemini-helium:streamGenerateContent {"generationConfig":{"maxOutputTokens":10240,${LOW}}}`,
    [8_000, 2_000],
  ],
  ["claude", `messages {${HAIKU},"max_tokens":2048,"stream":true}`, [600_000, 2_000]],
  [
    "gpt",
    `completions {${LUNA},"max_completion_tokens":2048,"stream":true,"stream_options":{"include_usage":true}}`,
    [600_000, 2_000],
  ],
  ["perplexity", 'completions {"model":"sonar-pro","max_tokens":2048,"stream":true}', [2_000]],
])("a normal %s answer keeps its request and timers", async (provider, request, limits) => {
  await (await chatPOST(post("/api/chat", { provider }))).text()
  expect(sent).toEqual([request])
  expect(timers).toEqual(limits)
})

it("a normal verdict keeps its order, requests and timers", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {})
  await consensusPOST(post("/api/consensus", {}))
  expect(sent).toEqual([
    `gemini-helium:generateContent {"generationConfig":{"responseMimeType":"application/json",${LOW}}}`,
    `messages {${HAIKU},"max_tokens":4096}`,
    `completions {${LUNA},"max_completion_tokens":4096,"response_format":{"type":"json_object"}}`,
    'completions {"model":"sonar-pro","max_tokens":4096,"stream":false}',
  ])
  expect(timers).toEqual([20_000, 12_000, 27_000, 600_000, 27_000, 600_000, 27_000])
})

it("normal models keep their reserve and their price", () => {
  const rows = providers.map((p) => {
    const { input, output, cacheRead, request } = MODEL_PRICES[hostModel(p)]
    return [hostModel(p), estimateHostCallCents(p), input, output, cacheRead ?? request]
  })
  expect(rows).toEqual([
    ["gemini-helium", 3, 1.5, 7.5, 0.075],
    ["claude-haiku-5-5", 10, 0.1, 0.5, 0.01],
    ["gpt-6-luna", 8, 0.1, 0.5, 0.01],
    ["sonar-pro", 6, 3, 15, 0.006],
  ])
})
