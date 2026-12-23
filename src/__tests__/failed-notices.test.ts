/** Only the app's own notices are failed rows; an answer that uses the same words still counts. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Message, Provider } from "@/types"

vi.mock("@/lib/prisma", () => ({ prisma: {} }))

import { NextRequest } from "next/server"
import { POST as consensusPOST } from "@/app/api/consensus/route"
import { SYSTEM_MESSAGES, getApiMessages, providerFailureCopy } from "@/hooks/useDebateEngine"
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
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) => new Response("{}", { status: 500 })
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
