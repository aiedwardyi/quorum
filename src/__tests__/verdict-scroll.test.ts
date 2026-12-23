import { createElement } from "react"
import { renderToString } from "react-dom/server"
import { describe, expect, it } from "vitest"
import ChatBubble from "@/components/ChatBubble"
import { holdAtTop } from "@/lib/verdict-scroll"
import type { Message } from "@/types"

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

  // Safari stops the page at its new end when the answers fold, before its own
  // scroll anchoring runs.
  it("stays at the top of the screen while the answers above it fold", () => {
    const VIEW = 600
    const CARD = 1300
    let answers = 2400
    let scrolled = answers
    const scroller = {
      getBoundingClientRect: () => ({ top: 80 }),
      get scrollTop() {
        return scrolled
      },
      set scrollTop(y: number) {
        scrolled = Math.min(y, answers + CARD - VIEW)
      },
    } as unknown as HTMLElement
    const card = {
      getBoundingClientRect: () => ({ top: 80 + answers - scrolled }),
    } as unknown as HTMLElement

    for (const folded of [2000, 1500, 700]) {
      answers = folded
      scrolled = Math.min(scrolled, answers + CARD - VIEW)
      holdAtTop(scroller, card)
      expect(answers - scrolled).toBe(0)
    }
  })
})
