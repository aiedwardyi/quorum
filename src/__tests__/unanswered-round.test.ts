/** How many verdicts a debate asks for, and which one it ends on. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Message, Provider } from "@/types"

// Just enough of React to run the hook: state lives here, and calling the hook again re-renders it.
const { react, cells } = vi.hoisted(() => {
  const cells = { values: [] as unknown[], next: 0 }
  const cell = <T>(initial: T): T => {
    const at = cells.next++
    if (!(at in cells.values)) cells.values[at] = initial
    return cells.values[at] as T
  }
  const react = {
    useRef: <T>(current: T) => cell({ current }),
    useCallback: <T>(fn: T) => fn,
    useEffect: (run: () => void) => run(),
    useReducer: <S, A>(reducer: (state: S, action: A) => S, initial: S) => {
      const held = cell({ state: initial })
      return [held.state, (action: A) => void (held.state = reducer(held.state, action))]
    },
  }
  return { react, cells }
})

vi.mock("react", () => react)
vi.mock("@/lib/drain-registry", () => ({ waitForDrain: async () => {} }))

import { SYSTEM_MESSAGES, useDebateEngine } from "@/hooks/useDebateEngine"

const PANEL: Provider[] = ["perplexity", "claude", "gpt", "gemini"]
const TOO_LONG = "This chat is too long for one question. Start a new one or attach less."

type Body = {
  messages: Message[]
  provider: Provider
  phase: string
  sources?: unknown[]
  thinkHard?: boolean
}
let chats: Body[]
let verdicts: Body[]
/** Whether a seat answers, by its request number (four a round). */
let answers: (body: Body, round: number) => boolean
/** Status of each verdict request in order; 200 past the end. */
let verdictStatus: number[]
/** Runs while a verdict is being written. */
let duringVerdict: () => void
/** Runs once a verdict's headers are in and its body is still coming. */
let duringDownload: () => void
let found: unknown[]
/** The web search is done once this is. */
let searching: Promise<void>
let thinkHard: boolean

function Page() {
  return useDebateEngine({
    locale: "en",
    responseLength: "medium",
    maxRounds: 3,
    isAnonymous: false,
    thinkHard,
  })
}

const render = () => {
  cells.next = 0
  return Page()
}

/** Sends one question to the panel and returns the thread as the page shows it. */
async function ask(text: string) {
  await render().handleSendRef.current(text, "all", PANEL)
  // Lets a verdict from between the rounds land.
  await new Promise((resolve) => setTimeout(resolve, 0))
  const { state } = render()
  const shown = (sender: Message["sender"]) =>
    state.messages.filter((m) => m.sender === sender && m.content).map((m) => m.content)
  return { state, notes: shown("system"), cards: shown("verdict") }
}

const refused = { status: 413, error: "prompt_too_long" }

beforeEach(() => {
  cells.values = []
  chats = []
  verdicts = []
  answers = () => true
  verdictStatus = []
  duringVerdict = () => {}
  duringDownload = () => {}
  found = [{ title: "A", url: "https://a.com/", snippet: "a" }]
  searching = Promise.resolve()
  thinkHard = false
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Body
    if (url === "/api/search") {
      await searching
      return Response.json({ sources: found })
    }
    if (url === "/api/consensus") {
      const nth = verdicts.push(body)
      duringVerdict()
      const status = verdictStatus[nth - 1] ?? 200
      if (status === 402) return Response.json({ error: "host_budget_exceeded" }, { status })
      if (status !== 200) return Response.json({ error: "failed" }, { status })
      const verdict = JSON.stringify({
        recommendedAnswer: `Verdict ${nth}.`,
        voteSplit: "4/4 unanimous",
        confidence: 80,
        reasons: ["Cheaper"],
        minorityView: "Red.",
        oppositeCase: "Ten seats.",
      })
      const download = new ReadableStream(
        {
          pull: (body) => {
            duringDownload()
            body.enqueue(new TextEncoder().encode(verdict))
            body.close()
          },
        },
        { highWaterMark: 0 }
      )
      return new Response(download)
    }
    const round = Math.floor(chats.push(body) / PANEL.length - 0.01) + 1
    if (!answers(body, round)) {
      return Response.json({ error: refused.error }, { status: refused.status })
    }
    const content = `${body.provider} in round ${round}`
    return new Response(`data: ${JSON.stringify({ done: true, content })}\n\n`)
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("a later round nobody answers", () => {
  beforeEach(() => {
    answers = (_body, round) => round === 1
  })

  it("asks for no other verdict and announces no round after it", async () => {
    const { state, notes, cards } = await ask("Blue or red?")
    expect(chats).toHaveLength(8)
    expect(state.messages.filter((m) => m.content === TOO_LONG)).toHaveLength(4)
    expect(verdicts).toHaveLength(1)
    expect(notes).toEqual(["Round 2"])
    expect(cards).toEqual(["Verdict 1."])
    expect(state.verdict?.recommendedAnswer).toBe("Verdict 1.")
    expect(state.showSummary).toBe(true)
  })

  it.each([402, 413])("keeps the verdict it has when another would get %i", async (status) => {
    verdictStatus = [200, status, status]
    const { notes, cards } = await ask("Blue or red?")
    expect(cards).toEqual(["Verdict 1."])
    expect(notes).toEqual(["Round 2"])
  })

  it("says why once when the only verdict was refused", async () => {
    verdictStatus = [402, 402, 402]
    const { notes, cards } = await ask("Blue or red?")
    expect(verdicts).toHaveLength(1)
    expect(cards).toEqual([])
    expect(notes).toEqual(["Round 2", expect.stringContaining("free debates are maxed out")])
  })

  it("asks again when that verdict failed", async () => {
    verdictStatus = [500]
    const { cards } = await ask("Blue or red?")
    expect(verdicts).toHaveLength(2)
    expect(cards).toEqual(["Verdict 2."])
  })

  describe("in think hard", () => {
    beforeEach(() => {
      thinkHard = true
    })

    it("still asks once more with the web sources", async () => {
      const { cards } = await ask("Blue or red?")
      expect(verdicts.map((v) => v.sources?.length ?? 0)).toEqual([0, 1])
      expect(cards).toEqual(["Verdict 2."])
    })

    it("and without them, since the one it has was a fast check", async () => {
      found = []
      const { cards } = await ask("Blue or red?")
      expect(verdicts.map((v) => v.thinkHard ?? false)).toEqual([false, true])
      expect(cards).toEqual(["Verdict 2."])
    })

    it.each([402, 413])("keeps the first verdict when that one gets %i", async (status) => {
      verdictStatus = [200, status, status, status, status]
      const { notes, cards } = await ask("Blue or red?")
      expect(cards).toEqual(["Verdict 1."])
      expect(notes).toEqual(["Round 2"])
    })
  })
})

it("a round only one AI answers is the last, with one verdict on its answer", async () => {
  answers = (body, round) => round === 1 || body.provider === "gpt"
  const { notes, cards } = await ask("Blue or red?")
  expect(notes).toEqual(["Round 2"])
  expect(verdicts.map((v) => v.messages.length)).toEqual([5, 6])
  expect(cards).toEqual(["Verdict 2."])
})

it("a follow-up only one AI answers gets one verdict and no second round", async () => {
  await ask("Blue or red?")
  verdicts = []
  chats = []
  answers = (body) => body.provider === "gpt"
  const { notes, cards } = await ask("And for ten seats?")
  expect(chats).toHaveLength(4)
  expect(verdicts).toHaveLength(1)
  expect(notes).toEqual(["Round 2", "Round 3"])
  expect(cards).toEqual(["Verdict 3.", "Verdict 1."])
})

it("three answered rounds still get a verdict each", async () => {
  const { notes, cards } = await ask("Blue or red?")
  expect(chats.map((c) => c.phase)).toEqual([
    ...PANEL.map(() => "opening"),
    ...PANEL.map(() => "rebuttal"),
    ...PANEL.map(() => "rebuttal"),
  ])
  expect(verdicts.map((v) => v.messages.length)).toEqual([5, 9, 13])
  expect(notes).toEqual(["Round 2", "Round 3"])
  expect(cards).toEqual(["Verdict 3."])
})

it("in think hard the checks between rounds stay fast, and only the last verdict thinks", async () => {
  thinkHard = true
  const { cards } = await ask("Blue or red?")
  expect(chats.every((c) => c.thinkHard)).toBe(true)
  expect(verdicts.map((v) => v.thinkHard ?? false)).toEqual([false, false, true])
  expect(cards).toEqual(["Verdict 3."])
})

describe("Stop", () => {
  it("while the last verdict is written keeps that one and asks for no other", async () => {
    duringVerdict = () => {
      if (verdicts.length !== 3) return
      render().handleStop()
      expect(render().state.isDebating).toBe(false)
    }
    const { state, notes, cards } = await ask("Blue or red?")
    expect(verdicts).toHaveLength(3)
    expect(cards).toEqual(["Verdict 3."])
    expect(notes).toEqual(["Round 2", "Round 3"])
    expect(state.showSummary).toBe(true)
  })

  it("then a new chat while the verdict downloads leaves that chat empty", async () => {
    duringDownload = () => {
      if (verdicts.length !== 3) return
      render().handleStop()
      render().handleReset()
    }
    const { state } = await ask("Blue or red?")
    expect(verdicts).toHaveLength(3)
    expect(state.messages).toEqual([])
    expect(state.verdict).toBeNull()
  })

  it("then a new chat before the web sources are in pays for no verdict", async () => {
    thinkHard = true
    let searched = () => {}
    searching = new Promise((resolve) => (searched = resolve))
    const asked = ask("Blue or red?")
    await vi.waitFor(() => {
      const { messages } = render().state
      expect(messages.map((m) => m.content)).toContain(SYSTEM_MESSAGES.analyzing("en"))
    })
    render().handleStop()
    render().handleReset()
    searched()
    const { state } = await asked
    expect(verdicts.map((v) => v.thinkHard ?? false)).toEqual([false, false])
    expect(state.messages).toEqual([])
  })

  it("during the answers still asks for one on what is there", async () => {
    answers = (_body, round) => {
      if (round === 2) render().handleStop()
      return true
    }
    const { state, cards } = await ask("Blue or red?")
    expect(verdicts.map((v) => v.messages.length)).toEqual([5, 5])
    expect(cards).toEqual(["Verdict 2."])
    expect(state.isDebating).toBe(false)
  })
})
