import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ModelUsage } from "@/lib/host-cost"
import {
  THINK_HARD_EXTRA_TOKENS,
  THINK_HARD_FIRST_TEXT_MS,
  THINK_HARD_VERDICT_MS,
} from "@/lib/think-hard"
import type { Message } from "@/types"

const streamMock = vi.hoisted(() => vi.fn())
const contentMock = vi.hoisted(() => vi.fn())
const claudeVerdictMock = vi.hoisted(() => vi.fn())
const candidatesMock = vi.hoisted(() => vi.fn())
const logUsageMock = vi.hoisted(() => vi.fn())
const reserveMock = vi.hoisted(() => vi.fn())

vi.mock("@google-cloud/vertexai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@google-cloud/vertexai")>()),
  VertexAI: class {
    getGenerativeModel({ model }: { model: string }) {
      return {
        generateContentStream: (req: unknown) => streamMock(model, req),
        generateContent: (req: unknown) => contentMock(model, req),
      }
    }
  },
}))
vi.mock("@/lib/vertex-config", () => ({
  getVertexConfig: () => ({ projectId: "test" }),
  hasRealVertexProject: () => Boolean(process.env.VERTEX_PROJECT_ID),
}))
vi.mock("@/lib/google-credentials", () => ({
  loadGoogleApplicationCredentialsJson: () => undefined,
}))
vi.mock("@/lib/host-spend", () => ({
  MAX_HOST_PROMPT_TOKENS: 200_000,
  estimateHostCallCents: () => 1,
  releaseHostSpend: vi.fn(),
  tryReserveHostSpend: reserveMock,
}))
vi.mock("@/lib/host-cost", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/host-cost")>()),
  logHostUsage: logUsageMock,
}))
vi.mock("@/lib/providers/claude", () => ({
  streamClaude: vi.fn(),
  generateClaudeVerdict: claudeVerdictMock,
}))
vi.mock("@/lib/providers/gpt", () => ({ streamGPT: vi.fn(), generateGptVerdict: vi.fn() }))
vi.mock("@/lib/providers/perplexity", () => ({
  streamPerplexity: vi.fn(),
  generatePerplexityVerdict: vi.fn(),
}))
vi.mock("@/lib/server-provider-keys", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server-provider-keys")>()),
  resolveUserProviderApiKey: async () => ({}),
}))
vi.mock("@/lib/consensus-resolve", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/consensus-resolve")>()),
  resolveConsensusCandidates: candidatesMock,
}))

import { NextRequest } from "next/server"

// Fresh modules per test so one test's 3.8 cooldown never leaks into the next.
let GEMINI_FIRST_TEXT_MS: number
let streamGemini: typeof import("@/lib/providers/gemini").streamGemini
let chatPOST: typeof import("@/app/api/chat/route").POST
let consensusPOST: typeof import("@/app/api/consensus/route").POST
let ocrPOST: typeof import("@/app/api/ocr/route").POST

const messages: Message[] = [
  { id: "u1", sender: "user", displayName: "You", content: "E11.9?", timestamp: new Date(0) },
  { id: "c1", sender: "claude", displayName: "Claude", content: "E11.65.", timestamp: new Date(0) },
  { id: "g1", sender: "gemini", displayName: "Gemini", content: "E11.65.", timestamp: new Date(0) },
]

const verdict = JSON.stringify({
  recommendedAnswer: "Code E11.65.",
  voteSplit: "2/2 unanimous",
  confidence: 90,
  reasons: ["Documented hyperglycemia"],
  minorityView: "E11.9.",
  oppositeCase: "No hyperglycemia.",
})

const rateLimited = () =>
  Promise.reject(new Error("[VertexAI.ClientError]: got status: 429 RESOURCE_EXHAUSTED"))
const never = () => new Promise(() => {})

function streamOf(text: string) {
  return {
    stream: (async function* () {
      yield { candidates: [{ content: { parts: [{ text }] } }] }
    })(),
  }
}

function contentOf(text: string) {
  return { response: { candidates: [{ content: { parts: [{ text }] } }] } }
}

async function drain(gen: AsyncGenerator<string>): Promise<string> {
  let out = ""
  for await (const chunk of gen) out += chunk
  return out
}

function post(body: unknown, path = "/api/consensus") {
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
}

beforeEach(async () => {
  vi.resetModules()
  ;({ GEMINI_FIRST_TEXT_MS, streamGemini } = await import("@/lib/providers/gemini"))
  ;({ POST: chatPOST } = await import("@/app/api/chat/route"))
  ;({ POST: consensusPOST } = await import("@/app/api/consensus/route"))
  ;({ POST: ocrPOST } = await import("@/app/api/ocr/route"))
  vi.stubEnv("GEMINI_API_KEY", "")
  vi.spyOn(console, "warn").mockImplementation(() => {})
  vi.spyOn(console, "error").mockImplementation(() => {})
  streamMock.mockReset()
  contentMock.mockReset()
  claudeVerdictMock.mockReset()
  logUsageMock.mockReset()
  reserveMock.mockReset().mockResolvedValue({ ok: true, cents: 1, day: "2026-10-21" })
  candidatesMock.mockReset().mockResolvedValue({
    candidates: [{ provider: "gemini" }, { provider: "claude" }],
    lookupFailed: false,
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe("Gemini panelist fallback", () => {
  it("a healthy 3.8 reply never touches the fallback model", async () => {
    streamMock.mockImplementation(async () => streamOf("Ok."))
    expect(await drain(streamGemini("sys", messages))).toBe("Ok.")
    expect(streamMock.mock.calls.map((c) => c[0])).toEqual(["gemini-3.8-flash"])
  })

  it("a 3.8 rate limit is answered by 3.5 Flash-Lite with thinking off", async () => {
    streamMock.mockImplementation((model: string) =>
      model === "gemini-3.8-flash" ? rateLimited() : Promise.resolve(streamOf("Fallback."))
    )
    expect(await drain(streamGemini("sys", messages))).toBe("Fallback.")
    const [, fallback] = streamMock.mock.calls
    expect(fallback[0]).toBe("gemini-3.5-flash-lite")
    expect(fallback[1].generationConfig.thinkingConfig).toEqual({ thinkingBudget: 0 })
  })

  it("a 3.8 stall past the first-text deadline is answered by 3.5 Flash-Lite", async () => {
    vi.useFakeTimers()
    streamMock.mockImplementation((model: string) =>
      model === "gemini-3.8-flash" ? never() : Promise.resolve(streamOf("Fallback."))
    )
    const pending = drain(streamGemini("sys", messages))
    await vi.advanceTimersByTimeAsync(GEMINI_FIRST_TEXT_MS)
    expect(await pending).toBe("Fallback.")
  })

  it("an empty 3.8 reply is redone on 3.5 Flash-Lite, think hard on a token budget", async () => {
    streamMock.mockImplementation(async (model: string) =>
      model === "gemini-3.8-flash" ? streamOf("") : streamOf("Fallback.")
    )
    expect(await drain(streamGemini("sys", messages, undefined, 2048, undefined, true))).toBe(
      "Fallback."
    )
    expect(streamMock.mock.calls[1][1].generationConfig.thinkingConfig).toEqual({
      thinkingBudget: 1024,
    })
  })

  it("after a 3.8 failure the next seat goes straight to 3.5 Flash-Lite", async () => {
    streamMock.mockImplementation((model: string) =>
      model === "gemini-3.8-flash" ? rateLimited() : Promise.resolve(streamOf("Fallback."))
    )
    await drain(streamGemini("sys", messages))
    streamMock.mockClear()
    expect(await drain(streamGemini("sys", messages))).toBe("Fallback.")
    expect(streamMock.mock.calls.map((c) => c[0])).toEqual(["gemini-3.5-flash-lite"])
  })

  it("fallback usage is priced on the model that answered", async () => {
    streamMock.mockImplementation((model: string) =>
      model === "gemini-3.8-flash" ? rateLimited() : Promise.resolve(streamOf("Fallback."))
    )
    let last: ModelUsage | undefined
    await drain(streamGemini("sys", messages, undefined, 1024, undefined, false, (u) => (last = u)))
    expect(last?.model).toBe("gemini-3.5-flash-lite")
  })
})

describe("Gemini verdict fallback", () => {
  it("a 3.8 rate limit is answered by 3.5 Flash-Lite before Claude", async () => {
    contentMock.mockImplementation((model: string) =>
      model === "gemini-3.8-flash" ? rateLimited() : Promise.resolve(contentOf(verdict))
    )
    const res = await consensusPOST(post({ messages }))
    expect(res.status).toBe(200)
    expect(contentMock.mock.calls.map((c) => c[0])).toEqual([
      "gemini-3.8-flash",
      "gemini-3.5-flash-lite",
    ])
    expect(claudeVerdictMock).not.toHaveBeenCalled()
  })

  it("a follow-up verdict with both Gemini models stalled still reaches Claude in time", async () => {
    vi.useFakeTimers()
    contentMock.mockImplementation(never)
    claudeVerdictMock.mockResolvedValue(verdict)
    const followUp = [
      ...messages,
      {
        id: "v1",
        sender: "verdict",
        displayName: "Verdict",
        content: "E11.65",
        timestamp: new Date(0),
      },
    ] as Message[]
    const pending = consensusPOST(post({ messages: followUp }))
    await vi.advanceTimersByTimeAsync(27_000)
    const res = await pending
    expect(res.status).toBe(200)
    expect(claudeVerdictMock).toHaveBeenCalled()
  })
})

describe("Gemini OCR", () => {
  const ocr = (body: Record<string, unknown> = {}) =>
    ocrPOST(post({ images: ["aGVsbG8="], ...body }, "/api/ocr"))
  const sentMime = () => contentMock.mock.calls[0][1].contents[0].parts[2].inlineData.mimeType

  it("defaults to png so PDF pages are sent as before", async () => {
    contentMock.mockResolvedValue(contentOf("처방전"))
    const res = await ocr()
    await expect(res.json()).resolves.toEqual({ text: "처방전" })
    expect(sentMime()).toBe("image/png")
  })

  it("passes an allowed image type through to Gemini", async () => {
    contentMock.mockResolvedValue(contentOf("처방전"))
    expect((await ocr({ mimeType: "image/jpeg" })).status).toBe(200)
    expect(sentMime()).toBe("image/jpeg")
  })

  it.each(["image/gif", "application/pdf", 42])("rejects mime type %s", async (mimeType) => {
    const res = await ocr({ mimeType })
    expect(res.status).toBe(400)
    expect(contentMock).not.toHaveBeenCalled()
  })

  it("a 3.8 rate limit is read by 3.5 Flash-Lite and logged on Flash-Lite", async () => {
    contentMock.mockImplementation((model: string) =>
      model === "gemini-3.8-flash"
        ? rateLimited()
        : Promise.resolve({
            response: {
              ...contentOf("처방전").response,
              usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 100 },
            },
          })
    )
    const res = await ocr()
    await expect(res.json()).resolves.toEqual({ text: "처방전" })
    expect(contentMock.mock.calls.map((c) => c[0])).toEqual([
      "gemini-3.8-flash",
      "gemini-3.5-flash-lite",
    ])
    expect(logUsageMock).toHaveBeenCalledWith(
      "gemini",
      expect.objectContaining({ model: "gemini-3.5-flash-lite" })
    )
  })

  it("a 3.8 stall is read by 3.5 Flash-Lite well inside CloudFront's 30s", async () => {
    vi.useFakeTimers()
    contentMock.mockImplementation((model: string) =>
      model === "gemini-3.8-flash" ? never() : Promise.resolve(contentOf("처방전"))
    )
    const pending = ocr()
    await vi.advanceTimersByTimeAsync(15_000)
    const res = await pending
    await expect(res.json()).resolves.toEqual({ text: "처방전" })
  })
})

describe("Gemini Helium on the host key", () => {
  const fetchMock = vi.fn()
  const heliumReply = (text: string) => async (url: string) => {
    const reply = {
      candidates: [{ content: { parts: [{ text }] } }],
      usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 100 },
    }
    return new Response(
      url.includes("streamGenerateContent")
        ? `data: ${JSON.stringify(reply)}\n\n`
        : JSON.stringify(reply)
    )
  }
  const sent = () =>
    fetchMock.mock.calls.map(([url, init]) => ({
      url: String(url),
      config: JSON.parse(init.body).generationConfig,
    }))
  const failures: [string, () => Promise<Response>][] = [
    ["an error", async () => new Response("{}", { status: 429 })],
    ["an empty reply", () => heliumReply("")("streamGenerateContent")],
  ]

  beforeEach(() => {
    vi.stubEnv("GEMINI_API_KEY", "host-key")
    vi.stubEnv("VERTEX_PROJECT_ID", "test")
    vi.stubGlobal("fetch", fetchMock)
    fetchMock.mockReset().mockImplementation(heliumReply("Helium."))
    streamMock.mockImplementation(async () => streamOf("Fallback."))
    contentMock.mockImplementation(async () => contentOf(verdict))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("answers on Helium at LOW, and think hard on Neon at HIGH", async () => {
    let last: ModelUsage | undefined
    const seat = (maxTokens: number, thinkHard: boolean) =>
      drain(
        streamGemini("sys", messages, undefined, maxTokens, undefined, thinkHard, (u) => (last = u))
      )
    expect(await seat(2048, false)).toBe("Helium.")
    expect(last?.model).toBe("gemini-helium")
    expect(await seat(2048 + THINK_HARD_EXTRA_TOKENS, true)).toBe("Helium.")
    expect(last?.model).toBe("gemini-4-neon")
    const [normal, hard] = sent()
    expect(normal.url).toContain("/gemini-helium:streamGenerateContent?key=host-key")
    expect(normal.config).toEqual({
      maxOutputTokens: 2048 + THINK_HARD_EXTRA_TOKENS,
      thinkingConfig: { thinkingLevel: "LOW" },
    })
    expect(hard.url).toContain("/gemini-4-neon:streamGenerateContent?key=host-key")
    expect(hard.config).toEqual({
      maxOutputTokens: 2048 + THINK_HARD_EXTRA_TOKENS,
      thinkingConfig: { thinkingLevel: "HIGH" },
    })
    expect(streamMock).not.toHaveBeenCalled()
  })

  describe("think hard on Neon", () => {
    const seat = async (thinkHard: boolean, asked = messages) => {
      const body = { messages: asked, provider: "gemini", thinkHard }
      return (await chatPOST(post(body, "/api/chat"))).text()
    }

    it("gets the whole think hard wait, then stops and leaves Helium to the retry", async () => {
      vi.useFakeTimers()
      fetchMock.mockImplementationOnce(never)
      const pending = seat(true)
      await vi.advanceTimersByTimeAsync(THINK_HARD_FIRST_TEXT_MS - 1)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(await pending).toContain("think_hard_timeout")
      expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true)

      expect(await seat(false)).toContain("Helium.")
      expect(sent().map((s) => /models\/([^:]+)/.exec(s.url)?.[1])).toEqual([
        "gemini-4-neon",
        "gemini-helium",
      ])
      expect(streamMock).not.toHaveBeenCalled()
    })

    it("a failure with a picture leaves the picture to the retry", async () => {
      fetchMock.mockImplementationOnce(async () => new Response("{}", { status: 429 }))
      const images = [{ name: "note.jpg", data: "aGVsbG8=" }]
      const withPicture = [{ ...messages[0], images }]
      expect(await seat(true, withPicture)).toContain('"error"')
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(await seat(false, withPicture)).toContain("Helium.")
      expect(fetchMock.mock.calls[1][1].body).toContain("aGVsbG8=")
    })
  })

  it.each(failures)("%s is answered by the Vertex backup", async (_name, fail) => {
    fetchMock.mockImplementation(fail)
    expect(await drain(streamGemini("sys", messages))).toBe("Fallback.")
    expect(streamMock.mock.calls.map((c) => c[0])).toEqual(["gemini-3.5-flash-lite"])
  })

  it("a missed limit goes to the backup", async () => {
    vi.useFakeTimers()
    fetchMock.mockImplementation(never)
    const pending = drain(streamGemini("sys", messages))
    await vi.advanceTimersByTimeAsync(GEMINI_FIRST_TEXT_MS)
    expect(await pending).toBe("Fallback.")
    expect(streamMock.mock.calls.map((c) => c[0])).toEqual(["gemini-3.5-flash-lite"])
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true)
  })

  it("a cancelled question still cancels Helium, and a healthy reply is left alone", async () => {
    const caller = new AbortController()
    expect(await drain(streamGemini("sys", messages, caller.signal))).toBe("Helium.")
    const { signal } = fetchMock.mock.calls[0][1]
    expect(signal.aborted).toBe(false)
    caller.abort()
    expect(signal.aborted).toBe(true)
  })

  it("skips Helium for 2 minutes after a failure, then tries it again", async () => {
    vi.useFakeTimers()
    fetchMock.mockImplementationOnce(async () => new Response("{}", { status: 429 }))
    await drain(streamGemini("sys", messages))
    expect(await drain(streamGemini("sys", messages))).toBe("Fallback.")
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(await drain(streamGemini("sys", messages))).toBe("Helium.")
  })

  it.each([false, true])("the verdict runs at LOW (think hard %s)", async (thinkHard) => {
    fetchMock.mockImplementation(heliumReply(verdict))
    const res = await consensusPOST(post({ messages, thinkHard }))
    expect(res.status).toBe(200)
    expect(sent()).toHaveLength(1)
    expect(sent()[0].url).toContain("/gemini-helium:generateContent?key=host-key")
    expect(sent()[0].config.thinkingConfig).toEqual({ thinkingLevel: "LOW" })
    expect(contentMock).not.toHaveBeenCalled()
    expect(logUsageMock).toHaveBeenCalledWith(
      "gemini",
      expect.objectContaining({ model: "gemini-helium" })
    )
  })

  describe("the think hard verdict on Opus", () => {
    const ask = (thinkHard = true) => consensusPOST(post({ messages, thinkHard }))

    beforeEach(() => {
      claudeVerdictMock.mockResolvedValue(verdict)
      fetchMock.mockImplementation(heliumReply(verdict))
    })

    it("is asked first, and a normal verdict stays on Helium", async () => {
      expect((await ask()).status).toBe(200)
      expect(claudeVerdictMock).toHaveBeenCalledTimes(1)
      expect(claudeVerdictMock.mock.calls[0][0]).toMatchObject({ thinkHard: true })
      expect(fetchMock).not.toHaveBeenCalled()
      expect((await ask(false)).status).toBe(200)
      expect(claudeVerdictMock).toHaveBeenCalledTimes(1)
      expect(sent()[0].url).toContain("/gemini-helium:generateContent")
    })

    it("falls to Helium when Opus fails", async () => {
      claudeVerdictMock.mockRejectedValue(new Error("529 overloaded"))
      expect((await ask()).status).toBe(200)
      expect(claudeVerdictMock).toHaveBeenCalledTimes(1)
      expect(sent().map((s) => s.config.thinkingConfig)).toEqual([{ thinkingLevel: "LOW" }])
    })

    it("falls to Helium when Opus stalls, and stops Opus", async () => {
      vi.useFakeTimers()
      claudeVerdictMock.mockImplementation(never)
      const helium = heliumReply(verdict)
      fetchMock.mockImplementation(async (url: string) => {
        await new Promise((r) => setTimeout(r, 9_000))
        return helium(url)
      })
      const pending = ask()
      await vi.advanceTimersByTimeAsync(THINK_HARD_VERDICT_MS)
      expect((await pending).status).toBe(200)
      expect(claudeVerdictMock.mock.calls[0][0].signal.aborted).toBe(true)
    })

    it("pays for no other AI once the time is used up", async () => {
      vi.useFakeTimers()
      const candidates = ["gemini", "claude", "gpt", "perplexity"].map((provider) => ({ provider }))
      candidatesMock.mockResolvedValue({ candidates, lookupFailed: false })
      claudeVerdictMock.mockImplementation(never)
      fetchMock.mockImplementation(never)
      contentMock.mockImplementation(never)
      const pending = ask()
      await vi.advanceTimersByTimeAsync(THINK_HARD_VERDICT_MS)
      expect((await pending).status).toBe(500)
      expect(claudeVerdictMock).toHaveBeenCalledTimes(1)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(reserveMock).toHaveBeenCalledTimes(2)
    })

    it.each(["gemini", "claude"] as const)("a visitor's %s key keeps its order", async (own) => {
      const candidates = [{ provider: "gemini" }, { provider: "claude" }].map((c) =>
        c.provider === own ? { ...c, apiKey: "visitor-key" } : c
      )
      candidatesMock.mockResolvedValue({ candidates, lookupFailed: false })
      expect((await ask()).status).toBe(200)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(claudeVerdictMock).not.toHaveBeenCalled()

      fetchMock.mockImplementation(async () => new Response("{}", { status: 429 }))
      contentMock.mockRejectedValue(new Error("429"))
      expect((await ask()).status).toBe(200)
      expect(claudeVerdictMock.mock.calls[0][0].thinkHard).toBe(false)
    })
  })

  it.each([...failures.slice(0, 1), ["an empty reply", () => heliumReply("")("")] as const])(
    "%s to the verdict is answered by the Vertex backup before Claude",
    async (_name, fail) => {
      fetchMock.mockImplementation(fail)
      const res = await consensusPOST(post({ messages }))
      expect(res.status).toBe(200)
      expect(contentMock.mock.calls.map((c) => c[0])).toEqual(["gemini-3.5-flash-lite"])
      expect(claudeVerdictMock).not.toHaveBeenCalled()
    }
  )

  it("a stalled verdict is answered by the Vertex backup at 12s", async () => {
    vi.useFakeTimers()
    fetchMock.mockImplementation(never)
    const pending = consensusPOST(post({ messages }))
    await vi.advanceTimersByTimeAsync(12_000)
    expect((await pending).status).toBe(200)
    expect(contentMock.mock.calls.map((c) => c[0])).toEqual(["gemini-3.5-flash-lite"])
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true)
  })

  it("a visitor's own key keeps 3.8 with thinking off and never reaches the backup", async () => {
    fetchMock.mockImplementation(heliumReply("Mine."))
    expect(await drain(streamGemini("sys", messages, undefined, 2048, "visitor-key"))).toBe("Mine.")
    fetchMock.mockImplementation(heliumReply(verdict))
    candidatesMock.mockResolvedValue({
      candidates: [{ provider: "gemini", apiKey: "visitor-key" }],
      lookupFailed: false,
    })
    expect((await consensusPOST(post({ messages }))).status).toBe(200)
    expect(sent().map((s) => s.url)).toEqual([
      expect.stringContaining("/gemini-3.8-flash:streamGenerateContent?key=visitor-key"),
      expect.stringContaining("/gemini-3.8-flash:generateContent?key=visitor-key"),
    ])
    expect(sent()[0].config).toEqual({
      maxOutputTokens: 2048,
      thinkingConfig: { thinkingBudget: 0 },
    })
    expect(sent()[1].config.thinkingConfig).toEqual({ thinkingBudget: 0 })
    expect(streamMock).not.toHaveBeenCalled()
    expect(contentMock).not.toHaveBeenCalled()
  })

  it("without Vertex there is no backup, so a failure never makes it skip Helium", async () => {
    vi.stubEnv("VERTEX_PROJECT_ID", "")
    const failOnce = async () => new Response("{}", { status: 429 })
    fetchMock.mockImplementationOnce(failOnce)
    await expect(drain(streamGemini("sys", messages))).rejects.toThrow("429")
    expect(await drain(streamGemini("sys", messages))).toBe("Helium.")

    claudeVerdictMock.mockResolvedValue(verdict)
    fetchMock.mockImplementation(heliumReply(verdict)).mockImplementationOnce(failOnce)
    expect((await consensusPOST(post({ messages }))).status).toBe(200)
    expect(claudeVerdictMock).toHaveBeenCalledTimes(1)
    expect((await consensusPOST(post({ messages }))).status).toBe(200)
    expect(claudeVerdictMock).toHaveBeenCalledTimes(1)
    expect(streamMock).not.toHaveBeenCalled()
    expect(contentMock).not.toHaveBeenCalled()
  })

  it("picture reading stays on 3.8 on Vertex, even while Helium is being skipped", async () => {
    fetchMock.mockImplementation(async () => new Response("{}", { status: 429 }))
    await drain(streamGemini("sys", messages))
    fetchMock.mockClear()
    contentMock.mockResolvedValue(contentOf("처방전"))
    const res = await ocrPOST(post({ images: ["aGVsbG8="] }, "/api/ocr"))
    await expect(res.json()).resolves.toEqual({ text: "처방전" })
    expect(contentMock.mock.calls.map((c) => c[0])).toEqual(["gemini-3.8-flash"])
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
