import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Message } from "@/types"

const authMock = vi.hoisted(() => vi.fn())
const savedKeyMock = vi.hoisted(() => vi.fn())

const { db, prisma } = vi.hoisted(() => {
  type Row = Record<string, unknown>
  const db = {
    user: {} as Row,
    spend: {} as Row,
    tokens: [] as Row[],
    written: [] as Row[],
    broken: [] as string[],
    calls: [] as string[],
  }
  const filters: Record<string, (value: unknown, want: unknown) => boolean> = {
    equals: (value, want) => value === want,
    in: (value, want) => (want as unknown[]).includes(value),
    startsWith: (value, want) => String(value).startsWith(String(want)),
    lt: (value, want) => Number(value) < Number(want),
    lte: (value, want) => Number(value) <= Number(want),
    gt: (value, want) => Number(value) > Number(want),
    gte: (value, want) => Number(value) >= Number(want),
  }
  const passes = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([field, want]) => {
      if (want === undefined) return true
      if (field === "OR") return (want as Row[]).some((w) => passes(row, w))
      if (field === "AND") return [want].flat().every((w) => passes(row, w as Row))
      const value = row[field]
      if (want === null || typeof want !== "object") return value === want
      if (value === null) return false
      return Object.entries(want).every(([op, x]) => filters[op](value, x))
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
  // Writes land later than reads, so a check that only reads can overtake the guesses before it.
  const reach = async (op: string, trips: number) => {
    db.calls.push(op)
    for (let i = 0; i < trips; i++) await new Promise((done) => setImmediate(done))
    if (db.broken.includes(op)) throw new Error("database is down")
  }
  const verificationToken = {
    createMany: async (args: { data: Row | Row[]; skipDuplicates?: boolean }) => {
      await reach("createMany", 4)
      const rows = [args.data].flat()
      const fresh = rows.filter(
        (row, i) => ![...db.tokens, ...rows.slice(0, i)].some((r) => r.token === row.token)
      )
      if (fresh.length < rows.length && !args.skipDuplicates) {
        throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" })
      }
      db.tokens.push(...fresh.map((row) => ({ ...row })))
      db.written.push(...rows)
      return { count: fresh.length }
    },
    count: async ({ where }: { where?: Row } = {}) => {
      await reach("count", 1)
      return db.tokens.filter((row) => passes(row, where)).length
    },
    deleteMany: async ({ where }: { where?: Row } = {}) => {
      await reach("deleteMany", 4)
      const kept = db.tokens.filter((row) => !passes(row, where))
      const count = db.tokens.length - kept.length
      db.tokens = kept
      return { count }
    },
  }
  const hostCostDay = { upsert: async () => ({}) }
  return {
    db,
    prisma: { user: table("user"), hostSpendDay: table("spend"), hostCostDay, verificationToken },
  }
})

vi.mock("@/lib/prisma", () => ({ prisma }))
vi.mock("@/lib/auth", () => ({ auth: authMock }))
vi.mock("@/lib/user-api-keys", () => ({ getUserProviderApiKey: savedKeyMock }))

import { NextRequest } from "next/server"
import { POST as accessPOST } from "@/app/api/access-code/route"
import { POST as chatPOST } from "@/app/api/chat/route"
import { POST as consensusPOST } from "@/app/api/consensus/route"
import { POST as ocrPOST } from "@/app/api/ocr/route"
import { POST as searchPOST } from "@/app/api/search/route"
import { checkAccessCode } from "@/lib/client-api-keys"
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

let keysUsed: (string | undefined)[]
const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
  const { host, pathname, searchParams } = new URL(input)
  const bearer = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "")
  const key = searchParams.get("key") ?? bearer
  keysUsed.push(key)
  if (key === "bad-key") return new Response("{}", { status: 400 })
  if (pathname === "/search") return Response.json({ results: [] })
  if (host === "api.perplexity.ai") {
    return Response.json({ choices: [{ message: { content: verdict } }] })
  }
  const text = JSON.stringify({ candidates: [{ content: { parts: [{ text: verdict }] } }] })
  return new Response(pathname.includes("streamGenerateContent") ? `data: ${text}\n\n` : text)
})

const edge = "70.132.20.5"
const me = `203.0.113.7, ${edge}`
const neighbor = `203.0.113.8, ${edge}`

const request = (path: string, body: unknown, forwarded = me) =>
  new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: forwarded ? { "x-forwarded-for": forwarded } : {},
    body: typeof body === "string" ? body : JSON.stringify(body),
  })

const check = async (code: unknown, forwarded?: string) =>
  (await accessPOST(request("/api/access-code", { code }, forwarded))).status

const ownKey = { userApiKey: "own-key" }
const routes = {
  "/api/chat": { post: chatPOST, body: { messages, provider: "gemini" }, own: ownKey },
  "/api/consensus": {
    post: consensusPOST,
    body: { messages },
    own: { userApiKeys: { gemini: "own-key" } },
  },
  "/api/search": { post: searchPOST, body: { query: "A or B?" }, own: ownKey },
  "/api/ocr": { post: ocrPOST, body: { images: ["aGk="] }, own: ownKey },
}
type Path = keyof typeof routes
const paths = Object.keys(routes) as Path[]

async function ask(path: Path, accessCode?: string, extra: object = {}, forwarded?: string) {
  const { post, body } = routes[path]
  const res = await post(request(path, { ...body, accessCode, ...extra }, forwarded))
  const text = await res.text()
  if (!res.ok) return `${res.status} ${JSON.parse(text).error}`
  // The chat route sends a provider failure as an error event inside a 200.
  return text.includes('"error"') ? text : "ok"
}

/** Different wrong codes, one after another. */
async function guess(count: number, from: string | ((i: number) => string) = me, name = "guess") {
  const statuses: number[] = []
  for (let i = 0; i < count; i++) {
    statuses.push(await check(`${name}-${i}`, typeof from === "string" ? from : from(i)))
  }
  return statuses
}

const times = <T>(count: number, value: T) => Array<T>(count).fill(value)
const minutesLater = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000)
const signIn = () => authMock.mockResolvedValue({ user: { id: "user-1" } })

beforeEach(() => {
  // Five minutes before a quarter hour, so a window cut on the clock shows.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01T00:10:00Z") })
  vi.stubEnv("REQUIRE_USER_API_KEYS", "true")
  vi.stubEnv("NEXT_PUBLIC_AUTH_ENABLED", "true")
  vi.stubEnv("ACCESS_CODES", "test-code, second-code")
  vi.stubEnv("HOST_KEY_DAILY_BUDGET_USD", "25")
  vi.stubEnv("DATABASE_URL", "postgresql://test/db")
  vi.stubEnv("GEMINI_API_KEY", "host-key")
  vi.stubEnv("PERPLEXITY_API_KEY", "host-key")
  vi.stubEnv("ANTHROPIC_API_KEY", "")
  vi.stubEnv("OPENAI_API_KEY", "")
  vi.stubEnv("VERTEX_PROJECT_ID", "")
  vi.stubGlobal("fetch", fetchMock)
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "warn").mockImplementation(() => {})
  vi.spyOn(console, "error").mockImplementation(() => {})
  keysUsed = []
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
  db.tokens = []
  db.written = []
  db.broken = []
  db.calls = []
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("checking an access code", () => {
  it.each(["test-code", "second-code", "  test-code "])("accepts %j", async (code) => {
    expect(await check(code)).toBe(200)
  })

  it.each(["wrong", "test", "TEST-CODE", "test-code, second-code", ","])(
    "refuses %j",
    async (code) => {
      expect(await check(code)).toBe(403)
    }
  )

  it.each(["", " , ,"])("refuses everything when ACCESS_CODES is %j", async (codes) => {
    vi.stubEnv("ACCESS_CODES", codes)
    expect(await check("test-code")).toBe(403)
  })

  it.each([
    "not json",
    "",
    "null",
    "[]",
    '"test-code"',
    "{}",
    '{"code":""}',
    '{"code":"  "}',
    '{"code":null}',
    '{"code":123}',
    '{"code":["test-code"]}',
  ])("answers 400 to %j", async (body) => {
    expect((await accessPOST(request("/api/access-code", body))).status).toBe(400)
  })

  it("does not count a bad request as a guess", async () => {
    for (let i = 0; i < 12; i++) expect(await check(i)).toBe(400)
    expect(await check("test-code")).toBe(200)
  })

  it("still tells right from wrong without a visitor address", async () => {
    expect(await check("wrong", "")).toBe(403)
    expect(await check("test-code", "")).toBe(200)
  })
})

describe("the limit on wrong codes", () => {
  it("leaves the right code working after nine", async () => {
    expect(await guess(9)).toEqual(times(9, 403))
    expect(await check("test-code")).toBe(200)
  })

  it("refuses everything after ten, the right code too", async () => {
    expect(await guess(10)).toEqual(times(10, 403))
    expect(await check("test-code")).toBe(429)
    expect(await check("second-code")).toBe(429)
    expect(await check("one-more")).toBe(429)
  })

  it("counts the same wrong code once", async () => {
    for (let i = 0; i < 30; i++) expect(await check("old-code")).toBe(403)
    expect(await Promise.all(times(30, "old-code").map((c) => check(c)))).toEqual(times(30, 403))
    expect(await guess(8)).toEqual(times(8, 403))
    expect(await check("test-code")).toBe(200)
  })

  it("never counts a right code", async () => {
    const codes = Array.from({ length: 15 }, (_, i) => `right-${i}`)
    vi.stubEnv("ACCESS_CODES", codes.join(","))
    for (const code of codes) expect(await check(code)).toBe(200)
    expect(await Promise.all(times(30, codes[0]).map((c) => check(c)))).toEqual(times(30, 200))
    expect(await guess(9)).toEqual(times(9, 403))
    expect(await check(codes[14])).toBe(200)
  })

  it("lasts 15 minutes", async () => {
    await guess(10)
    minutesLater(14)
    expect(await check("test-code")).toBe(429)
    minutesLater(2)
    expect(await check("test-code")).toBe(200)
  })

  it("adds up guesses spread over the 15 minutes", async () => {
    await guess(5, me, "early")
    minutesLater(10)
    await guess(5, me, "late")
    minutesLater(4)
    expect(await check("test-code")).toBe(429)
    minutesLater(12)
    expect(await check("test-code")).toBe(200)
  })

  it("counts the same codes again once the 15 minutes are over", async () => {
    await guess(10)
    minutesLater(16)
    expect(await guess(10)).toEqual(times(10, 403))
    expect(await check("test-code")).toBe(429)
  })

  it("holds against 200 guesses at once", async () => {
    const codes = Array.from({ length: 200 }, (_, i) => (i === 180 ? "test-code" : `guess-${i}`))
    const statuses = await Promise.all(codes.map((code) => check(code)))
    expect(statuses).not.toContain(200)
    expect(statuses[180]).toBe(429)
    expect(await check("test-code")).toBe(429)
  })
})

describe("what a locked visitor can learn", () => {
  it("nothing from a second burst of the same codes", async () => {
    const codes = Array.from({ length: 200 }, (_, i) => (i === 180 ? "test-code" : `guess-${i}`))
    await Promise.all(codes.map((code) => check(code)))
    minutesLater(16)
    expect(await Promise.all(codes.map((code) => check(code)))).not.toContain(200)
  })

  it("nothing from how much work a code takes", async () => {
    await guess(10)
    const work = async (code: string) => {
      db.calls = []
      await check(code)
      return [...db.calls].sort()
    }
    const right = await work("test-code")
    expect(right.length).toBeGreaterThan(0)
    expect(await work("guess-3")).toEqual(right)
    expect(await work("never-tried")).toEqual(right)
  })
})

describe("who the limit applies to", () => {
  it("never another visitor", async () => {
    await guess(10)
    expect(await check("test-code", neighbor)).toBe(200)
    expect(await guess(9, neighbor)).toEqual(times(9, 403))
    expect(await check("test-code", neighbor)).toBe(200)
    expect(await check("test-code")).toBe(429)
  })

  it("each of two visitors who guess the same codes", async () => {
    await guess(10)
    await guess(10, neighbor)
    expect(await check("test-code", neighbor)).toBe(429)
  })

  it("the same visitor behind invented addresses", async () => {
    await guess(10, (i) => `${times((i % 3) + 1, `198.51.100.${i}`).join(", ")}, ${me}`)
    expect(await check("test-code", `192.0.2.1, ${me}`)).toBe(429)
    expect(await check("test-code")).toBe(429)
  })

  it("not the visitor whose address was invented", async () => {
    await guess(10, `203.0.113.8, ${me}`)
    expect(await check("test-code", neighbor)).toBe(200)
  })

  it("the same visitor through another edge", async () => {
    await guess(10, (i) => `203.0.113.7, 70.132.20.${i}`)
    expect(await check("test-code", "203.0.113.7,130.176.1.1")).toBe(429)
  })

  it("not everyone behind the same edge", async () => {
    await guess(10, (i) => `198.51.100.${i}, ${edge}`)
    expect(await check("test-code")).toBe(200)
  })

  it("a single address as it is", async () => {
    await guess(10, "203.0.113.7")
    expect(await check("test-code", "203.0.113.7")).toBe(429)
    expect(await check("test-code", "203.0.113.8")).toBe(200)
  })

  it.each([
    ["2001:db8:1:2", "2001:db8:1:2:ffff::1", "2001:db8:1:3::1"],
    ["2001:db8:1:2", "2001:0DB8:0001:0002:0:0:0:9", "2001:db8:1:1::1"],
    ["2001:db8:0:0", "2001:db8::9", "2001:db8:0:1::1"],
  ])("everyone in IPv6 %s::/64, like %s but not %s", async (prefix, same, other) => {
    await guess(10, (i) => `${prefix}:${i}:0:0:1, ${edge}`)
    expect(await check("test-code", `${same}, ${edge}`)).toBe(429)
    expect(await check("test-code", `${other}, ${edge}`)).toBe(200)
  })
})

describe.each(paths)("an access code sent to %s", (path) => {
  it("works when right and is no code when wrong", async () => {
    expect(await ask(path, "test-code")).toBe("ok")
    expect(keysUsed).toEqual(["host-key"])
    expect(await ask(path, "wrong")).toBe("402 no_key")
    expect(await ask(path)).toBe("402 no_key")
    expect(keysUsed).toEqual(["host-key"])
  })

  it("counts toward the limit everywhere", async () => {
    for (let i = 0; i < 10; i++) expect(await ask(path, `guess-${i}`)).toBe("402 no_key")
    expect(await check("test-code")).toBe(429)
    for (const other of paths) expect(await ask(other, "test-code")).toBe("402 no_key")
    expect(keysUsed).toEqual([])
    expect(db.spend.centsUsed).toBe(0)
    expect(await ask(path, "test-code", {}, neighbor)).toBe("ok")
  })

  it("is refused after ten guesses elsewhere, for 15 minutes", async () => {
    await guess(10)
    expect(await ask(path, "test-code")).toBe("402 no_key")
    minutesLater(16)
    expect(await ask(path, "test-code")).toBe("ok")
  })

  it("holds against 200 guesses at once", async () => {
    const codes = Array.from({ length: 200 }, (_, i) => (i === 180 ? "test-code" : `guess-${i}`))
    const replies = await Promise.all(codes.map((code) => ask(path, code)))
    expect(replies).toEqual(times(200, "402 no_key"))
    expect(keysUsed).toEqual([])
  })

  it("does not get in the way of the visitor's own key", async () => {
    const { own } = routes[path]
    for (let i = 0; i < 12; i++) expect(await ask(path, `guess-${i}`, own)).toBe("ok")
    await guess(10)
    expect(await ask(path, "test-code", own)).toBe("ok")
    expect(await ask(path, undefined, own)).toBe("ok")
    signIn()
    savedKeyMock.mockResolvedValue("own-key")
    expect(await ask(path, "test-code")).toBe("ok")
    expect(new Set(keysUsed)).toEqual(new Set(["own-key"]))
  })

  it("uses up the free question once it is locked, like no code", async () => {
    signIn()
    await guess(10)
    expect(await ask(path, "test-code")).toBe("ok")
    expect(db.user.freeDebatesRemaining).toBe(0)
    db.user.freeDebateExpiresAt = new Date(0)
    expect(await ask(path, "test-code")).toBe("402 no_key")
  })

  it("still works when right and the limit's table is down", async () => {
    db.broken = ["createMany", "count", "deleteMany"]
    expect(await ask(path, "test-code")).toBe("ok")
    expect(await ask(path, "wrong")).toBe("402 no_key")
  })
})

describe("access codes across the routes", () => {
  it.each(["/api/chat", "/api/search", "/api/ocr"] as const)(
    "an own key sent to %s does not wait for the limit",
    async (path) => {
      expect(await ask(path, "old-code", ownKey)).toBe("ok")
      expect(db.calls).toEqual([])
    }
  )

  it("adds up guesses sent to different ones", async () => {
    for (let i = 0; i < 8; i++) await ask(paths[i % 4], `guess-${i}`)
    expect(await check("guess-8")).toBe(403)
    expect(await check("test-code")).toBe(200)
    expect(await check("guess-9")).toBe(403)
    expect(await check("test-code")).toBe(429)
  })

  it("an old code sent with every question does not lock its owner out", async () => {
    for (let i = 0; i < 12; i++) await Promise.all(paths.map((path) => ask(path, "old-code")))
    expect(await check("test-code")).toBe(200)
    for (const path of paths) expect(await ask(path, "test-code")).toBe("ok")
  })

  it("a made-up key does not hide guesses at a verdict", async () => {
    const madeUp = { userApiKeys: { gemini: "bad-key" } }
    expect(await ask("/api/consensus", "test-code", madeUp)).toBe("ok")
    expect(keysUsed).toContain("host-key")

    keysUsed = []
    for (let i = 0; i < 10; i++) await ask("/api/consensus", `guess-${i}`, madeUp)
    expect(await ask("/api/consensus", "test-code", madeUp)).not.toBe("ok")
    expect(keysUsed).not.toContain("host-key")
  })
})

describe("what the limit stores", () => {
  it("neither the code nor the address", async () => {
    await check("test-code")
    await guess(3)
    await guess(3, `2001:db8:1:2::1, ${edge}`)
    for (const path of paths) await ask(path, `secret-${path}`)
    expect(db.written.length).toBeGreaterThan(0)
    const stored = JSON.stringify(db.written).toLowerCase()
    for (const raw of ["test-code", "guess-", "secret-", "203.0.113.7", "2001:db8", edge]) {
      expect(stored).not.toContain(raw)
    }
  })

  it("leaves other rows in the table alone", async () => {
    const signInLink = {
      identifier: "someone@example.com",
      token: "link",
      expires: new Date(Date.now() + 86_400_000),
    }
    db.tokens = [signInLink]
    await guess(10)
    minutesLater(16)
    await check("test-code")
    expect(db.tokens).toContainEqual(signInLink)
  })

  it.each([["createMany"], ["count"], ["deleteMany"], ["createMany", "count", "deleteMany"]])(
    "still tells right from wrong when the database fails (%s)",
    async (...broken) => {
      db.broken = broken
      expect(await check("wrong")).toBe(403)
      expect(await check("test-code")).toBe(200)
    }
  )

  it("has no limit without a database", async () => {
    vi.stubEnv("DATABASE_URL", "")
    expect(await guess(12)).toEqual(times(12, 403))
    expect(await check("test-code")).toBe(200)
    for (const path of paths) expect(await ask(path, "test-code")).toBe("ok")
  })
})

describe("checkAccessCode in the browser", () => {
  it.each([
    [200, "ok"],
    [403, "wrong"],
    [429, "locked"],
    [400, "error"],
    [404, "error"],
    [500, "error"],
  ])("reads %i as %s", async (status, result) => {
    vi.stubGlobal("fetch", async () => new Response("{}", { status }))
    expect(await checkAccessCode("test-code")).toBe(result)
  })

  it("reads a network error as error", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("Failed to fetch")
    })
    expect(await checkAccessCode("test-code")).toBe("error")
  })

  it("agrees with the real route", async () => {
    vi.stubGlobal("fetch", (url: string, init: { body: string }) =>
      accessPOST(request(url, init.body))
    )
    expect(await checkAccessCode(" test-code ")).toBe("ok")
    expect(await checkAccessCode("wrong")).toBe("wrong")
    await guess(9)
    expect(await checkAccessCode("test-code")).toBe("locked")
  })
})
