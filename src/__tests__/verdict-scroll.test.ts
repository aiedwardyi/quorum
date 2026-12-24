import { createElement } from "react"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import ChatBubble from "@/components/ChatBubble"
import ChatThread from "@/components/ChatThread"
import type { Message } from "@/types"

const thread = vi.hoisted(() => ({
  refs: [] as { current: unknown }[],
  effects: [] as (() => void)[],
}))

vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>()
  return {
    ...actual,
    useRef: <T>(initial: T) => {
      const ref = actual.useRef(initial)
      thread.refs.push(ref)
      return ref
    },
    useEffect: (run: () => void) => void thread.effects.push(run),
  }
})

const verdict: Message = {
  id: "verdict-1",
  sender: "verdict",
  displayName: "Verdict",
  content: "File today.",
  timestamp: new Date(0),
  verdictData: {
    recommendedAnswer: "File today.",
    voteSplit: "4/4 unanimous",
    confidence: 92,
    reasons: ["The medicine runs out before the reset."],
    minorityView: "None.",
    oppositeCase: "The plan changes.",
  },
}

describe("verdict card", () => {
  // ChatThread measures the card the moment it lands. A loading box in its
  // place gets measured instead, and the page stops at the wrong spot.
  it("is there in full on its first render", () => {
    const html = renderToString(createElement(ChatBubble, { message: verdict }))
    expect(html).toContain("Final Verdict")
    expect(html).toContain("The medicine runs out before the reset.")
  })
})

describe("a verdict taller than the screen", () => {
  const HEADER = 80
  const CARD = 1300
  /** Heights of the answers, the card under them and the chat area, and how far down the page is. */
  let answers: number
  let cardHeight: number
  let view: number
  let scrolled: number
  let resized: () => void

  const end = () => answers + cardHeight - view
  const main = {
    style: {},
    get clientHeight() {
      return view
    },
    get scrollHeight() {
      return answers + cardHeight
    },
    get scrollTop() {
      return scrolled
    },
    set scrollTop(y: number) {
      scrolled = Math.min(y, end())
    },
    getBoundingClientRect: () => ({ top: HEADER }),
    querySelector: () => card,
  }
  const card = {
    offsetHeight: CARD,
    getBoundingClientRect: () => ({ top: HEADER + answers - scrolled }),
    scrollIntoView: () => void setTimeout(() => (main.scrollTop = answers), 300),
  }
  const cardTop = () => card.getBoundingClientRect().top - HEADER

  /** Lands the verdict under answers read to their end, and waits this long. */
  function land(screen: { answers: number; view: number }, wait = 1000) {
    ;({ answers, view } = screen)
    cardHeight = 0
    scrolled = end()
    const messages: Message[] = [
      { ...verdict, id: "user-1", sender: "user", content: "File now?", verdictData: undefined },
      verdict,
    ]
    renderToString(createElement(ChatThread, { messages, locale: "en", onSendMessage: () => {} }))
    const [bottom, content] = thread.refs
    bottom.current = { closest: () => main }
    content.current = {
      get offsetHeight() {
        return answers + cardHeight
      },
    }
    vi.stubGlobal("window", new EventTarget())
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          resized = callback
        }
        observe() {}
        disconnect() {}
      }
    )
    const [follow, bringIn] = thread.effects
    follow()
    cardHeight = CARD
    bringIn()
    resized()
    vi.advanceTimersByTime(wait)
  }

  /** The page changes height, and the browser stops it at its new end, as Safari does. */
  function reflow(screen: { answers: number; view?: number }) {
    ;({ answers, view = view } = screen)
    scrolled = Math.min(scrolled, end())
    resized()
  }

  beforeEach(() => {
    thread.refs = []
    thread.effects = []
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it("comes in with a smooth scroll", () => {
    land({ answers: 2400, view: 600 }, 0)
    expect(cardTop()).toBe(600)
    vi.advanceTimersByTime(300)
    expect(cardTop()).toBe(0)
  })

  it("stays at the top of the screen while the answers above it fold", () => {
    land({ answers: 2400, view: 600 })
    for (const folded of [2000, 1500, 700]) {
      reflow({ answers: folded })
      expect(cardTop()).toBe(0)
    }
  })

  it("stays at the top of the screen when the phone is turned", () => {
    land({ answers: 900, view: 300 })
    reflow({ answers: 1600, view: 600 })
    expect(cardTop()).toBe(0)
  })

  it("stays at the top of the screen when it is nearly as tall and the page grows", () => {
    land({ answers: 900, view: CARD - 20 })
    reflow({ answers: 1100 })
    expect(cardTop()).toBe(0)
  })

  it("lets go once the reader scrolls", () => {
    land({ answers: 2400, view: 600 })
    window.dispatchEvent(new Event("wheel"))
    main.scrollTop = 1800
    for (const other of [2300, 2500]) {
      reflow({ answers: other })
      expect(scrolled).toBe(1800)
    }
  })
})
