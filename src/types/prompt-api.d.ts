// Minimal typings for Chrome's built-in Prompt API (Gemini Nano).
// Spec: https://github.com/webmachinelearning/prompt-api
// Docs: https://developer.chrome.com/docs/ai/prompt-api
//
// Only the surface this app uses is declared. The API is exposed as a
// `LanguageModel` global in Chrome 148+ (web pages) and is absent elsewhere,
// so it is declared as optional on `Window`.

type LanguageModelAvailability = "unavailable" | "downloadable" | "downloading" | "available"

interface LanguageModelMessage {
  role: "system" | "user" | "assistant"
  content: string
}

interface LanguageModelExpected {
  type: "text" | "image" | "audio"
  languages?: string[]
}

interface LanguageModelCreateCoreOptions {
  expectedInputs?: LanguageModelExpected[]
  expectedOutputs?: LanguageModelExpected[]
  temperature?: number
  topK?: number
}

interface LanguageModelDownloadProgressEvent extends Event {
  /** Fraction downloaded, 0–1. */
  loaded: number
}

interface LanguageModelMonitor extends EventTarget {
  addEventListener(
    type: "downloadprogress",
    listener: (event: LanguageModelDownloadProgressEvent) => void
  ): void
}

interface LanguageModelCreateOptions extends LanguageModelCreateCoreOptions {
  initialPrompts?: LanguageModelMessage[]
  signal?: AbortSignal
  monitor?: (monitor: LanguageModelMonitor) => void
}

interface LanguageModelPromptOptions {
  signal?: AbortSignal
  /** JSON Schema (or RegExp) the response must conform to. */
  responseConstraint?: object | RegExp
  omitResponseConstraintInput?: boolean
}

interface LanguageModelSession extends EventTarget {
  prompt(input: string | LanguageModelMessage[], options?: LanguageModelPromptOptions): Promise<string>
  promptStreaming(input: string | LanguageModelMessage[], options?: LanguageModelPromptOptions): ReadableStream<string>
  append(input: LanguageModelMessage[]): Promise<void>
  clone(options?: { signal?: AbortSignal }): Promise<LanguageModelSession>
  destroy(): void
  /** Older Chrome builds. */
  readonly inputUsage?: number
  readonly inputQuota?: number
  /** Newer Chrome builds. */
  readonly contextUsage?: number
  readonly contextWindow?: number
}

interface LanguageModelStatic {
  availability(options?: LanguageModelCreateCoreOptions): Promise<LanguageModelAvailability>
  create(options?: LanguageModelCreateOptions): Promise<LanguageModelSession>
}

interface Window {
  LanguageModel?: LanguageModelStatic
}
