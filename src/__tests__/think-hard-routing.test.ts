import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Message } from "@/types"

const anthropicCreateMock = vi.hoisted(() => vi.fn())
const openaiCreateMock = vi.hoisted(() => vi.fn())

vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = { create: anthropicCreateMock }
  },
}))
vi.mock("openai", () => ({
  default: class {
    chat = { completions: { create: openaiCreateMock } }
  },
}))

import { MODEL_PRICES } from "@/lib/model-prices"
import { streamClaude, claudeModelParams, generateClaudeVerdict } from "@/lib/providers/claude"
import { streamGPT, gptModelParams, generateGptVerdict } from "@/lib/providers/gpt"
import { streamPerplexity, generatePerplexityVerdict } from "@/lib/providers/perplexity"
import {
  GEMINI_MODEL,
  GEMINI_NO_THINKING,
  geminiAnswerText,
  geminiThinking,
  streamGemini,
  withGeminiFallback,
} from "@/lib/providers/gemini"
import { fetchConsensusWithFallback, readChatStream } from "@/hooks/useDebateEngine"
import { withFastFallback } from "@/lib/think-hard"

const messages: Message[] = [
  {
    id: "u1",
    sender: "user",
    displayName: "You",
    content: "E11.9 vs E11.65?",
    timestamp: new Date(0),
  },
]

async function drain(gen: AsyncGenerator<string>): Promise<string> {
  let out = ""
  for await (const chunk of gen) out += chunk
  return out
}

async function* empty() {}

function sse(lines: string[]): Response {
  return new Response(lines.map((l) => `data: ${l}\n\n`).join(""), { status: 200 })
}

describe("think hard model routing", () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    anthropicCreateMock.mockReset().mockResolvedValue(empty())
    openaiCreateMock.mockReset().mockResolvedValue(empty())
    fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("off: Claude request is exactly today's Haiku request", async () => {
    await drain(streamClaude("sys", messages, undefined, 2048, "k"))
    const params = anthropicCreateMock.mock.calls[0][0]
    expect(params.model).toBe("claude-haiku-5-5")
    expect(params.thinking).toEqual({ type: "disabled" })
    expect(params.output_config).toEqual({ effort: "low" })
    expect(params.max_tokens).toBe(2048)
  })

  it.each([
    ["the host's key", undefined, "high"],
    ["a visitor's own key", "k", "low"],
  ])("on: Claude runs Opus 5.6 on %s", async (_name, key, effort) => {
    vi.stubEnv("ANTHROPIC_API_KEY", "host-key")
    await drain(streamClaude("sys", messages, undefined, 10240, key, true))
    vi.unstubAllEnvs()
    const params = anthropicCreateMock.mock.calls[0][0]
    expect(params.model).toBe("claude-opus-5-6")
    expect(params.thinking).toEqual({ type: "adaptive" })
    expect(params.output_config).toEqual({ effort })
    expect(claudeModelParams(true).model).toBe("claude-opus-5-6")
  })

  it.each([
    [false, "claude-haiku-5-5", { type: "disabled" }, "low", 4096],
    [true, "claude-opus-5-6", { type: "adaptive" }, "high", 4096 + 8192],
  ])(
    "the Claude verdict (think hard %s) runs %s",
    async (thinkHard, model, thinking, effort, max) => {
      const content = [
        { type: "thinking", thinking: "" },
        { type: "text", text: "{}" },
      ]
      anthropicCreateMock.mockResolvedValue({ content, usage: {} })
      let used = ""
      const text = await generateClaudeVerdict({
        systemPrompt: "sys",
        userPrompt: "user",
        apiKey: "k",
        thinkHard,
        onUsage: (u) => (used = u.model),
      })
      expect(text).toBe("{}")
      expect(anthropicCreateMock.mock.calls[0][0]).toMatchObject({
        model,
        thinking,
        output_config: { effort },
        max_tokens: max,
      })
      expect(used).toBe(model)
    }
  )

  it("on: Claude yields answer text only, never thinking deltas", async () => {
    anthropicCreateMock.mockResolvedValue(
      (async function* () {
        yield { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "hmm" } }
        yield { type: "content_block_delta", delta: { type: "text_delta", text: "Answer." } }
      })()
    )
    expect(await drain(streamClaude("sys", messages, undefined, 10240, "k", true))).toBe("Answer.")
  })

  it("off: GPT runs gpt-6-luna with reasoning off", async () => {
    await drain(streamGPT("sys", messages, undefined, 2048, "k"))
    const params = openaiCreateMock.mock.calls[0][0]
    expect(params.model).toBe("gpt-6-luna")
    expect(params.reasoning_effort).toBe("none")
    expect(params.max_completion_tokens).toBe(2048)
    expect(params).not.toHaveProperty("max_tokens")
  })

  it("the GPT verdict runs gpt-6-luna with reasoning off and still asks for JSON", async () => {
    openaiCreateMock.mockResolvedValue({ choices: [{ message: { content: "{}" } }] })
    await generateGptVerdict({ apiKey: "k", systemPrompt: "sys", userPrompt: "user" })
    const params = openaiCreateMock.mock.calls[0][0]
    expect(params.model).toBe("gpt-6-luna")
    expect(params.reasoning_effort).toBe("none")
    expect(params.max_completion_tokens).toBe(4096)
    expect(params).not.toHaveProperty("max_tokens")
    expect(params.response_format).toEqual({ type: "json_object" })
  })

  it.each([
    ["the host's key", undefined, "high"],
    ["a visitor's own key", "k", "low"],
  ])("on: GPT runs gpt-6.2-sol on %s", async (_name, key, effort) => {
    vi.stubEnv("OPENAI_API_KEY", "host-key")
    await drain(streamGPT("sys", messages, undefined, 10240, key, true))
    vi.unstubAllEnvs()
    const params = openaiCreateMock.mock.calls[0][0]
    expect(params.model).toBe("gpt-6.2-sol")
    expect(params.reasoning_effort).toBe(effort)
    expect(params.max_completion_tokens).toBe(10240)
    expect(params).not.toHaveProperty("max_tokens")
    expect(gptModelParams(false, 1).model).toBe("gpt-6-luna")
  })

  it("off: Perplexity stays on sonar-pro", async () => {
    fetchMock.mockResolvedValue(sse([`{"choices":[{"delta":{"content":"Hi."}}]}`, "[DONE]"]))
    expect(await drain(streamPerplexity("sys", messages, undefined, 2048, "k"))).toBe("Hi.")
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).model).toBe("sonar-pro")
  })

  it("on: Perplexity runs sonar-reasoning-pro and strips <think> from the answer", async () => {
    fetchMock.mockResolvedValue(
      sse([
        `{"choices":[{"delta":{"content":"<think>check ICD"}}]}`,
        `{"choices":[{"delta":{"content":"-10</think>E11.65 "}}]}`,
        `{"choices":[{"delta":{"content":"is hyperglycemia."}}]}`,
        "[DONE]",
      ])
    )
    const out = await drain(streamPerplexity("sys", messages, undefined, 10240, "k", true))
    expect(out).toBe("E11.65 is hyperglycemia.")
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).model).toBe("sonar-reasoning-pro")
  })

  it("off/on: Gemini keeps the model and only switches thinking budget 0 to LOW", async () => {
    fetchMock.mockImplementation(async () =>
      sse([`{"candidates":[{"content":{"parts":[{"text":"Ok."}]}}]}`])
    )
    await drain(streamGemini("sys", messages, undefined, 2048, "user-key"))
    await drain(streamGemini("sys", messages, undefined, 10240, "user-key", true))
    const [off, on] = fetchMock.mock.calls.map((c) => ({
      url: String(c[0]),
      body: JSON.parse(c[1].body),
    }))
    expect(off.url).toContain("gemini-3.8-flash")
    expect(on.url).toContain("gemini-3.8-flash")
    expect(off.body.generationConfig).toEqual({
      maxOutputTokens: 2048,
      thinkingConfig: { thinkingBudget: 0 },
    })
    expect(on.body.generationConfig).toEqual({
      maxOutputTokens: 10240,
      thinkingConfig: { thinkingLevel: "LOW" },
    })
    expect(geminiThinking(false)).toBe(GEMINI_NO_THINKING)
  })

  it("every model id the app can send has a price row", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const sent: string[] = []
    const sdkCall = async (params: { model: string; stream?: boolean }) => {
      sent.push(params.model)
      return params.stream ? empty() : { content: [], choices: [] }
    }
    anthropicCreateMock.mockImplementation(sdkCall)
    openaiCreateMock.mockImplementation(sdkCall)
    fetchMock.mockImplementation(async (url: string, init: { body: string }) => {
      sent.push(JSON.parse(init.body).model ?? /models\/([^:]+):/.exec(url)?.[1])
      return sse([`{"candidates":[{"content":{"parts":[{"text":"Ok."}]}}]}`])
    })

    for (const thinkHard of [false, true]) {
      await drain(streamClaude("sys", messages, undefined, 2048, "k", thinkHard))
      await drain(streamGPT("sys", messages, undefined, 2048, "k", thinkHard))
      await drain(streamPerplexity("sys", messages, undefined, 2048, "k", thinkHard))
      await drain(streamGemini("sys", messages, undefined, 2048, "k", thinkHard))
    }
    vi.stubEnv("GEMINI_API_KEY", "host-key")
    await drain(streamGemini("sys", messages))
    await drain(streamGemini("sys", messages, undefined, 2048, undefined, true))
    vi.unstubAllEnvs()
    const verdict = { apiKey: "k", systemPrompt: "sys", userPrompt: "user" }
    await generateClaudeVerdict(verdict)
    await generateGptVerdict(verdict)
    // The mocked reply isn't JSON; only the model it was sent to matters here.
    await generatePerplexityVerdict(verdict).catch(() => {})
    // Gemini's verdict and backup: the first call fails so both models are asked.
    await withGeminiFallback(
      async (model) => {
        sent.push(model)
        if (model === GEMINI_MODEL) throw new Error("429")
      },
      1000,
      "verdict"
    )
    warn.mockRestore()

    expect(sent).toContain("gemini-helium")
    expect(sent).toContain("gemini-4-neon")
    expect(sent).toHaveLength(15)
    expect(sent.filter((model) => !Object.hasOwn(MODEL_PRICES, model))).toEqual([])
  })

  it("Gemini drops thought parts from the answer", () => {
    expect(geminiAnswerText([{ text: "reasoning", thought: true }, { text: "Answer." }])).toBe(
      "Answer."
    )
    expect(geminiAnswerText(undefined)).toBe("")
  })
})

describe("panelist cut stream", () => {
  function chatStream(events: unknown[]): ReadableStream<Uint8Array> {
    return new Response(
      events
        .map(
          (e) => `data: ${JSON.stringify(e)}

`
        )
        .join("")
    ).body!
  }

  // Mirrors callModel: a think-hard stream with no done event counts as failed.
  async function seat(streams: Record<"think" | "fast", unknown[]>) {
    const shown: string[] = []
    const out = await withFastFallback(
      true,
      async (th) => {
        const r = await readChatStream(
          chatStream(th ? streams.think : streams.fast),
          (c) => shown.push(c),
          () => false
        )
        return th && r.finalContent === null ? null : r.finalContent
      },
      (r) => r === null
    )
    return { ...out, shown }
  }

  it("a think-hard stream cut mid-answer falls back to the fast answer", async () => {
    const { result, fellBack } = await seat({
      think: [{ chunk: "Partial answer that got " }],
      fast: [{ chunk: "Quick answer." }, { done: true, content: "Quick answer." }],
    })
    expect(fellBack).toBe(true)
    expect(result).toBe("Quick answer.")
  })

  it("a complete think-hard stream is kept", async () => {
    const { result, fellBack } = await seat({
      think: [{ chunk: "Careful answer." }, { done: true, content: "Careful answer." }],
      fast: [{ done: true, content: "unused" }],
    })
    expect(fellBack).toBe(false)
    expect(result).toBe("Careful answer.")
  })

  it("an error event from the server falls back to the fast answer", async () => {
    const { result, fellBack } = await seat({
      think: [{ chunk: "Partial" }, { error: "think_hard_timeout" }],
      fast: [{ done: true, content: "Quick answer." }],
    })
    expect(fellBack).toBe(true)
    expect(result).toBe("Quick answer.")
  })
})

describe("fetchConsensusWithFallback", () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const bodyOf = (i: number) => JSON.parse(fetchMock.mock.calls[i][1].body)

  it("off: sends exactly one request with no thinkHard field", async () => {
    fetchMock.mockResolvedValue(new Response("{}", { status: 200 }))
    const { fellBack } = await fetchConsensusWithFallback(
      messages,
      "en",
      "medium",
      false,
      undefined,
      false
    )
    expect(fellBack).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(bodyOf(0)).not.toHaveProperty("thinkHard")
  })

  it("on: a think-hard 504 retries once in fast mode", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response("", { status: 504 }))
      .mockResolvedValueOnce(new Response("{}", { status: 200 }))
    const { result, fellBack } = await fetchConsensusWithFallback(
      messages,
      "en",
      "medium",
      false,
      undefined,
      true
    )
    expect(fellBack).toBe(true)
    expect(result.status).toBe(200)
    expect(bodyOf(0).thinkHard).toBe(true)
    expect(bodyOf(1)).not.toHaveProperty("thinkHard")
  })

  it("on: a network error retries once in fast mode", async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(new Response("{}", { status: 200 }))
    const { fellBack } = await fetchConsensusWithFallback(
      messages,
      "en",
      "medium",
      false,
      undefined,
      true
    )
    expect(fellBack).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("on: a good think-hard verdict is kept", async () => {
    fetchMock.mockResolvedValue(new Response("{}", { status: 200 }))
    const { fellBack } = await fetchConsensusWithFallback(
      messages,
      "en",
      "medium",
      false,
      undefined,
      true
    )
    expect(fellBack).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
