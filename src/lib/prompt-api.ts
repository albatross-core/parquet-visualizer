// Thin wrapper around Chrome's built-in Prompt API (Gemini Nano).
// Everything here runs on-device: no prompt or data leaves the browser.

export type ModelStatus =
  /** The browser has no `LanguageModel` global at all (not Chrome 148+). */
  | "unsupported"
  /** Chrome, but this device can't run the model (hardware/OS/policy). */
  | "unavailable"
  /** The model can be downloaded; needs a user gesture to start. */
  | "downloadable"
  /** The model is downloading. */
  | "downloading"
  /** Ready to use. */
  | "available"

const CORE_OPTIONS: LanguageModelCreateCoreOptions = {
  expectedInputs: [{ type: "text", languages: ["en"] }],
  expectedOutputs: [{ type: "text", languages: ["en"] }],
}

export function isPromptApiSupported(): boolean {
  return typeof window !== "undefined" && typeof window.LanguageModel?.create === "function"
}

export async function getModelStatus(): Promise<ModelStatus> {
  if (!isPromptApiSupported()) return "unsupported"
  try {
    const availability = await window.LanguageModel!.availability(CORE_OPTIONS)
    switch (availability) {
      case "available":
      case "downloadable":
      case "downloading":
      case "unavailable":
        return availability
      default:
        return "unavailable"
    }
  } catch {
    return "unavailable"
  }
}

export interface CreateSessionOptions {
  systemPrompt: string
  signal?: AbortSignal
  /** Called with 0–1 while the model downloads (first use only). */
  onDownloadProgress?: (fraction: number) => void
}

/**
 * Create a session seeded with a system prompt. If the model still has to be
 * downloaded this also kicks off the download; Chrome requires that call to
 * happen from a user gesture, so call it from a click handler.
 */
export async function createSession(options: CreateSessionOptions): Promise<LanguageModelSession> {
  if (!isPromptApiSupported()) {
    throw new Error("This browser does not support the built-in Prompt API.")
  }
  return window.LanguageModel!.create({
    ...CORE_OPTIONS,
    initialPrompts: [{ role: "system", content: options.systemPrompt }],
    signal: options.signal,
    monitor(m) {
      m.addEventListener("downloadprogress", (e) => {
        options.onDownloadProgress?.(Math.max(0, Math.min(1, e.loaded)))
      })
    },
  })
}

/**
 * Stream a prompt, calling `onText` with the full text so far. Chrome has
 * shipped both cumulative chunks (older) and delta chunks (newer), so this
 * accepts either.
 */
export async function promptStreamingText(
  session: LanguageModelSession,
  input: string,
  onText: (textSoFar: string) => void,
  options?: LanguageModelPromptOptions
): Promise<string> {
  const stream = session.promptStreaming(input, options)
  const reader = stream.getReader()
  let acc = ""
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (typeof value !== "string" || value.length === 0) continue
      acc = acc.length > 0 && value.startsWith(acc) && value.length >= acc.length ? value : acc + value
      onText(acc)
    }
  } finally {
    reader.releaseLock()
  }
  return acc
}

/** Human-readable explanation of why the model isn't usable, for the UI. */
export function describeModelStatus(status: ModelStatus): string {
  switch (status) {
    case "unsupported":
      return "Chat needs Chrome's built-in AI (Gemini Nano), available in Chrome 148 or newer on desktop."
    case "unavailable":
      return "Chrome's built-in AI isn't available on this device. It needs a desktop with either a GPU with more than 4 GB of VRAM or 16 GB of RAM, plus about 22 GB of free disk space."
    case "downloadable":
      return "The on-device model (Gemini Nano, roughly 2 GB) hasn't been downloaded yet. It's a one-time download that stays in Chrome."
    case "downloading":
      return "Chrome is downloading the on-device model…"
    case "available":
      return "On-device model ready."
  }
}
