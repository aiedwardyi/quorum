import { afterEach, beforeEach, expect, it, vi } from "vitest"

const called = vi.hoisted(() => vi.fn())

// Every old model fails, the way a retired one does.
vi.mock("openai", () => ({
  default: class {
    chat = { completions: { create: async ({ model }: { model: string }) => reply(model) } }
  },
}))
vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = { create: async ({ model }: { model: string }) => reply(model) }
  },
}))
vi.mock("@google-cloud/vertexai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@google-cloud/vertexai")>()),
  VertexAI: class {
    getGenerativeModel({ model }: { model: string }) {
      return {
        generateContentStream: async () => ({
          stream: reply(model),
          response: Promise.resolve({}),
        }),
      }
    }
  },
}))
vi.mock("@/lib/google-credentials", () => ({
  loadGoogleApplicationCredentialsJson: () => {
    throw new Error("bad credentials JSON")
  },
}))

const OLD = ["gpt-4o", "gpt-6.1-sol", "claude-opus-5-5", "gemini-2.5-flash"]

function reply(model: string) {
  called(model)
  if (OLD.includes(model)) throw new Error("model retired")
  return (async function* () {})()
}

const argv = process.argv

beforeEach(() => {
  vi.resetModules()
  called.mockReset()
  vi.stubEnv("VERTEX_ACCESS_TOKEN", "test-token")
})

afterEach(() => {
  process.argv = argv
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

it.each([
  ["claude", "claude-opus-5-6"],
  ["gpt", "gpt-6-luna"],
  ["gpt-think", "gpt-6.2-sol"],
  ["gpt-verdict", "gpt-6-luna"],
  ["gemini-backup", "gemini-3.5-flash-lite"],
  ["verdict-backup", "gemini-3.5-flash-lite"],
])("%s still measures the model in use when the old one is retired", async (slot, inUse) => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {})
  process.argv = ["node", "model-speed.ts", slot, "2"]
  await import("../../scripts/model-speed")
  await vi.waitFor(() => expect(log.mock.calls.flat().join("\n")).toContain("| model |"))
  expect(called.mock.calls.flat().filter((m) => m === inUse)).toHaveLength(2)
})

it("a Vertex token is enough, whatever the credentials file holds", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {})
  process.argv = ["node", "model-speed.ts", "gemini", "1"]
  await import("../../scripts/model-speed")
  await vi.waitFor(() => expect(log.mock.calls.flat().join("\n")).toContain("| model |"))
  expect(called).toHaveBeenCalledWith("gemini-3.8-flash")
})
