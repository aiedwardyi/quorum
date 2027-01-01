/** Tells the page whether an access code works before it is saved in the browser. */
import { NextResponse } from "next/server"
import { checkAccessCode } from "@/lib/access-code"

const STATUS = { ok: 200, wrong: 403, locked: 429 } as const

export async function POST(req: Request) {
  let code: unknown
  try {
    code = ((await req.json()) as { code?: unknown } | null)?.code
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 })
  }
  if (typeof code !== "string" || !code.trim()) {
    return NextResponse.json({ error: "Invalid code" }, { status: 400 })
  }
  const result = await checkAccessCode(req.headers, code)
  return NextResponse.json({ result }, { status: STATUS[result] })
}
