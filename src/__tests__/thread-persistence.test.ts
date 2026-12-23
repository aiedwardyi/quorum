import { createElement } from "react"
import { renderToString } from "react-dom/server"
import { afterEach, describe, it, expect, vi } from "vitest"
import ChatPage from "@/app/page"
import { SYSTEM_MESSAGES } from "@/hooks/useDebateEngine"
import {
  buildSaveMessages,
  shouldAutoSave,
  type useThreadPersistence,
} from "@/hooks/useThreadPersistence"
import type { Message, VerdictResult } from "@/types"

const page = vi.hoisted(() => ({
  effects: [] as { run: () => void; deps?: unknown[] }[],
  dispatch: vi.fn(),
  persistence: null as unknown,
}))

vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useEffect: (run: () => void, deps?: unknown[]) => page.effects.push({ run, deps }),
}))
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams("thread=thread-1"),
  useRouter: () => ({ replace: vi.fn() }),
}))
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: { user: { id: "u1" } }, status: "authenticated" }),
}))
vi.mock("@/hooks/useDebateEngine", async (original) => {
  const actual = await original<typeof import("@/hooks/useDebateEngine")>()
  return {
    ...actual,
    useDebateEngine: () => ({
      state: actual.reducer({ activeModels: [] } as never, { type: "RESET" }),
      dispatch: page.dispatch,
      handleReset: vi.fn(),
    }),
  }
})
vi.mock("@/hooks/useThreadPersistence", async (original) => {
  const actual = await original<typeof import("@/hooks/useThreadPersistence")>()
  return {
    ...actual,
    useThreadPersistence: () => (page.persistence = actual.useThreadPersistence()),
  }
})
vi.mock("@/components/Header", () => ({ default: () => null, leaveDebateStrings: { en: {} } }))
vi.mock("@/components/MessageInput", () => ({ default: () => null }))

const makeMsg = (sender: string, content: string, index: number): Message => ({
  id: `${sender}-${index}`,
  sender: sender as Message["sender"],
  displayName: sender,
  content,
  timestamp: new Date(),
})

describe("buildSaveMessages", () => {
  it("maps messages to DB format with orderIndex starting from offset", () => {
    const msgs = [makeMsg("user", "hello", 0), makeMsg("gemini", "hi there", 1)]
    const result = buildSaveMessages(msgs, 0)
    expect(result).toEqual([
      { sender: "user", displayName: "user", content: "hello", orderIndex: 0 },
      { sender: "gemini", displayName: "gemini", content: "hi there", orderIndex: 1 },
    ])
  })

  it("applies offset for incremental saves", () => {
    const msgs = [makeMsg("claude", "response", 0)]
    const result = buildSaveMessages(msgs, 5)
    expect(result).toEqual([
      { sender: "claude", displayName: "claude", content: "response", orderIndex: 5 },
    ])
  })

  it("returns empty array for empty input", () => {
    expect(buildSaveMessages([], 0)).toEqual([])
  })
})

describe("shouldAutoSave", () => {
  it("returns false when not logged in", () => {
    expect(shouldAutoSave(false, null)).toBe(false)
  })

  it("returns false when no thread id", () => {
    expect(shouldAutoSave(true, null)).toBe(false)
  })

  it("returns true when logged in with thread id", () => {
    expect(shouldAutoSave(true, "thread-123")).toBe(true)
  })

  it("returns false when threadId is an empty string", () => {
    expect(shouldAutoSave(true, "")).toBe(false)
  })
})

describe("buildSaveMessages - additional cases", () => {
  it("maps multiple messages with non-zero offset", () => {
    const msgs = [
      makeMsg("user", "follow-up question", 0),
      makeMsg("gemini", "gemini reply", 1),
      makeMsg("claude", "claude reply", 2),
    ]
    const result = buildSaveMessages(msgs, 10)
    expect(result).toHaveLength(3)
    expect(result[0].orderIndex).toBe(10)
    expect(result[1].orderIndex).toBe(11)
    expect(result[2].orderIndex).toBe(12)
    expect(result[0].content).toBe("follow-up question")
    expect(result[2].sender).toBe("claude")
  })
})

describe("reopened thread", () => {
  afterEach(() => vi.unstubAllGlobals())

  const verdict = (answer: string): VerdictResult => ({
    recommendedAnswer: answer,
    voteSplit: "2/2",
    confidence: 80,
    reasons: [],
    minorityView: "",
    oppositeCase: "",
  })

  const debate = (n: number): Message[] => [
    makeMsg("user", `question ${n}`, 0),
    makeMsg("claude", `claude ${n}`, 1),
    makeMsg("system", SYSTEM_MESSAGES.round("en", 2), 2),
    makeMsg("gpt", `gpt ${n}`, 3),
    makeMsg("system", SYSTEM_MESSAGES.analyzing(n % 2 ? "en" : "ko"), 4),
    makeMsg("verdict", `verdict ${n}`, 5),
  ]

  // Stands in for the thread routes, including the unique (threadId, orderIndex) skip.
  function stubThreadApi() {
    const rows = new Map(buildSaveMessages(debate(1), 0).map((m) => [m.orderIndex, m]))
    const verdicts = [{ recommendation: "verdict 1", afterMessageIndex: 5 }]
    vi.stubGlobal("localStorage", { getItem: () => null })
    vi.stubGlobal("fetch", async (url: string, init?: { body: string }) => {
      const body = init && JSON.parse(init.body)
      if (url.endsWith("/messages")) {
        for (const m of body.messages) if (!rows.has(m.orderIndex)) rows.set(m.orderIndex, m)
      } else if (url.endsWith("/verdicts")) {
        verdicts.push(body)
      }
      const messages = [...rows.values()].map((m) => ({ ...m, id: m.orderIndex, createdAt: 0 }))
      return Response.json({ id: "thread-1", version: 0, status: "complete", messages, verdicts })
    })
    return rows
  }

  async function reopen() {
    page.effects.length = 0
    page.dispatch.mockClear()
    renderToString(createElement(ChatPage))
    page.effects.find((e) => e.deps?.includes("thread-1"))?.run()
    const hydrated = await vi.waitFor(() => {
      const action = page.dispatch.mock.calls.find(([a]) => a.type === "HYDRATE_THREAD")?.[0]
      expect(action).toBeDefined()
      return action.messages as Message[]
    })
    const persistence = page.persistence as ReturnType<typeof useThreadPersistence>
    return { hydrated, persistence }
  }

  it("saves every later question and keeps each verdict on its own card", async () => {
    const rows = stubThreadApi()
    for (const n of [2, 3, 4]) {
      const { hydrated, persistence } = await reopen()
      const messages = [...hydrated, ...debate(n)]
      await persistence.saveMessages(messages)
      await persistence.saveVerdict(verdict(`verdict ${n}`), messages.length - 1)
    }

    const saved = [...rows.values()].map((m) => m.content)
    expect(saved).toEqual([1, 2, 3, 4].flatMap((n) => debate(n).map((m) => m.content)))

    const { hydrated } = await reopen()
    const cards = hydrated.filter((m) => m.sender === "verdict")
    expect(cards.map((m) => m.verdictData?.recommendedAnswer)).toEqual(cards.map((m) => m.content))
    const analyzing = [SYSTEM_MESSAGES.analyzing("en"), SYSTEM_MESSAGES.analyzing("ko")]
    expect(hydrated.some((m) => analyzing.includes(m.content))).toBe(false)
  })
})
