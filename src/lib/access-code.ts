/** Access code check with a per-visitor limit on wrong guesses, shared by every route that takes a code. */
import { createHmac } from "node:crypto"
import { requireUserKeys } from "@/lib/deploy-config"
import { hasDatabase } from "@/lib/host-spend"
import { prisma } from "@/lib/prisma"
import { isValidAccessCode } from "@/lib/server-provider-keys"

const MAX_WRONG = 10
const WINDOW_MS = 15 * 60 * 1000
const PREFIX = "access-code:"

export type CodeCheck = "ok" | "wrong" | "locked"

function keyed(value: string): string {
  return createHmac("sha256", process.env.AUTH_SECRET ?? "")
    .update(value)
    .digest("hex")
}

/** An IPv6 visitor owns a whole /64, so that is what gets counted. */
function network(ip: string): string {
  if (!ip.includes(":") || ip.includes(".")) return ip
  const [head, tail] = ip.toLowerCase().split("::")
  const left = head ? head.split(":") : []
  const right = tail ? tail.split(":") : []
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length)
  return [...left, ...Array<string>(zeros).fill("0"), ...right]
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ""))
    .join(":")
}

// Amplify sends "<client's own value>, <visitor>, <CloudFront edge>": only the last two are real.
function visitor(headers: Headers): string {
  const hops = (headers.get("x-forwarded-for") ?? "").split(",").map((hop) => hop.trim())
  return network(hops.at(-2) ?? hops[0])
}

export async function checkAccessCode(headers: Headers, code: string): Promise<CodeCheck> {
  const result = isValidAccessCode(code) ? "ok" : "wrong"
  if (!hasDatabase()) return result

  const now = Date.now()
  const who = visitor(headers)
  const wrongTries = PREFIX + keyed(who)
  const right = result === "ok"
  try {
    // Right codes do the same work as wrong ones, write before count: neither a parallel burst nor
    // the response time gives one away. The period lets an expired code be written again.
    const period = Math.floor(now / WINDOW_MS)
    const added = await prisma.verificationToken.createMany({
      data: [
        {
          identifier: right ? `${PREFIX}ok` : wrongTries,
          token: keyed(`${period}:${who}:${code.trim()}`),
          expires: new Date(now + WINDOW_MS),
        },
      ],
      skipDuplicates: true,
    })
    const [wrong] = await Promise.all([
      prisma.verificationToken.count({
        where: { identifier: wrongTries, expires: { gt: new Date(now) } },
      }),
      prisma.verificationToken
        .deleteMany({
          where: { identifier: { startsWith: PREFIX }, expires: { lte: new Date(now) } },
        })
        .catch(() => {}),
    ])
    const earlier = right ? wrong : wrong - added.count
    return earlier >= MAX_WRONG ? "locked" : result
  } catch (error) {
    console.error("[access-code] limit failed:", error instanceof Error ? error.message : error)
    return result
  }
}

/**
 * The request's access code if it may be used, else undefined: routes never read body.accessCode.
 * Pass ownKey only where that key alone pays; a verdict can still fall back to the host's keys.
 */
export async function admittedAccessCode(
  headers: Headers,
  body: { accessCode?: unknown },
  ownKey?: unknown
): Promise<string | undefined> {
  const code = body.accessCode
  if (typeof code !== "string" || !code.trim()) return undefined
  const paysOwn = typeof ownKey === "string" && ownKey.trim() !== ""
  if (paysOwn || !requireUserKeys()) return code
  return (await checkAccessCode(headers, code)) === "ok" ? code : undefined
}
