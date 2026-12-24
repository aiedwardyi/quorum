/** Whether this deploy has host credentials for a provider, and the model they run. */
import type { Provider } from "@/types"
import {
  GEMINI_HOST_KEY_MODEL,
  GEMINI_MODEL,
  GEMINI_THINK_HARD_MODEL,
  getConfiguredGeminiApiKey,
} from "@/lib/providers/gemini"
import { hasRealVertexProject } from "@/lib/vertex-config"

/** The model a host-key call runs on; a verdict uses the normal one, or Opus in think hard. */
export function hostModel(provider: Provider, thinkHard = false): string {
  switch (provider) {
    case "gemini":
      if (!getConfiguredGeminiApiKey()) return GEMINI_MODEL
      return thinkHard ? GEMINI_THINK_HARD_MODEL : GEMINI_HOST_KEY_MODEL
    case "claude":
      return thinkHard ? "claude-opus-5-6" : "claude-haiku-5-5"
    case "gpt":
      return thinkHard ? "gpt-6.2-sol" : "gpt-6-luna"
    case "perplexity":
      return thinkHard ? "sonar-reasoning-pro" : "sonar-pro"
  }
}

export function hasServerCreds(provider: Provider): boolean {
  switch (provider) {
    case "gemini":
      return Boolean(getConfiguredGeminiApiKey() || hasRealVertexProject())
    case "claude": {
      const k = process.env.ANTHROPIC_API_KEY?.trim()
      return Boolean(k && !k.startsWith("your_"))
    }
    case "gpt": {
      const k = process.env.OPENAI_API_KEY?.trim()
      return Boolean(k && !k.startsWith("your_"))
    }
    case "perplexity": {
      const k = process.env.PERPLEXITY_API_KEY?.trim()
      return Boolean(k && !k.startsWith("your_"))
    }
    default:
      return false
  }
}
