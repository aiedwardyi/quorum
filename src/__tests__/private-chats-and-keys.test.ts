/** Chats and saved keys belong to one signed-in user. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const authMock = vi.hoisted(() => vi.fn())

// Just enough of Prisma to run the real chat and saved-key routes.
const { db, prisma } = vi.hoisted(() => {
  type Row = Record<string, unknown>
  type KeyWhere = { userId_provider: Row }
  const db = {
    threads: [] as Row[],
    messages: [] as Row[],
    verdicts: [] as Row[],
    keys: [] as Row[],
  }
  const matches = (where: Row) => (row: Row) => Object.keys(where).every((k) => row[k] === where[k])
  const pick = (row: Row, select?: Row) =>
    select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])) : row
  const prisma = {
    thread: {
      findUnique: async ({ where, select }: { where: Row; select?: Row }) => {
        const thread = db.threads.find(matches(where))
        if (!thread) return null
        const inThread = matches({ threadId: thread.id })
        const messages = db.messages.filter(inThread)
        return pick({ ...thread, messages, verdicts: db.verdicts.filter(inThread) }, select)
      },
      findMany: async ({ where, select }: { where: Row; select?: Row }) =>
        db.threads.filter(matches(where)).map((t) => pick(t, select)),
      create: async ({ data }: { data: Row }) => {
        db.threads.push(data)
        return data
      },
      update: async ({ where, data }: { where: Row; data: Row }) => {
        const thread = db.threads.find(matches(where))!
        if (typeof data.title === "string") thread.title = data.title
        return thread
      },
      delete: async ({ where }: { where: Row }) => {
        db.threads = db.threads.filter((t) => !matches(where)(t))
      },
    },
    threadMessage: {
      createMany: async ({ data }: { data: Row[] }) => {
        db.messages.push(...data)
      },
    },
    verdict: {
      create: async ({ data }: { data: Row }) => {
        db.verdicts.push(data)
        return data
      },
    },
    userApiKey: {
      upsert: async ({ where, create }: { where: KeyWhere; create: Row }) => {
        db.keys = db.keys.filter((k) => !matches(where.userId_provider)(k))
        db.keys.push({ ...create, updatedAt: new Date(0) })
      },
      findMany: async ({ where, select }: { where: Row; select?: Row }) =>
        db.keys.filter(matches(where)).map((k) => pick(k, select)),
      findUnique: async ({ where }: { where: KeyWhere }) =>
        db.keys.find(matches(where.userId_provider)) ?? null,
      deleteMany: async ({ where }: { where: Row }) => {
        db.keys = db.keys.filter((k) => !matches(where)(k))
      },
    },
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(prisma),
  }
  return { db, prisma }
})

vi.mock("@/lib/prisma", () => ({ prisma }))
vi.mock("@/lib/auth", () => ({ auth: authMock }))

import { NextRequest } from "next/server"
import { GET as listThreads, POST as createThread } from "@/app/api/threads/route"
import {
  DELETE as deleteThread,
  GET as readThread,
  PATCH as renameThread,
} from "@/app/api/threads/[id]/route"
import { POST as addMessages } from "@/app/api/threads/[id]/messages/route"
import { POST as addVerdict } from "@/app/api/threads/[id]/verdicts/route"
import { GET as keyStatus, PATCH as saveKeys } from "@/app/api/user-api-keys/route"
import { getUserProviderApiKey } from "@/lib/user-api-keys"

const signIn = (id: string | null) => authMock.mockResolvedValue(id ? { user: { id } } : null)
const ctx = { params: Promise.resolve({ id: "t-alice" }) }
const req = (method: string, body?: object) =>
  new NextRequest("http://localhost/api", {
    method,
    ...(body ? { body: JSON.stringify(body) } : {}),
  })

const KEY = "sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
const newThread = { title: "New", models: ["gpt"], rounds: 1, responseLength: "short" }
const newMessages = {
  messages: [{ sender: "user", displayName: "You", content: "Hi", orderIndex: 1 }],
}
const newVerdict = { recommendation: "Yes", confidence: 90, reasons: [] }

const onOneChat: [string, number, () => Promise<Response>][] = [
  ["read", 200, () => readThread(req("GET"), ctx)],
  ["rename", 200, () => renameThread(req("PATCH", { title: "Renamed" }), ctx)],
  ["add to", 200, () => addMessages(req("POST", newMessages), ctx)],
  ["add a verdict to", 201, () => addVerdict(req("POST", newVerdict), ctx)],
  ["delete", 200, () => deleteThread(req("DELETE"), ctx)],
]
const signedInOnly: [string, () => Promise<Response>][] = [
  ...onOneChat.map(([name, , call]): [string, () => Promise<Response>] => [`${name} a chat`, call]),
  ["list chats", () => listThreads(req("GET"))],
  ["start a chat", () => createThread(req("POST", newThread))],
  ["see which keys are saved", () => keyStatus()],
  ["save a key", () => saveKeys(req("PATCH", { keys: { claude: KEY } }))],
]

beforeEach(() => {
  vi.stubEnv("KEY_ENCRYPTION_SECRET", "unit-test-secret")
  db.threads = [{ id: "t-alice", userId: "alice", title: "Alice's chat", version: 0 }]
  db.messages = [{ threadId: "t-alice", sender: "user", content: "Alice's words", orderIndex: 0 }]
  db.verdicts = []
  db.keys = []
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe("chats", () => {
  it.each(onOneChat)("the owner can %s their chat", async (_name, status, call) => {
    signIn("alice")
    expect((await call()).status).toBe(status)
  })

  it.each(onOneChat)("another signed-in user can't %s it", async (_name, _status, call) => {
    signIn("bob")
    const before = structuredClone(db)
    const res = await call()
    expect(res.status).toBe(404)
    expect(await res.text()).not.toContain("Alice")
    expect(db).toEqual(before)
  })

  it("the chat list holds only your own", async () => {
    signIn("bob")
    expect((await (await listThreads(req("GET"))).json()).threads).toEqual([])
    signIn("alice")
    expect((await (await listThreads(req("GET"))).json()).threads).toHaveLength(1)
  })
})

it.each(signedInOnly)("signed out, you can't %s", async (_name, call) => {
  signIn(null)
  const before = structuredClone(db)
  expect((await call()).status).toBe(401)
  expect(db).toEqual(before)
})

describe("saved keys", () => {
  const save = () => saveKeys(req("PATCH", { keys: { claude: KEY } }))

  beforeEach(() => signIn("alice"))

  it("are stored encrypted, under the server's secret", async () => {
    expect((await save()).status).toBe(200)
    expect(JSON.stringify(db.keys)).not.toContain(KEY)
    vi.stubEnv("KEY_ENCRYPTION_SECRET", "another-secret")
    await expect(getUserProviderApiKey("alice", "claude")).rejects.toThrow()
  })

  it("decrypt only for their owner", async () => {
    await save()
    expect(await getUserProviderApiKey("alice", "claude")).toBe(KEY)
    expect(await getUserProviderApiKey("bob", "claude")).toBeUndefined()
  })

  it("never appear in a reply", async () => {
    const replies = [await save(), await keyStatus()]
    const stored = String(db.keys[0].encryptedKey)
    vi.spyOn(console, "error").mockImplementation(() => {})
    vi.spyOn(prisma.userApiKey, "upsert").mockRejectedValue(new Error(`rejected ${KEY}`))
    const failed = await save()
    expect(failed.status).toBe(500)
    for (const reply of [...replies, failed]) {
      const text = await reply.text()
      expect(text).not.toContain(KEY)
      expect(text).not.toContain(stored)
    }
  })

  it("show another user nothing", async () => {
    await save()
    signIn("bob")
    const { keys } = await (await keyStatus()).json()
    expect(keys.claude).toEqual({ configured: false, updatedAt: null })
  })
})
