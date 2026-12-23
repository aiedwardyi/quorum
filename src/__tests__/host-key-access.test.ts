import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Message } from "@/types"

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

describe("who runs on the host's Gemini key", () => {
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
