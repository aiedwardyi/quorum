/** Only the app's own notices are failed rows; an answer that uses the same words still counts. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Message, Provider } from "@/types"

vi.mock("@/lib/prisma", () => ({ prisma: {} }))

import { NextRequest } from "next/server"
import { POST as consensusPOST } from "@/app/api/consensus/route"
import {
  SYSTEM_MESSAGES,
  canAskForVerdict,
  consensusFailureMessage,
  getApiMessages,
  providerFailureCopy,
} from "@/hooks/useDebateEngine"
import { answersByVerdict } from "@/lib/verdict-answers"
import { countParticipatingModels, isFailedPanelistRow } from "@/lib/vote-split"

const row = (sender: Message["sender"], content: string): Message => ({
  id: sender,
  sender,
  displayName: sender,
  content,
  timestamp: new Date(0),
})

const question = row("user", "Honda or Ford?")
const answers: [string, Message][] = [
  [
    "couldn't start:",
    row("claude", "Buy the Honda. The Ford in your notes couldn't start: twice last winter."),
  ],
  [
    "시작하지 못했어요",
    row("gpt", "혼다를 사세요. 포드는 지난겨울에 두 번이나 시동을 시작하지 못했어요. 위험합니다."),
  ],
  [
    "a closing couldn't reply this round",
    row("gemini", "Pick the Honda. The Ford dealer you emailed couldn't reply this round."),
  ],
  [
    "a closing 답하지 못했어요",
    row("perplexity", "혼다를 고르세요. 포드 딜러가 이번 라운드에 답하지 못했어요."),
  ],
]

describe("answers that use a notice's words", () => {
  it.each(answers)("an answer with %s is a real answer", (_words, answer) => {
    expect(isFailedPanelistRow(answer)).toBe(false)
  })

  it("they count as replies and the next round sees them", () => {
    const thread = [question, ...answers.map(([, answer]) => answer)]
    expect(countParticipatingModels(thread)).toBe(4)
    expect(getApiMessages(thread)).toEqual(thread)
  })

  describe("in the verdict", () => {
    const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
      async () => new Response("{}", { status: 500 })
    )

    beforeEach(() => {
      vi.stubEnv("GEMINI_API_KEY", "host-key")
      vi.stubEnv("DATABASE_URL", "")
      vi.stubGlobal("fetch", fetchMock)
      vi.spyOn(console, "log").mockImplementation(() => {})
      vi.spyOn(console, "error").mockImplementation(() => {})
      fetchMock.mockClear()
    })

    afterEach(() => {
      vi.unstubAllEnvs()
      vi.unstubAllGlobals()
      vi.restoreAllMocks()
    })

    const verdictPrompt = async (messages: Message[]) => {
      await consensusPOST(
        new NextRequest("http://localhost/api/consensus", {
          method: "POST",
          body: JSON.stringify({ messages }),
        })
      )
      const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? "{}"))
      return String(body.contents?.[0].parts[0].text)
    }

    it("the verdict model reads all four and is told four replied", async () => {
      const prompt = await verdictPrompt([question, ...answers.map(([, answer]) => answer)])
      expect(prompt).toContain("4 model(s) produced a real reply")
      for (const [, answer] of answers) expect(prompt).toContain(answer.content)
    })

    it("two such answers are enough for a verdict", async () => {
      const prompt = await verdictPrompt([question, answers[0][1], answers[1][1]])
      expect(prompt).toContain("2 model(s) produced a real reply")
    })
  })
})

describe("the app's own notices", () => {
  const providers: Provider[] = ["gemini", "perplexity", "claude", "gpt"]
  const names = { gemini: "Gemini", perplexity: "Perplexity", claude: "Claude", gpt: "GPT" }

  it.each(providers)("everything %s can show on a failure is a failed row", (provider) => {
    for (const locale of ["en", "ko"] as const) {
      for (const notice of [
        SYSTEM_MESSAGES.emptyResponse(locale, provider),
        SYSTEM_MESSAGES.providerConfigError(locale, provider),
        providerFailureCopy("Unexpected token in JSON at position 1", locale, provider),
        providerFailureCopy("API error: 500", locale, provider),
      ]) {
        expect(isFailedPanelistRow(row(provider, notice))).toBe(true)
      }
    }
  })

  // Literal text on purpose: saved chats hold these words and no failed mark.
  it.each(providers)("notices already saved for %s still match", (provider) => {
    for (const saved of [
      "Response cancelled.",
      `${names[provider]} timed out.`,
      `${names[provider]} couldn't reply this round.`,
      `${names[provider]}가 이번 라운드에 답하지 못했어요.`,
      `${names[provider]} couldn't start: Vertex credentials JSON is invalid or truncated. Put GOOGLE_APPLICATION_CREDENTIALS_JSON on one line, or wrap the JSON in single quotes.`,
      `${names[provider]}를 시작하지 못했어요. Vertex 자격 증명 JSON이 잘못됐거나 잘렸습니다. .env.local의 GOOGLE_APPLICATION_CREDENTIALS_JSON을 한 줄로 쓰거나 작은따옴표로 감싸 주세요.`,
    ]) {
      expect(isFailedPanelistRow(row(provider, saved))).toBe(true)
    }
  })
})

describe("a second question", () => {
  const first = [question, row("claude", "Honda."), row("gpt", "Honda."), row("verdict", "Honda.")]
  const thread = [...first, row("user", "And for a family of six?")]

  it.each([
    ["too long", "This chat is too long for one question. Start a new one or attach less."],
    ["unanswered", "GPT couldn't reply this round."],
  ])("gets no verdict from the earlier answers when it is %s", (_why, notice) => {
    expect(canAskForVerdict([...thread, row("claude", notice), row("gpt", notice)])).toBe(false)
  })

  it("gets one from a single new answer", () => {
    expect(canAskForVerdict([...thread, row("claude", "Take the Odyssey.")])).toBe(true)
  })

  it("does not change the first: two answers make a verdict, one does not", () => {
    expect(canAskForVerdict(first.slice(0, 3))).toBe(true)
    expect(canAskForVerdict(first.slice(0, 2))).toBe(false)
  })
})

describe("a chat that is too long", () => {
  const notices = {
    en: "This chat is too long for one question. Start a new one or attach less.",
    ko: "이 대화는 한 번에 질문하기에 너무 길어요. 새 대화를 시작하거나 첨부를 줄여 주세요.",
  }

  it.each(["en", "ko"] as const)(
    "says so in place of the answer and the verdict (%s)",
    async (l) => {
      expect(providerFailureCopy("prompt_too_long", l, "gpt")).toBe(notices[l])
      const refused = Response.json({ error: "prompt_too_long" }, { status: 413 })
      expect(await consensusFailureMessage(refused, l)).toBe(notices[l])
    }
  )

  it.each(["en", "ko"] as const)("the saved notice is never an answer (%s)", (l) => {
    const notice = row("gpt", notices[l])
    const thread = [question, row("claude", "Honda."), notice]
    expect(isFailedPanelistRow(notice)).toBe(true)
    expect(countParticipatingModels(thread)).toBe(1)
    expect(getApiMessages(thread)).not.toContain(notice)
    const verdict = row("verdict", "Honda.")
    const answers = answersByVerdict([...thread, verdict]).get(verdict.id)
    expect(answers?.map((a) => a.provider)).toEqual(["claude"])
  })
})
