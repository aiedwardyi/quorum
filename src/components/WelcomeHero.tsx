"use client"

import type { CSSProperties } from "react"
import { useEffect, useState } from "react"
import { motion } from "framer-motion"
import { useSession } from "next-auth/react"
import { ChevronDown, Eye, EyeOff, KeyRound } from "lucide-react"
import { Provider, Locale, USER_API_KEY_PROVIDERS } from "@/types"
import { authEnabled } from "@/lib/deploy-config"
import {
  accessCodeCopy,
  checkAccessCode,
  getAccessCode,
  getClientKey,
  isFirstRunKeyless,
  setAccessCode,
  setClientKey,
  shouldUseClientKeys,
} from "@/lib/client-api-keys"
import QuorumMark from "@/components/QuorumMark"

const suggestions = {
  en: [
    "Should I learn to code or learn to vibe code in 2026?",
    "Should I lease or buy my next car?",
    "What's the best way to price my product?",
    "Is AI going to replace most jobs in the next 10 years?",
  ],
  ko: [
    "2026년에 코딩을 배워야 할까요, 바이브 코딩을 배워야 할까요?",
    "다음 차는 리스가 나을까요, 구매가 나을까요?",
    "제품 가격을 책정하는 가장 좋은 방법은 무엇인가요?",
    "AI가 앞으로 10년 안에 대부분의 일자리를 대체할까요?",
  ],
}

const tryMeLabel = { en: "Try me", ko: "클릭해 보세요" }

const freeDebateHint = {
  en: {
    signin: "Sign in with Google - your first debate is free",
    ready: "Your free debate is ready - no API keys needed",
  },
  ko: {
    signin: "Google로 로그인하면 첫 토론이 무료예요",
    ready: "무료 토론이 준비돼 있어요 - API 키 없이 시작하세요",
  },
}

const translations = {
  en: {
    title: "Quorum",
    subtitle: "A decision assistant, not a group chat",
    description:
      "Ask once. Four models answer on their own first, then argue if you add rounds. You get a recommendation, the vote split, and the strongest objection.",
  },
  ko: {
    title: "Quorum",
    subtitle: "그룹 채팅이 아니라 의사결정 도구",
    description:
      "한 번만 질문하세요. 네 모델이 먼저 각자 답하고, 라운드를 늘리면 반박합니다. 추천과 표 갈림, 가장 강한 반론을 받습니다.",
  },
}

const byokCopy = {
  en: {
    toggle: "Use a code or your own keys",
    hide: "Hide",
    codeTitle: "Have a code?",
    code: "Access code",
    useCode: "Use code",
    or: "or use your own keys",
    storage:
      "Keys stay in this browser's localStorage. They are sent to the server only to call that provider, and are not saved there.",
    geminiNote:
      "The verdict is written by Gemini, so paste a Gemini key even if you only want other models on the panel.",
    save: "Save keys",
    saved: "Saved",
    showKey: "Show key",
    hideKey: "Hide key",
  },
  ko: {
    toggle: "코드 또는 내 API 키 사용",
    hide: "숨기기",
    codeTitle: "코드가 있나요?",
    code: "액세스 코드",
    useCode: "코드 사용",
    or: "또는 내 API 키 사용",
    storage:
      "키는 이 브라우저 localStorage에 저장됩니다. 해당 모델을 호출할 때만 서버로 보내며, 서버에는 저장되지 않습니다.",
    geminiNote: "합의는 Gemini가 작성합니다. 다른 모델만 쓰더라도 Gemini 키를 넣어 주세요.",
    save: "키 저장",
    saved: "저장됨",
    showKey: "키 보기",
    hideKey: "키 숨기기",
  },
}

const modelMeta: Record<Provider, { label: string; color: string; glow: string }> = {
  gemini: { label: "Gemini", color: "#3186FF", glow: "rgba(49, 134, 255, 0.3)" },
  claude: { label: "Claude", color: "#D97757", glow: "rgba(217, 119, 87, 0.3)" },
  gpt: { label: "GPT", color: "#34d399", glow: "rgba(52, 211, 153, 0.3)" },
  perplexity: { label: "Perplexity", color: "#2dd4bf", glow: "rgba(45, 212, 191, 0.3)" },
}

const ModelIcon = ({ provider, size = 14 }: { provider: Provider; size?: number }) => {
  switch (provider) {
    case "gemini":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
          <path
            d="M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z"
            fill="#3186FF"
          />
          <path
            d="M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z"
            fill="url(#wh-gem-g0)"
          />
          <path
            d="M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z"
            fill="url(#wh-gem-g1)"
          />
          <path
            d="M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z"
            fill="url(#wh-gem-g2)"
          />
          <defs>
            <linearGradient
              gradientUnits="userSpaceOnUse"
              id="wh-gem-g0"
              x1="7"
              x2="11"
              y1="15.5"
              y2="12"
            >
              <stop stopColor="#08B962" />
              <stop offset="1" stopColor="#08B962" stopOpacity="0" />
            </linearGradient>
            <linearGradient
              gradientUnits="userSpaceOnUse"
              id="wh-gem-g1"
              x1="8"
              x2="11.5"
              y1="5.5"
              y2="11"
            >
              <stop stopColor="#F94543" />
              <stop offset="1" stopColor="#F94543" stopOpacity="0" />
            </linearGradient>
            <linearGradient
              gradientUnits="userSpaceOnUse"
              id="wh-gem-g2"
              x1="3.5"
              x2="17.5"
              y1="13.5"
              y2="12"
            >
              <stop stopColor="#FABC12" />
              <stop offset=".46" stopColor="#FABC12" stopOpacity="0" />
            </linearGradient>
          </defs>
        </svg>
      )
    case "claude":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
          <path
            clipRule="evenodd"
            d="M20.998 10.949H24v3.102h-3v3.028h-1.487V20H18v-2.921h-1.487V20H15v-2.921H9V20H7.488v-2.921H6V20H4.487v-2.921H3V14.05H0V10.95h3V5h17.998v5.949zM6 10.949h1.488V8.102H6v2.847zm10.51 0H18V8.102h-1.49v2.847z"
            fill="#D97757"
            fillRule="evenodd"
          />
        </svg>
      )
    case "gpt":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
          <path
            d="M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.946-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z"
            fill="#34d399"
            fillRule="evenodd"
          />
        </svg>
      )
    case "perplexity":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
          <path
            d="M19.785 0v7.272H22.5V17.62h-2.935V24l-7.037-6.194v6.145h-1.091v-6.152L4.392 24v-6.465H1.5V7.188h2.884V0l7.053 6.494V.19h1.09v6.49L19.786 0zm-7.257 9.044v7.319l5.946 5.234V14.44l-5.946-5.397zm-1.099-.08l-5.946 5.398v7.235l5.946-5.234V8.965zm8.136 7.58h1.844V8.349H13.46l6.105 5.54v2.655zm-8.982-8.28H2.59v8.195h1.8v-2.576l6.192-5.62zM5.475 2.476v4.71h5.115l-5.115-4.71zm13.219 0l-5.115 4.71h5.115v-4.71z"
            fill="#2dd4bf"
            fillRule="evenodd"
          />
        </svg>
      )
  }
}

/* -- Animated Q mark with shimmer -- */
function LogoMark() {
  return (
    <motion.div
      initial={{ scale: 0, opacity: 0, rotate: -45 }}
      animate={{ scale: 1, opacity: 1, rotate: 0 }}
      transition={{ delay: 0.1, type: "spring", stiffness: 180, damping: 12 }}
      className="relative inline-flex items-center justify-center w-16 h-16 sm:w-20 sm:h-20"
    >
      {/* Outer glow ring */}
      <motion.div
        className="absolute inset-0 rounded-full"
        style={{
          background: "radial-gradient(circle, rgba(52, 211, 153, 0.15) 0%, transparent 70%)",
        }}
        animate={{ scale: [1, 1.3, 1], opacity: [0.5, 0.8, 0.5] }}
        transition={{ duration: 3, repeat: Infinity, ease: "easeInOut" }}
      />

      {/* Icon container */}
      <div className="relative w-16 h-16 sm:w-20 sm:h-20 rounded-[1.75rem] sm:rounded-[2.5rem] bg-zinc-900 dark:bg-zinc-100 flex items-center justify-center shadow-2xl shadow-zinc-500/20 overflow-hidden">
        {/* Shimmer sweep */}
        <motion.div
          className="absolute inset-0"
          style={{
            background:
              "linear-gradient(105deg, transparent 40%, rgba(255,255,255,0.15) 50%, transparent 60%)",
          }}
          animate={{ x: ["-100%", "200%"] }}
          transition={{ duration: 2.5, repeat: Infinity, repeatDelay: 3, ease: "easeInOut" }}
        />

        <QuorumMark
          className="relative z-10 w-8 h-8 sm:w-9 sm:h-9"
          ringClassName="text-white dark:text-zinc-900"
          tailClassName="text-emerald-400 dark:text-emerald-600"
        />
      </div>
    </motion.div>
  )
}

/* -- Typewriter text effect -- */
function TypewriterText({
  text,
  className,
  delay = 0,
}: {
  text: string
  className?: string
  delay?: number
}) {
  const words = text.split(" ")
  return (
    <span className={className}>
      {words.map((word, i) => (
        <motion.span
          key={i}
          initial={{ opacity: 0, y: 8, filter: "blur(4px)" }}
          animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
          transition={{
            delay: delay + i * 0.07,
            duration: 0.4,
            ease: [0.25, 0.46, 0.45, 0.94],
          }}
          className="inline-block"
        >
          {word}
          {i < words.length - 1 ? "\u00A0" : ""}
        </motion.span>
      ))}
    </span>
  )
}

/* -- Card icons (themed to suggestion content) -- */
const cardIcons = [
  // Code brackets
  <svg
    key="code"
    width="20"
    height="20"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <polyline points="16 18 22 12 16 6" />
    <polyline points="8 6 2 12 8 18" />
  </svg>,
  // Car
  <svg
    key="car"
    width="20"
    height="20"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M19 17h2c.6 0 1-.4 1-1v-3c0-.9-.7-1.7-1.5-1.9C18.7 10.6 16 10 16 10s-1.3-1.4-2.2-2.3c-.5-.4-1.1-.7-1.8-.7H5c-.6 0-1.1.4-1.4.9l-1.4 2.9A3.7 3.7 0 001 14v2c0 .6.4 1 1 1h2" />
    <circle cx="7" cy="17" r="2" />
    <path d="M9 17h6" />
    <circle cx="17" cy="17" r="2" />
  </svg>,
  // Dollar sign
  <svg
    key="dollar"
    width="20"
    height="20"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <line x1="12" y1="1" x2="12" y2="23" />
    <path d="M17 5H9.5a3.5 3.5 0 000 7h5a3.5 3.5 0 010 7H6" />
  </svg>,
  // CPU chip
  <svg
    key="cpu"
    width="20"
    height="20"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <rect x="4" y="4" width="16" height="16" rx="2" />
    <rect x="9" y="9" width="6" height="6" />
    <path d="M15 2v2" />
    <path d="M15 20v2" />
    <path d="M2 15h2" />
    <path d="M2 9h2" />
    <path d="M20 15h2" />
    <path d="M20 9h2" />
    <path d="M9 2v2" />
    <path d="M9 20v2" />
  </svg>,
]

const ALL_MODELS: Provider[] = ["perplexity", "claude", "gemini", "gpt"]
const KEY_LABELS: Record<Provider, { en: string; ko: string }> = {
  gemini: { en: "Gemini API key", ko: "Gemini API 키" },
  perplexity: { en: "Perplexity API key", ko: "Perplexity API 키" },
  claude: { en: "Claude API key", ko: "Claude API 키" },
  gpt: { en: "GPT API key", ko: "GPT API 키" },
}

function HomeKeyStrip({ locale, onCodeAccepted }: { locale: Locale; onCodeAccepted?: () => void }) {
  const { status } = useSession()
  const anonymous = shouldUseClientKeys(authEnabled(), status)
  const t = byokCopy[locale]
  const [open, setOpen] = useState(false)
  const [keys, setKeys] = useState<Record<Provider, string>>({
    gemini: "",
    perplexity: "",
    claude: "",
    gpt: "",
  })
  const [configured, setConfigured] = useState<Record<Provider, boolean>>(() => {
    if (typeof window === "undefined") {
      return { gemini: false, perplexity: false, claude: false, gpt: false }
    }
    return {
      gemini: Boolean(getClientKey("gemini")),
      perplexity: Boolean(getClientKey("perplexity")),
      claude: Boolean(getClientKey("claude")),
      gpt: Boolean(getClientKey("gpt")),
    }
  })
  const [visible, setVisible] = useState<Partial<Record<Provider, boolean>>>({})
  const [saved, setSaved] = useState(false)
  const [code, setCode] = useState("")
  const [codeVisible, setCodeVisible] = useState(false)
  const [codeChecking, setCodeChecking] = useState(false)
  const [codeError, setCodeError] = useState<string | null>(null)

  if (!anonymous) return null

  const handleUseCode = async () => {
    if (codeChecking || !code.trim()) return
    setCodeChecking(true)
    setCodeError(null)
    const result = await checkAccessCode(code)
    setCodeChecking(false)
    if (result !== "ok") {
      setCodeError(accessCodeCopy[locale][result])
      return
    }
    setAccessCode(code)
    setCode("")
    setOpen(false)
    onCodeAccepted?.()
  }

  const handleSave = () => {
    for (const provider of USER_API_KEY_PROVIDERS) {
      const value = keys[provider].trim()
      if (value) setClientKey(provider, value)
    }
    const nextConfigured = { ...configured }
    for (const provider of USER_API_KEY_PROVIDERS) {
      nextConfigured[provider] = Boolean(getClientKey(provider))
    }
    setConfigured(nextConfigured)
    setKeys({ gemini: "", perplexity: "", claude: "", gpt: "" })
    setSaved(true)
    setTimeout(() => setSaved(false), 2000)
  }

  return (
    <div className="w-full max-w-lg mx-auto text-left">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between gap-3 rounded-xl border border-zinc-200/80 dark:border-zinc-800/80 bg-white/60 dark:bg-zinc-900/40 px-4 py-2.5 text-[13px] font-medium text-zinc-600 dark:text-zinc-300 hover:border-zinc-300 dark:hover:border-zinc-700 transition-colors"
      >
        <span className="inline-flex items-center gap-2">
          <KeyRound className="w-3.5 h-3.5 text-zinc-400" />
          {open ? t.hide : t.toggle}
        </span>
        <ChevronDown
          className={`w-4 h-4 text-zinc-400 transition-transform ${open ? "rotate-180" : ""}`}
        />
      </button>
      {open && (
        <div className="mt-2 rounded-xl border border-zinc-200/80 dark:border-zinc-800/80 bg-white/80 dark:bg-zinc-900/60 p-4 space-y-3">
          <p className="text-[13px] font-medium text-zinc-800 dark:text-zinc-100">{t.codeTitle}</p>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              handleUseCode()
            }}
            className="flex gap-2"
          >
            <div
              className={`flex min-w-0 flex-1 items-center gap-2 rounded-lg border px-3 py-2 ${codeError ? "border-red-400" : "border-zinc-200 dark:border-zinc-800"}`}
            >
              <input
                type={codeVisible ? "text" : "password"}
                value={code}
                onChange={(e) => {
                  setCode(e.target.value)
                  setCodeError(null)
                }}
                aria-label={t.code}
                aria-invalid={Boolean(codeError)}
                placeholder={getAccessCode() ? `${t.code} (${t.saved.toLowerCase()})` : t.code}
                autoComplete="off"
                className="min-w-0 flex-1 bg-transparent border-none p-0 text-[13px] text-zinc-800 dark:text-zinc-100 focus:outline-none placeholder:text-zinc-400"
              />
              <button
                type="button"
                onClick={() => setCodeVisible((v) => !v)}
                className="text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
                aria-label={codeVisible ? t.hideKey : t.showKey}
              >
                {codeVisible ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
              </button>
            </div>
            <button
              type="submit"
              disabled={codeChecking || !code.trim()}
              className="shrink-0 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-[12px] font-medium px-4 hover:opacity-90 transition-opacity disabled:opacity-50"
            >
              {codeChecking ? "..." : t.useCode}
            </button>
          </form>
          {codeError && (
            <p role="alert" className="text-[12px] text-red-500 dark:text-red-400">
              {codeError}
            </p>
          )}
          <div className="flex items-center gap-3 py-1 text-[11px] text-zinc-500 dark:text-zinc-400">
            <span className="h-px flex-1 bg-zinc-200 dark:bg-zinc-800" />
            {t.or}
            <span className="h-px flex-1 bg-zinc-200 dark:bg-zinc-800" />
          </div>
          <p className="text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
            {t.storage}
          </p>
          <p className="text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
            {t.geminiNote}
          </p>
          <div className="space-y-2">
            {USER_API_KEY_PROVIDERS.map((provider) => (
              <div
                key={provider}
                className="flex items-center gap-2 rounded-lg border border-zinc-200 dark:border-zinc-800 px-3 py-2"
              >
                <input
                  type={visible[provider] ? "text" : "password"}
                  value={keys[provider]}
                  onChange={(e) => setKeys((prev) => ({ ...prev, [provider]: e.target.value }))}
                  aria-label={KEY_LABELS[provider][locale]}
                  placeholder={
                    configured[provider]
                      ? `${KEY_LABELS[provider][locale]} (${t.saved.toLowerCase()})`
                      : KEY_LABELS[provider][locale]
                  }
                  className="flex-1 bg-transparent border-none p-0 text-[13px] text-zinc-800 dark:text-zinc-100 focus:outline-none placeholder:text-zinc-400"
                />
                <button
                  type="button"
                  onClick={() => setVisible((prev) => ({ ...prev, [provider]: !prev[provider] }))}
                  className="text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
                  aria-label={visible[provider] ? t.hideKey : t.showKey}
                >
                  {visible[provider] ? (
                    <EyeOff className="w-3.5 h-3.5" />
                  ) : (
                    <Eye className="w-3.5 h-3.5" />
                  )}
                </button>
              </div>
            ))}
          </div>
          <button
            type="button"
            onClick={handleSave}
            className="w-full rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-[12px] font-medium py-2 hover:opacity-90 transition-opacity"
          >
            {saved ? t.saved : t.save}
          </button>
        </div>
      )}
    </div>
  )
}

const demoCaption = {
  en: "A recorded debate. Doesn't spend a round.",
  ko: "실제 토론 녹화입니다. 라운드를 쓰지 않습니다.",
}

function HomeDemo({ locale }: { locale: Locale }) {
  return (
    <motion.figure
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay: 1.15, duration: 0.45 }}
      className="w-full max-w-2xl mx-auto"
    >
      <div className="rounded-2xl border border-zinc-200/60 dark:border-zinc-800/40 aspect-[16/10] overflow-hidden bg-zinc-950 shadow-lg">
        <video
          className="h-full w-full object-cover"
          controls
          playsInline
          preload="metadata"
          muted
          poster="/demo-poster.jpg"
          src="/demo.mp4"
        />
      </div>
      <figcaption className="mt-2 text-[11px] font-medium text-zinc-500 dark:text-zinc-500">
        {demoCaption[locale]}
      </figcaption>
    </motion.figure>
  )
}

export default function WelcomeHero({
  locale,
  onSuggestionClick,
  onCodeAccepted,
}: {
  locale: Locale
  onSuggestionClick: (text: string) => void
  onCodeAccepted?: () => void
}) {
  const t = translations[locale]
  const s = suggestions[locale]
  const { status } = useSession()
  const [freeHint, setFreeHint] = useState<"signin" | "ready" | null>(null)

  useEffect(() => {
    if (!authEnabled()) return
    let cancelled = false
    const controller = new AbortController()
    const decide = async (): Promise<"signin" | "ready" | null> => {
      if (status === "unauthenticated") return isFirstRunKeyless(true) ? "signin" : null
      if (status !== "authenticated") return null
      const [grant, keyStatus] = await Promise.all([
        fetch("/api/free-debate", { signal: controller.signal }).then((r) =>
          r.ok ? r.json() : null
        ),
        fetch("/api/user-api-keys", { signal: controller.signal }).then((r) =>
          r.ok ? r.json() : null
        ),
      ])
      if (!grant) return null
      // Saved keys win over the grant server-side, so "free debate ready" would lie to key holders.
      // Key status values are objects - check the configured flag, not truthiness.
      const hasKey = Boolean(
        keyStatus?.keys &&
        Object.values(keyStatus.keys).some(
          (k) => (k as { configured?: boolean } | null)?.configured
        )
      )
      return grant.remaining > 0 && !grant.active && !hasKey ? "ready" : null
    }
    decide()
      .then((hint) => {
        if (!cancelled) setFreeHint(hint)
      })
      .catch(() => {})
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [status])

  return (
    <div className="flex flex-col items-center justify-center min-h-[70vh] text-center px-4 sm:px-6 py-8 sm:py-12 gap-6 sm:gap-8">
      <div className="space-y-6 sm:space-y-8 max-w-2xl w-full">
        {/* -- Logo mark -- */}
        <div className="flex justify-center">
          <LogoMark />
        </div>

        {/* -- Title + subtitle -- */}
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ delay: 0.3, duration: 0.5 }}
          className="space-y-2"
        >
          <h1 className="text-4xl sm:text-5xl md:text-6xl font-black tracking-tighter text-zinc-900 dark:text-zinc-100">
            <TypewriterText text={t.title} delay={0.4} />
          </h1>
          <div className="overflow-hidden">
            <motion.p
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.6, duration: 0.6, ease: "easeOut" }}
              className="text-base sm:text-lg font-medium text-zinc-400 dark:text-zinc-500"
            >
              {t.subtitle}
            </motion.p>
          </div>
        </motion.div>

        {/* -- Description -- */}
        <motion.p
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.8, duration: 0.5 }}
          className="text-[13px] sm:text-[14px] leading-relaxed text-zinc-500 dark:text-zinc-500 max-w-lg mx-auto font-medium"
        >
          {t.description}
        </motion.p>

        {/* -- Free debate hint -- */}
        {freeHint && (
          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.9, duration: 0.4 }}
          >
            <span className="inline-flex items-center gap-2 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-4 py-1.5 text-[13px] font-medium text-emerald-600 dark:text-emerald-300">
              <span aria-hidden>✦</span>
              {freeDebateHint[locale][freeHint]}
            </span>
          </motion.div>
        )}

        <HomeKeyStrip locale={locale} onCodeAccepted={onCodeAccepted} />

        {/* -- Model badges -- */}
        <motion.div
          initial={{ opacity: 0, scale: 0.95 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={{ delay: 1.0, duration: 0.4, ease: "easeOut" }}
          className="flex flex-wrap justify-center gap-2 sm:gap-3 py-1 sm:py-2"
        >
          {ALL_MODELS.map((model, i) => (
            <motion.div
              key={model}
              initial={{ opacity: 0, scale: 0.8 }}
              animate={{ opacity: 1, scale: 1 }}
              transition={{ delay: 1.1 + i * 0.08, type: "spring", stiffness: 300, damping: 20 }}
            >
              <div
                className="model-badge flex items-center gap-2 px-3 py-1.5 rounded-full border cursor-default"
                style={
                  {
                    "--badge-bg": `${modelMeta[model].color}08`,
                    "--badge-border": `${modelMeta[model].color}20`,
                    "--badge-glow": modelMeta[model].glow,
                    "--badge-bg-hover": `${modelMeta[model].color}12`,
                    "--badge-border-hover": `${modelMeta[model].color}50`,
                  } as CSSProperties
                }
              >
                <ModelIcon provider={model} size={14} />
                <span
                  className="text-[11px] font-bold uppercase tracking-widest"
                  style={{ color: `${modelMeta[model].color}cc` }}
                >
                  {model === "gpt" ? "GPT" : modelMeta[model].label}
                </span>
              </div>
            </motion.div>
          ))}
        </motion.div>
      </div>

      <HomeDemo locale={locale} />

      <div className="max-w-2xl w-full">
        {/* -- Suggestion cards -- */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 sm:pt-4">
          {s.map((suggestion, i) => (
            <div key={i} className="relative">
              <motion.button
                initial={{ opacity: 0, y: 24, scale: 0.92 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                transition={{
                  delay: 1.2 + i * 0.12,
                  type: "spring",
                  stiffness: 200,
                  damping: 18,
                }}
                onClick={() => onSuggestionClick(suggestion)}
                whileHover={{ scale: 1.02, y: -2 }}
                whileTap={{ scale: 0.97 }}
                className="group relative flex items-center gap-4 p-4 rounded-2xl text-left transition-all duration-300 overflow-hidden border border-zinc-200/60 dark:border-zinc-800/40 bg-white/80 dark:bg-zinc-900/40 backdrop-blur-sm shadow-sm hover:shadow-lg hover:shadow-zinc-200/20 dark:hover:shadow-zinc-900/40 hover:border-zinc-300 dark:hover:border-zinc-700 w-full"
              >
                {/* Rainbow shimmer div - split into outer (fade+center) and inner (rotate) to avoid transform conflicts */}
                <div
                  className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[400%] aspect-square blur-xl pointer-events-none opacity-0 welcome-card-shimmer"
                  style={{
                    animation: `shimmer-fade 2.5s ease-in-out ${2.0 + i * 0.15}s forwards`,
                  }}
                >
                  <div
                    className="w-full h-full will-change-transform"
                    style={{
                      animation: `rotate-border 4s linear ${2.0 + i * 0.15}s infinite`,
                      background:
                        "conic-gradient(from 0deg, #ef4444, #f59e0b, #22c55e, #3b82f6, #a855f7, #ef4444)",
                    }}
                  />
                </div>

                {/* Subtle top-edge shine */}
                <div className="absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-zinc-300/40 dark:via-zinc-600/20 to-transparent pointer-events-none" />

                <div className="relative p-2.5 rounded-xl bg-zinc-100/80 dark:bg-zinc-800/60 text-zinc-400 group-hover:text-zinc-700 dark:group-hover:text-zinc-200 transition-colors duration-300">
                  {cardIcons[i]}
                </div>
                <span className="relative text-[13px] font-semibold text-zinc-500 dark:text-zinc-400 group-hover:text-zinc-800 dark:group-hover:text-zinc-100 line-clamp-2 leading-snug transition-colors duration-300">
                  {suggestion}
                </span>
              </motion.button>
              {i === 0 && (
                <span
                  className="absolute -top-2 -right-2 z-10 px-2 py-0.5 text-[10px] font-bold rounded-full bg-emerald-100 text-emerald-700 border border-emerald-300 dark:bg-emerald-950 dark:text-emerald-500 dark:border-emerald-500/40 opacity-0 pointer-events-none"
                  style={{ animation: "try-me-pop 0.4s ease-out 2.5s forwards" }}
                >
                  {tryMeLabel[locale]}
                </span>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
