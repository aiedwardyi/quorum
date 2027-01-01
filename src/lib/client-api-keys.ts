// Browser-only BYOK storage: the user's API keys live in localStorage, one per provider.
import { type Provider, USER_API_KEY_PROVIDERS } from "@/types"

const KEY_PREFIX = "quorum_api_key_"

function storageKey(provider: Provider): string {
  return `${KEY_PREFIX}${provider}`
}

export function getClientKey(provider: Provider): string {
  if (typeof window === "undefined") return ""
  return localStorage.getItem(storageKey(provider)) ?? ""
}

export function setClientKey(provider: Provider, key: string): void {
  if (typeof window === "undefined") return
  localStorage.setItem(storageKey(provider), key)
}

export function clearClientKey(provider: Provider): void {
  if (typeof window === "undefined") return
  localStorage.removeItem(storageKey(provider))
}

export function clearAllClientKeys(): void {
  for (const provider of USER_API_KEY_PROVIDERS) clearClientKey(provider)
}

export function getClientKeyStatus(): Record<Provider, boolean> {
  return USER_API_KEY_PROVIDERS.reduce(
    (acc, provider) => {
      acc[provider] = Boolean(getClientKey(provider))
      return acc
    },
    {} as Record<Provider, boolean>
  )
}

// Anonymous with zero saved keys = first run, so the missing-key prompt stays generic. Signed-in users hold keys server-side - their empty localStorage must not trigger it.
export function isFirstRunKeyless(isAnonymous: boolean): boolean {
  if (!isAnonymous) return false
  return USER_API_KEY_PROVIDERS.every((provider) => !getClientKey(provider))
}

type SessionStatus = "authenticated" | "unauthenticated" | "loading"

// True when the browser's localStorage keys should be sent. Auth-enabled deploys
// wait for a definitive "unauthenticated" so a still-loading or signed-in session
// never sends a stale anonymous key over the account's saved key.
export function shouldUseClientKeys(authEnabled: boolean, status: SessionStatus): boolean {
  return !authEnabled || status === "unauthenticated"
}

// True while an auth-enabled session is still resolving, so key-dependent actions
// (send, OCR) wait it out instead of firing with the wrong anonymous snapshot.
export function isSessionResolving(authEnabled: boolean, status: SessionStatus): boolean {
  return authEnabled && status === "loading"
}

// True only when accounts are enabled and the user is signed in, so a BYOK deploy
// (auth off) never drops the local keys even if a stale session reads as logged-in.
export function shouldClearClientKeys(authEnabled: boolean, isLoggedIn: boolean): boolean {
  return authEnabled && isLoggedIn
}

const ACCESS_CODE_KEY = "quorum_access_code"

export function getAccessCode(): string {
  if (typeof window === "undefined") return ""
  return localStorage.getItem(ACCESS_CODE_KEY) ?? ""
}

export function setAccessCode(code: string): void {
  if (typeof window === "undefined") return
  if (code.trim()) localStorage.setItem(ACCESS_CODE_KEY, code.trim())
  else localStorage.removeItem(ACCESS_CODE_KEY)
}

/** Asks the server before a code is saved, so a typo never shows as saved. */
export async function checkAccessCode(code: string): Promise<"ok" | "wrong" | "locked" | "error"> {
  try {
    const res = await fetch("/api/access-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: code.trim() }),
    })
    if (res.ok) return "ok"
    if (res.status === 403) return "wrong"
    return res.status === 429 ? "locked" : "error"
  } catch {
    return "error"
  }
}

export const accessCodeCopy = {
  en: {
    accepted: "Code works, you're all set.",
    wrong: "That code didn't work. Check it and try again.",
    locked: "Too many tries. Wait 15 minutes, then try again.",
    error: "Couldn't check the code. Try again.",
  },
  ko: {
    accepted: "코드가 확인됐어요. 바로 시작하세요.",
    wrong: "코드가 맞지 않아요. 다시 확인해 주세요.",
    locked: "시도가 너무 많았어요. 15분 뒤에 다시 시도해 주세요.",
    error: "코드를 확인하지 못했어요. 다시 시도해 주세요.",
  },
}
