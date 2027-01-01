"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { Message, Provider, Locale, ResponseLength } from "@/types"
import ChatBubble from "@/components/ChatBubble"
import WelcomeHero from "@/components/WelcomeHero"
import { SYSTEM_MESSAGES } from "@/hooks/useDebateEngine"
import { answersByVerdict } from "@/lib/verdict-answers"
import { holdAtTop } from "@/lib/verdict-scroll"

export default function ChatThread({
  messages,
  typingModels,
  isDebating,
  locale,
  responseLength,
  thinkHard = false,
  onSendMessage,
  onNewDiscussion,
  onCodeAccepted,
}: {
  messages: Message[]
  typingModels?: Provider[]
  isDebating?: boolean
  locale: Locale
  responseLength?: ResponseLength
  thinkHard?: boolean
  onSendMessage: (text: string) => void
  onNewDiscussion?: () => void
  onCodeAccepted?: () => void
}) {
  const bottomRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  // When true, the ResizeObserver follow-scroll yields to the verdict
  // scroll logic so it doesn't chase the SummaryCard to the bottom.
  const verdictScrollActiveRef = useRef(false)
  // A verdict card taller than the screen stays at the top while the page changes
  // height (answers fold, a phone is turned), until the reader scrolls.
  // Safari would slide past it.
  const heldVerdictRef = useRef<HTMLElement | null>(null)

  const hasMessages = messages.length > 0 || (typingModels && typingModels.length > 0)

  // Count user messages so we can detect "user just sent a new prompt".
  // We cannot rely on checking `messages[last].sender === 'user'` inside
  // the scroll effect because the debate engine dispatches the user
  // message AND the first AI placeholder synchronously, React batches
  // them, and by the time the effect runs the last sender is the AI
  // placeholder. Counting user messages and comparing against the
  // previous count survives that batch and is the real signal.
  const userMessageCount = useMemo(
    () => messages.reduce((n, m) => (m.sender === "user" ? n + 1 : n), 0),
    [messages]
  )
  const prevUserMessageCountRef = useRef(userMessageCount)

  const verdictAnswers = useMemo(() => answersByVerdict(messages), [messages])
  const [openRequest, setOpenRequest] = useState<{ id: string } | null>(null)

  const openAnswer = (id: string) => {
    const el = contentRef.current?.querySelector(`[data-message-id="${id}"]`)
    if (!el) return
    // Opening the answer grows the thread; keep the follow-scroll from pulling back to the bottom.
    verdictScrollActiveRef.current = true
    setTimeout(() => {
      verdictScrollActiveRef.current = false
    }, 1200)
    setOpenRequest({ id })
    el.scrollIntoView({ behavior: "smooth", block: "start" })
  }

  // Follow-scroll via ResizeObserver rather than chunk arrival: the smooth-stream
  // drain grows the bubble between chunks with no ChatThread re-render, which is
  // when chunk-driven scrolling lost the bottom. Gates on pre-growth distance
  // (>150px = user scrolled up; leave them alone).
  // scrollTop writes run with scroll-behavior forced to "auto" - inherited smooth
  // behavior turns each write into a ~300ms animation chasing a stale target.
  // Explicit scrollIntoView({behavior:"smooth"}) callers still animate (CSSOM).
  // Observes content.offsetHeight, not main.scrollHeight: the markdown flip
  // briefly shrinks scrollHeight and would reset the growth baseline.
  useEffect(() => {
    if (!hasMessages) return
    const main = bottomRef.current?.closest("main")
    const content = contentRef.current
    if (!main || !content) return
    // Override the inherited `scroll-behavior: smooth` for the lifetime
    // of this observer. Save whatever was there first so cleanup can
    // restore it if the effect ever re-runs.
    const prevScrollBehavior = main.style.scrollBehavior
    main.style.scrollBehavior = "auto"
    let prevContentH = content.offsetHeight
    const ro = new ResizeObserver(() => {
      const currContentH = content.offsetHeight
      if (heldVerdictRef.current) {
        // The card itself grows the thread as it lands; the smooth scroll is on its way to it.
        const landing = currContentH > prevContentH && verdictScrollActiveRef.current
        prevContentH = currContentH
        if (!landing) holdAtTop(main, heldVerdictRef.current)
        return
      }
      if (currContentH <= prevContentH) {
        prevContentH = currContentH
        return
      }
      // The gate has to use the PRE-growth distance from the bottom,
      // not the post-growth one. main.scrollHeight inside this callback
      // already reflects the new layout, so a naive
      // `scrollHeight - scrollTop - clientHeight` gives us distance
      // AFTER the growth. If a single observer fire represents a large
      // growth (new bubble inserted, code block rendered, tab-resume
      // catch-up flushes multiple line wraps), the post-growth distance
      // can exceed 150 even though the user was sitting at the bottom
      // when the growth started, and the follow-scroll would wrongly
      // drop them. Subtracting the growth delta recovers the distance
      // we had before the content grew, which is what the "was the
      // user near the bottom?" check is actually asking.
      const growthDelta = currContentH - prevContentH
      prevContentH = currContentH
      const preGrowthDistFromBottom =
        main.scrollHeight - main.scrollTop - main.clientHeight - growthDelta
      if (preGrowthDistFromBottom < 150 && !verdictScrollActiveRef.current) {
        // Plain scrollTop write. The inline scroll-behavior override
        // above ensures this lands instantly rather than animating.
        main.scrollTop = main.scrollHeight
      }
    })
    ro.observe(content)
    const release = () => {
      heldVerdictRef.current = null
    }
    const readerMoves = ["wheel", "touchmove", "pointerdown", "keydown"]
    readerMoves.forEach((e) => window.addEventListener(e, release, { passive: true }))
    return () => {
      ro.disconnect()
      readerMoves.forEach((e) => window.removeEventListener(e, release))
      main.style.scrollBehavior = prevScrollBehavior
    }
  }, [hasMessages])

  useEffect(() => {
    const lastMsg = messages[messages.length - 1]
    const userJustSent = userMessageCount > prevUserMessageCountRef.current
    prevUserMessageCountRef.current = userMessageCount
    const verdictJustAdded = lastMsg?.sender === "verdict"

    // When the final verdict card lands, scroll it into view.
    // On mobile the card is taller than the viewport, so scroll to the
    // TOP (block: "start"). On desktop the card fits, so scroll to
    // show the whole card (block: "end" keeps the bottom visible and
    // the top in view). The ResizeObserver yields meanwhile.
    const main = bottomRef.current?.closest("main")
    const verdictEl = verdictJustAdded
      ? main?.querySelector<HTMLElement>(`[data-message-id="${lastMsg.id}"]`)
      : null
    if (main && verdictEl) {
      const SCROLL_SETTLE_MS = 800
      const cardFits = verdictEl.offsetHeight <= main.clientHeight - 40
      verdictScrollActiveRef.current = true
      heldVerdictRef.current = cardFits ? null : verdictEl
      verdictEl.scrollIntoView({ behavior: "smooth", block: cardFits ? "end" : "start" })
      const timerId = setTimeout(() => {
        verdictScrollActiveRef.current = false
      }, SCROLL_SETTLE_MS)
      return () => {
        clearTimeout(timerId)
        verdictScrollActiveRef.current = false
        heldVerdictRef.current = null
      }
    }

    // User just hit send: always scroll to bottom smoothly. Matches
    // standard chat UX (ChatGPT, Claude) - the user's prompt lands at
    // the bottom and the first AI bubble streams into view from there.
    // Content-growth follow-scrolling during streaming is handled by
    // the ResizeObserver effect above, not here.
    if (userJustSent) {
      bottomRef.current?.scrollIntoView({ behavior: "smooth" })
    }
  }, [messages, userMessageCount])

  if (messages.length === 0 && !(typingModels && typingModels.length > 0)) {
    return (
      <div className="w-full">
        <WelcomeHero
          locale={locale}
          onSuggestionClick={onSendMessage}
          onCodeAccepted={onCodeAccepted}
        />
      </div>
    )
  }

  // Find the message currently being streamed for each typing provider.
  // Match the LAST message whose sender equals that provider, not every
  // message with that sender. Otherwise a prior round's bubble keeps the
  // caret when the next round streams into a new bubble.
  const typingMessageIds = new Set<string>()
  if (typingModels) {
    for (const model of typingModels) {
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].sender === model) {
          typingMessageIds.add(messages[i].id)
          break
        }
      }
    }
  }

  // Detect the "analyzing" phase: once the engine has dispatched the
  // analyzing divider (and its verdict skeleton), every AI bubble must
  // be fully rendered so the user doesn't see the last bubble still
  // visibly typing underneath the skeleton. Match against
  // SYSTEM_MESSAGES.analyzing for both locales so the copy lives in one
  // place.
  const analyzingInProgress = messages.some(
    (m) =>
      m.sender === "system" &&
      (m.content === SYSTEM_MESSAGES.analyzing("en") ||
        m.content === SYSTEM_MESSAGES.analyzing("ko"))
  )

  // A bubble should force-complete its smoothed stream only when the
  // analyzing phase has begun - the verdict skeleton card needs the
  // last bubble's tail drain out of the way to avoid overlap.
  //
  // The earlier "snap on mid-debate handoff" behavior is gone: the
  // debate engine now awaits waitForDrain(id) in drain-registry between
  // models, so the next bubble never takes over while the previous one
  // is still visibly typing. Dropping the handoff snap is what lets
  // non-Claude providers actually type through their full content.

  return (
    <div className="px-4 py-6" role="log">
      <div ref={contentRef} className="max-w-3xl mx-auto w-full flex flex-col">
        {messages.map((msg) => (
          <ChatBubble
            key={msg.id}
            message={msg}
            isTyping={typingMessageIds.has(msg.id)}
            isDebating={isDebating}
            // Force this bubble's smoothed stream to snap to full only
            // during the analyzing phase, so the verdict skeleton can
            // take over cleanly. Mid-debate handoffs are handled by the
            // engine's waitForDrain - no force-complete needed there.
            forceCompleteForAnalysis={analyzingInProgress && !typingMessageIds.has(msg.id)}
            locale={locale}
            responseLength={responseLength}
            thinkHard={thinkHard}
            onNewDiscussion={onNewDiscussion}
            answers={verdictAnswers.get(msg.id)}
            onOpenAnswer={openAnswer}
            openRequest={openRequest}
          />
        ))}
        <div ref={bottomRef} className="h-4" />
      </div>
    </div>
  )
}
