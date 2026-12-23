import { createElement } from "react"
import { renderToString } from "react-dom/server"
import { describe, expect, it } from "vitest"
import ChatBubble from "@/components/ChatBubble"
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
})
