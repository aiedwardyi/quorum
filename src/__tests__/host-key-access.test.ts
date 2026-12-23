import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Message, Provider } from "@/types"

const authMock = vi.hoisted(() => vi.fn())
const savedKeyMock = vi.hoisted(() => vi.fn())

// Just enough of Prisma's filters to run the real free-grant and daily-limit code.
const { db, prisma } = vi.hoisted(() => {
  type Row = Record<string, unknown>
  const db = { user: {} as Row, spend: {} as Row }
  const passes = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([field, want]) => {
      if (field === "OR") return (want as Row[]).some((w) => passes(row, w))
      const value = row[field]
      if (want === null || typeof want !== "object") return value === want
      if (value === null) return false
      const { gt, gte, lte } = want as { gt?: unknown; gte?: unknown; lte?: unknown }
      return (
        (gt === undefined || Number(value) > Number(gt)) &&
        (gte === undefined || Number(value) >= Number(gte)) &&
        (lte === undefined || Number(value) <= Number(lte))
      )
    })
  const table = (name: "user" | "spend") => ({
    findUnique: async () => db[name],
    upsert: async () => db[name],
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      const row = db[name]
      if (!passes(row, where)) return { count: 0 }
      for (const [field, change] of Object.entries(data)) {
        const { increment, decrement } = change as { increment?: number; decrement?: number }
        if (increment !== undefined) row[field] = Number(row[field]) + increment
        else if (decrement !== undefined) row[field] = Number(row[field]) - decrement
        else row[field] = change
      }
      return { count: 1 }
    },
  })
  const hostCostDay = { upsert: async () => ({}) }
  return { db, prisma: { user: table("user"), hostSpendDay: table("spend"), hostCostDay } }
})

vi.mock("@/lib/prisma", () => ({ prisma }))
vi.mock("@/lib/auth", () => ({ auth: authMock }))
vi.mock("@/lib/user-api-keys", () => ({ getUserProviderApiKey: savedKeyMock }))

import { NextRequest } from "next/server"
import { POST as chatPOST } from "@/app/api/chat/route"
import { POST as consensusPOST } from "@/app/api/consensus/route"
import { POST as searchPOST } from "@/app/api/search/route"
import { startVerdictSearch } from "@/hooks/useDebateEngine"
import { estimateTokens } from "@/lib/host-cost"
import { estimateHostCallCents } from "@/lib/host-spend"
import { ratesFor } from "@/lib/model-prices"
import { resolveUserProviderApiKey } from "@/lib/server-provider-keys"
import { seoulDay } from "@/lib/seoul-day"

const messages: Message[] = [
  { id: "u1", sender: "user", displayName: "You", content: "A or B?", timestamp: new Date(0) },
  { id: "c1", sender: "claude", displayName: "Claude", content: "A.", timestamp: new Date(0) },
  { id: "g1", sender: "gemini", displayName: "Gemini", content: "A.", timestamp: new Date(0) },
]

const verdict = JSON.stringify({
  recommendedAnswer: "Choose A.",
  voteSplit: "2/2 unanimous",
  confidence: 90,
  reasons: ["Both picked it"],
  minorityView: "B.",
  oppositeCase: "If B were cheaper.",
})

const fetchMock = vi.fn(async (url: string) => {
  const reply = { candidates: [{ content: { parts: [{ text: verdict }] } }] }
  const text = JSON.stringify(reply)
  return new Response(url.includes("streamGenerateContent") ? `data: ${text}\n\n` : text)
})
const calls = () =>
  fetchMock.mock.calls.map(([url]) => {
    const { pathname, searchParams } = new URL(url)
    return `${pathname.split("/").pop()} ${searchParams.get("key")}`
  })

/** One Gemini answer and one verdict, the way the page asks for them. */
async function ask(accessCode?: string) {
  const post = (path: string, body: object) =>
    new NextRequest(`http://localhost${path}`, {
      method: "POST",
      body: JSON.stringify({ messages, accessCode, ...body }),
    })
  const replies = [
    await chatPOST(post("/api/chat", { provider: "gemini" })),
    await consensusPOST(post("/api/consensus", {})),
  ]
  return Promise.all(
    replies.map(async (r) => {
      if (!r.ok) return (await r.json()).error
      // The chat route sends a provider failure as an error event inside a 200.
      const text = await r.text()
      return text.includes("Choose A.") && !text.includes('"error"') ? "ok" : text
    })
  )
}

const onHostKey = [
  "gemini-helium:streamGenerateContent host-key",
  "gemini-helium:generateContent host-key",
]
const signIn = () => authMock.mockResolvedValue({ user: { id: "user-1" } })

beforeEach(() => {
  vi.stubEnv("REQUIRE_USER_API_KEYS", "true")
  vi.stubEnv("NEXT_PUBLIC_AUTH_ENABLED", "true")
  vi.stubEnv("ACCESS_CODES", "test-code")
  vi.stubEnv("HOST_KEY_DAILY_BUDGET_USD", "25")
  vi.stubEnv("DATABASE_URL", "postgresql://test/db")
  vi.stubEnv("GEMINI_API_KEY", "host-key")
  vi.stubEnv("VERTEX_PROJECT_ID", "test")
  vi.stubGlobal("fetch", fetchMock)
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "error").mockImplementation(() => {})
  fetchMock.mockClear()
  authMock.mockReset().mockResolvedValue(null)
  savedKeyMock.mockReset().mockResolvedValue(undefined)
  db.user = {
    id: "user-1",
    freeDebatesRemaining: 1,
    freeDebateExpiresAt: null,
    freeDebateCallsRemaining: 0,
  }
  db.spend = { day: seoulDay(), centsUsed: 0 }
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("who runs on the host's Gemini key", () => {
  it("a signed-in visitor gets one free question on it, counted toward the daily limit", async () => {
    signIn()
    expect(await ask()).toEqual(["ok", "ok"])
    expect(calls()).toEqual(onHostKey)
    expect(db.spend.centsUsed).toBeGreaterThan(0)

    db.user.freeDebateExpiresAt = new Date(0)
    expect(await ask()).toEqual(["no_key", "no_key"])
    expect(calls()).toEqual(onHostKey)
  })

  it("an access code keeps working on it, counted toward the daily limit", async () => {
    expect(await ask("test-code")).toEqual(["ok", "ok"])
    const first = Number(db.spend.centsUsed)
    expect(first).toBeGreaterThan(0)
    expect(await ask("test-code")).toEqual(["ok", "ok"])
    expect(db.spend.centsUsed).toBe(first * 2)
    expect(calls()).toEqual([...onHostKey, ...onHostKey])
  })

  it("at the daily limit neither one reaches Google", async () => {
    db.spend.centsUsed = 2500
    const blocked = ["host_budget_exceeded", "host_budget_exceeded"]
    expect(await ask("test-code")).toEqual(blocked)
    signIn()
    expect(await ask()).toEqual(blocked)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(db.user.freeDebatesRemaining).toBe(1)
    expect(db.spend.centsUsed).toBe(2500)
  })

  it("a stranger or a wrong code never reaches it", async () => {
    expect(await ask()).toEqual(["no_key", "no_key"])
    expect(await ask("wrong-code")).toEqual(["no_key", "no_key"])
    expect(fetchMock).not.toHaveBeenCalled()
    expect(db.spend.centsUsed).toBe(0)
  })

  it("a failed answer does not count as one", async () => {
    signIn()
    savedKeyMock.mockResolvedValue("own-key")
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 500 }))
    expect(await ask()).toEqual([expect.stringContaining("500"), "ok"])
  })

  it("a visitor's saved key pays for itself", async () => {
    signIn()
    savedKeyMock.mockResolvedValue("own-key")
    expect(await ask()).toEqual(["ok", "ok"])
    expect(calls()).toEqual([
      "gemini-3.8-flash:streamGenerateContent own-key",
      "gemini-3.8-flash:generateContent own-key",
    ])
    expect(db.user.freeDebatesRemaining).toBe(1)
    expect(db.spend.centsUsed).toBe(0)
  })
})

describe("long chats on the host's keys", () => {
  type Sent = { model: string; tokens: number }
  let sent: Sent[]

  /** Every prompt string in a provider request, whatever its shape. */
  const promptText = (value: unknown): string => {
    if (Array.isArray(value)) return value.map(promptText).join("")
    if (!value || typeof value !== "object") return ""
    return Object.entries(value)
      .map(([key, v]) =>
        typeof v === "string"
          ? ["text", "content", "system"].includes(key)
            ? v
            : ""
          : promptText(v)
      )
      .join("")
  }

  beforeEach(() => {
    vi.stubEnv("ANTHROPIC_API_KEY", "host-key")
    vi.stubEnv("OPENAI_API_KEY", "host-key")
    vi.stubEnv("PERPLEXITY_API_KEY", "host-key")
    vi.stubEnv("VERTEX_PROJECT_ID", "")
    vi.spyOn(console, "warn").mockImplementation(() => {})
    sent = []
    vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      const { host, pathname } = new URL(url)
      const model = body.model ?? pathname.split("/").pop()?.split(":")[0]
      sent.push({ model, tokens: estimateTokens(promptText(body)) })
      return pathname.includes("streamGenerateContent")
        ? fetchMock(String(url))
        : new Response(JSON.stringify({ error: { message: host } }), { status: 400 })
    })
  })

  const post = (path: string, body: object) =>
    new NextRequest(`http://localhost${path}`, {
      method: "POST",
      body: JSON.stringify({ accessCode: "test-code", ...body }),
    })
  const chat = async (content: string, body: object = {}) => {
    const thread = [{ ...messages[0], content }]
    const res = await chatPOST(post("/api/chat", { messages: thread, provider: "gemini", ...body }))
    const text = await res.text()
    return { status: res.status, body: text.startsWith("{") ? JSON.parse(text) : text }
  }
  const verdictFor = async (thread: Message[], body: object = {}) => {
    const res = await consensusPOST(post("/api/consensus", { messages: thread, ...body }))
    return { status: res.status, body: await res.json() }
  }
  /** Today's fixed cents plus list price for every input token past 20,000. */
  const expected = (provider: Provider, thinkHard: boolean, { model, tokens }: Sent) => {
    const rates = ratesFor(model, seoulDay(), tokens)!
    const extra = Math.max(0, tokens - 20_000) * Math.max(rates.input, rates.cacheWrite ?? 0)
    return estimateHostCallCents(provider, 1, thinkHard) + Math.ceil(extra / 10_000)
  }

  const providers: Provider[] = ["gemini", "claude", "gpt", "perplexity"]
  const seats = providers.flatMap((p) => [[p, false] as const, [p, true] as const])

  it.each(seats)("%s (think hard: %s) reserves for the text it sends", async (provider, hard) => {
    await chat("가".repeat(150_000), { provider, thinkHard: hard })
    expect(sent[0].tokens).toBeGreaterThan(150_000)
    expect(db.spend.centsUsed).toBe(expected(provider, hard, sent[0]))
    expect(db.spend.centsUsed).toBeGreaterThan(estimateHostCallCents(provider, 1, hard))
  })

  it.each(seats)("%s (think hard: %s) keeps its price up to 20,000", async (provider, hard) => {
    const reserve = async (tokens: number) => {
      db.spend.centsUsed = 0
      const options = { thinkHard: hard }
      await resolveUserProviderApiKey(provider, "test", undefined, "test-code", options, tokens)
      return db.spend.centsUsed
    }
    const fixed = {
      gemini: [3, 18],
      claude: [10, 24],
      gpt: [8, 11],
      perplexity: [6, 8],
    }[provider][Number(hard)]
    expect(await reserve(20_000)).toBe(fixed)
    expect(await reserve(20_001)).toBe(fixed + 1)
  })

  it("a think hard verdict on Helium still reserves 6 cents", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "")
    vi.stubEnv("OPENAI_API_KEY", "")
    vi.stubEnv("PERPLEXITY_API_KEY", "")
    await verdictFor(messages, { thinkHard: true })
    expect(sent.map((s) => s.model)).toEqual(["gemini-helium"])
    expect(db.spend.centsUsed).toBe(6)
  })

  it("a think hard verdict reserves Opus first, then each provider it falls to", async () => {
    await verdictFor(messages, { thinkHard: true })
    expect(sent.map((s) => s.model)).toEqual([
      "claude-opus-5-6",
      "gemini-helium",
      "gpt-6-luna",
      "sonar-pro",
    ])
    expect(db.spend.centsUsed).toBe(24 + 6 + 8 + 6)
  })

  it("a verdict reserves again, at its own price, for each provider it falls to", async () => {
    const thread = messages.map((m) =>
      m.sender === "claude" ? { ...m, content: "가".repeat(99_000) } : m
    )
    expect((await verdictFor(thread)).status).toBe(500)
    expect(sent.map((s) => s.model)).toEqual([
      "gemini-helium",
      "claude-haiku-5-5",
      "gpt-6-luna",
      "sonar-pro",
    ])
    const total = providers.reduce((sum, p, i) => sum + expected(p, false, sent[i]), 0)
    expect(db.spend.centsUsed).toBe(total)
  })

  it("a Perplexity verdict counts the JSON rule sent with it", async () => {
    vi.stubEnv("GEMINI_API_KEY", "")
    vi.stubEnv("ANTHROPIC_API_KEY", "")
    vi.stubEnv("OPENAI_API_KEY", "")
    const at = async (letters: number) => {
      sent = []
      db.spend.centsUsed = 0
      const content = "가".repeat(letters)
      const { status } = await verdictFor(
        messages.map((m) => (m.sender === "claude" ? { ...m, content } : m))
      )
      return { status, tokens: sent[0]?.tokens, cents: db.spend.centsUsed }
    }
    const rest = (await at(1_000)).tokens - 1_000
    expect(await at(20_000 - rest)).toEqual({ status: 500, tokens: 20_000, cents: 6 })
    expect(await at(20_001 - rest)).toEqual({ status: 500, tokens: 20_001, cents: 7 })
    expect(await at(200_000 - rest)).toMatchObject({ status: 500, tokens: 200_000 })
    expect(await at(200_001 - rest)).toEqual({ status: 413, tokens: undefined, cents: 0 })
  })

  it("a refund gives back all that was reserved", async () => {
    signIn()
    db.spend.centsUsed = 100
    db.user.freeDebatesRemaining = 0
    const long = "가".repeat(150_000)
    expect((await chat(long, { accessCode: undefined })).status).toBe(402)
    expect(sent).toEqual([])
    expect(db.spend.centsUsed).toBe(100)
  })

  describe("past 200,000 tokens", () => {
    const tooLong = { status: 413, body: { error: "prompt_too_long" } }
    const huge = "가".repeat(200_000)
    const nothingUsed = () => {
      expect(sent).toEqual([])
      expect(db.spend.centsUsed).toBe(0)
      expect(db.user.freeDebatesRemaining).toBe(1)
    }

    it("the line is 200,000 itself", async () => {
      const at = (tokens: number) =>
        resolveUserProviderApiKey("gpt", "test", undefined, "test-code", {}, tokens)
      expect((await at(200_000)).blockedResponse).toBeUndefined()
      expect((await at(200_001)).blockedResponse?.status).toBe(413)
    })

    it.each(providers)("a %s answer is refused before anything is spent", async (provider) => {
      expect(await chat(huge, { provider })).toEqual(tooLong)
      signIn()
      expect(await chat(huge, { provider, accessCode: undefined })).toEqual(tooLong)
      nothingUsed()
    })

    it("AI answers count, for the next answer and for the verdict", async () => {
      const thread = messages.map((m) => (m.sender === "claude" ? { ...m, content: huge } : m))
      const res = await chatPOST(post("/api/chat", { messages: thread, provider: "gemini" }))
      expect(res.status).toBe(413)
      expect(await verdictFor(thread)).toEqual(tooLong)
      signIn()
      expect(await verdictFor(thread, { accessCode: undefined })).toEqual(tooLong)
      nothingUsed()
    })

    it("earlier verdicts count too", async () => {
      const earlier: Message = { ...messages[1], id: "v1", sender: "verdict", content: huge }
      expect(await verdictFor([...messages, earlier])).toEqual(tooLong)
      nothingUsed()
    })

    it.each([
      [
        "refused as too long",
        "This chat is too long for one question. Start a new one or attach less.",
      ],
      ["unanswered", "GPT couldn't reply this round."],
    ])("a newest question that was %s gets no verdict, whoever asks", async (_why, notice) => {
      const asked: Message = { ...messages[0], id: "u2", content: "And for ten seats?" }
      const thread = [...messages, asked, { ...messages[1], id: "c2", content: notice }]
      expect((await verdictFor(thread)).status).toBe(400)
      signIn()
      expect((await verdictFor(thread, { accessCode: undefined })).status).toBe(400)
      expect((await verdictFor([...messages, asked])).status).toBe(400)
      nothingUsed()
    })

    describe("the think hard web search", () => {
      /** The page's own search request for a new question, answered by the real route. */
      const search = (thread: Message[]) => {
        const provider = fetch
        vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
          url === "/api/search"
            ? searchPOST(new NextRequest(`http://localhost${url}`, init as { body: string }))
            : provider(url, init)
        )
        const asked: Message = { ...messages[0], id: "u2", content: "What about this year?" }
        return startVerdictSearch(asked.content, true, 4, false, [...thread, asked])
      }
      const long = [{ ...messages[0], content: huge }]

      beforeEach(signIn)

      it("is refused before anything is spent", async () => {
        expect(await search(long)).toEqual([])
        nothingUsed()
      })

      it("runs for a chat that fits, at the same price", async () => {
        await search(messages)
        expect(sent).toHaveLength(1)
        expect(db.spend.centsUsed).toBe(1)
      })

      it("runs on the visitor's own key", async () => {
        savedKeyMock.mockResolvedValue("own-key")
        await search(long)
        expect(sent).toHaveLength(1)
        expect(db.spend.centsUsed).toBe(0)
      })

      it.each(["short", "medium", "long"])(
        "is refused whenever the answers are, at the very line (%s)",
        async (responseLength) => {
          for (const locale of ["en", "ko"]) {
            for (const provider of providers) {
              sent = []
              const body = { provider, locale, responseLength }
              await chat("가", body)
              const edge = [{ ...messages[0], content: "가".repeat(200_002 - sent[0].tokens) }]
              expect((await chat(edge[0].content, body)).status).toBe(413)
              sent = []
              await search(edge)
              expect(sent).toEqual([])
            }
          }
        }
      )
    })

    it("a visitor's own key has no limit and is not counted", async () => {
      expect((await chat(huge, { userApiKey: "own-key" })).status).toBe(200)
      const thread = messages.map((m) => (m.sender === "claude" ? { ...m, content: huge } : m))
      const own = { accessCode: undefined, userApiKeys: { gemini: "own-key" } }
      expect((await verdictFor(thread, own)).status).toBe(500)
      expect(sent.map((s) => s.model)).toEqual(["gemini-3.8-flash", "gemini-3.8-flash"])
      expect(db.spend.centsUsed).toBe(0)
    })

    it("a verdict still runs on the visitor's own key when the host's is refused", async () => {
      const thread = messages.map((m) => (m.sender === "claude" ? { ...m, content: huge } : m))
      await verdictFor(thread, { userApiKeys: { claude: "own-key" } })
      expect(sent.map((s) => s.model)).toEqual(["claude-haiku-5-5"])
      expect(db.spend.centsUsed).toBe(0)
    })
  })
})
