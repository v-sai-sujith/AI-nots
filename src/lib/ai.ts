import type {
  AIProvider,
  NoteDomain,
  NoteFormatPreference,
  SessionMode,
  StructuredNote,
  TabLog,
} from "@/types/tabnote";

export type DetectedContext = "meeting" | "chat" | "document" | "other";

export interface ExtractedChunk {
  relevant: boolean;
  visual_summary: string;
  audio_transcript: string;
  combined_summary: string;
  detected_context?: DetectedContext;
  context_mismatch?: boolean;
  mismatch_reason?: string;
  vision_debug?: string;
}

interface AnalyzeChunkParams {
  provider: AIProvider;
  geminiKey: string;
  groqKey: string;
  screenFrameBase64: string;
  audioBase64?: string | null;
  audioMime?: string | null;
  audioPeakLevel?: number | null;
  sessionType: SessionMode;
  targetChatFilter?: string | null;
  isPinned?: boolean;
}

interface SummarizeSessionParams {
  provider: AIProvider;
  geminiKey: string;
  groqKey: string;
  sessionType: SessionMode;
  targetChatFilter?: string | null;
  noteFormat?: NoteFormatPreference;
  logs: TabLog[];
}

const GEMINI_FALLBACK_MODELS = [
  "gemini-2.5-flash",
  "gemini-3.8-flash",
  "gemini-3.5-flash",
  "gemini-3.5-flash-lite",
] as const;

const GROQ_CHAT_MODELS = [
  "openai/gpt-oss-120b",
  "openai/gpt-oss-20b",
] as const;

const GROQ_VISION_MODELS = [
  "meta-llama/llama-4-scout-17b-16e-instruct",
  "meta-llama/llama-4-maverick-17b-128e-instruct",
] as const;

const RETRY_DELAYS_MS = [1000, 2500] as const;
const AI_FETCH_TIMEOUT_MS = 6000;

const SILENT_WHISPER_PHRASES = new Set([
  "thank you",
  "thank you.",
  "thanks",
  "thanks.",
  "thanks for watching",
  "thanks for watching.",
  "thank you for watching",
  "thank you for watching.",
  "thank you very much",
  "thank you very much.",
  "you",
  "you.",
  "bye",
  "bye.",
  "bye-bye",
  "bye bye",
  "...",
  "..",
  ".",
  "music",
  "[music]",
  "(music)",
  "[applause]",
  "(applause)",
  "silence",
  "[silence]",
  "subtitles by the amara.org community",
  "amara.org",
  "mbc",
]);

export function isSilentWhisperHallucination(rawText: string): boolean {
  const trimmed = rawText.trim();
  if (trimmed.length < 4) {
    return true;
  }
  const normalized = trimmed
    .toLowerCase()
    .replace(/[!?,.;:]+$/g, "")
    .trim();
  if (normalized.length < 4) {
    return true;
  }
  return (
    SILENT_WHISPER_PHRASES.has(trimmed.toLowerCase()) ||
    SILENT_WHISPER_PHRASES.has(normalized) ||
    /^[.\s\-_~*]+$/.test(trimmed)
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stripDataUrlPrefix(base64OrDataUrl: string): string {
  const idx = base64OrDataUrl.indexOf(",");
  return idx !== -1 ? base64OrDataUrl.slice(idx + 1) : base64OrDataUrl;
}

function toJpegDataUrl(base64OrDataUrl: string): string {
  if (!base64OrDataUrl) return "";
  return base64OrDataUrl.startsWith("data:")
    ? base64OrDataUrl
    : `data:image/jpeg;base64,${base64OrDataUrl}`;
}

function parseJsonSafe<T>(rawText: string, fallback: T): T {
  const cleaned = rawText
    .trim()
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    return JSON.parse(cleaned) as T;
  } catch {
    return fallback;
  }
}

interface GeminiCallOptions {
  geminiKey: string;
  groqKey?: string;
  parts: Array<Record<string, unknown>>;
  temperature?: number;
  groqFallbackPrompt?: string;
  groqImageBase64?: string;
  groqAudioBase64?: string | null;
  groqAudioMime?: string | null;
  groqAudioPeakLevel?: number | null;
}

async function callGroqVisionCompletion(
  apiKey: string,
  prompt: string,
  imageBase64: string,
  temperature = 0.2,
  fastSingleModel = false,
  timeoutMs = AI_FETCH_TIMEOUT_MS
): Promise<string> {
  const dataUrl = toJpegDataUrl(imageBase64);
  let lastError: Error | null = null;
  const models = fastSingleModel
    ? [GROQ_VISION_MODELS[0]]
    : [...GROQ_VISION_MODELS];

  for (const model of models) {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: prompt },
              {
                type: "image_url",
                image_url: { url: dataUrl },
              },
            ],
          },
        ],
      }),
    });

    if (res.ok) {
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      return data.choices?.[0]?.message?.content || "{}";
    }

    const errText = await res.text();
    const msg = `Groq vision (${model}) error (${res.status}): ${errText.slice(0, 200)}`;
    console.warn(`[TabNote AI] ${msg}`);
    lastError = new Error(msg);
  }

  throw lastError || new Error("Groq vision extraction failed.");
}

async function callGroqChatCompletion(
  apiKey: string,
  prompt: string,
  temperature = 0.2,
  timeoutMs = AI_FETCH_TIMEOUT_MS
): Promise<string> {
  let lastError: Error | null = null;
  for (const model of GROQ_CHAT_MODELS) {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature,
        response_format: { type: "json_object" },
        messages: [{ role: "user", content: prompt }],
      }),
    });

    if (res.ok) {
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      return data.choices?.[0]?.message?.content || "{}";
    }

    const errText = await res.text();
    lastError = new Error(`Groq (${model}) error (${res.status}): ${errText}`);
  }

  throw lastError || new Error("Groq chat completion failed.");
}

async function transcribeWithGroqWhisper(
  apiKey: string,
  audioBase64: string,
  audioMime: string,
  audioPeakLevel?: number | null
): Promise<string> {
  if (
    audioPeakLevel !== null &&
    audioPeakLevel !== undefined &&
    audioPeakLevel < 2
  ) {
    return "";
  }

  const cleanBase64 = stripDataUrlPrefix(audioBase64);
  const buffer = Buffer.from(cleanBase64, "base64");
  // Ignore near-empty/silent compressed webm containers or broken headers
  if (buffer.byteLength <= 2000) {
    return "";
  }

  const ext = audioMime.includes("ogg")
    ? "ogg"
    : audioMime.includes("mp4")
    ? "mp4"
    : "webm";
  const blob = new Blob([buffer], { type: audioMime || "audio/webm" });
  const formData = new FormData();
  formData.append("file", blob, `chunk.${ext}`);
  formData.append("model", "whisper-large-v3-turbo");
  formData.append("response_format", "json");
  // Keep language auto-detection enabled (do NOT force language="en")
  formData.append(
    "prompt",
    "Mathematics and science lecture in English, Telugu, or Hindi: binomial distribution, mean mu, variance, probability, nCx, p^x, q^(n-x), derivations, equations."
  );

  const res = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
    method: "POST",
    signal: AbortSignal.timeout(AI_FETCH_TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
    body: formData,
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Groq Whisper error (${res.status}): ${errText}`);
  }

  const data = (await res.json()) as { text?: string };
  const rawText = (data.text || "").trim();
  if (isSilentWhisperHallucination(rawText)) {
    return "";
  }
  return rawText;
}

/**
 * Calls Google Gemini with up to 2 exponential-backoff retries (1s, 2.5s) on HTTP 429/503,
 * cascades across gemini-3.8-flash -> gemini-3.5-flash -> gemini-3.5-flash-lite,
 * and falls back to Groq (vision models when an image is present, or openai/gpt-oss-20b for text)
 * if a Groq key is configured.
 */
export async function callGeminiWithFallback(
  options: GeminiCallOptions
): Promise<{ text: string; usedProvider: AIProvider; usedModel: string }> {
  const { geminiKey, groqKey, parts, temperature = 0.2 } = options;
  let lastError: Error | null = null;

  if (geminiKey) {
    for (const model of GEMINI_FALLBACK_MODELS) {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(
        geminiKey
      )}`;

      for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
        try {
          const res = await fetch(endpoint, {
            method: "POST",
            signal: AbortSignal.timeout(AI_FETCH_TIMEOUT_MS),
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [{ role: "user", parts }],
              generationConfig: {
                responseMimeType: "application/json",
                temperature,
              },
            }),
          });

          if (res.ok) {
            const data = (await res.json()) as {
              candidates?: Array<{
                content?: { parts?: Array<{ text?: string }> };
              }>;
            };
            const text = data.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
            return { text, usedProvider: "gemini", usedModel: model };
          }

          const errText = await res.text();
          lastError = new Error(
            `Gemini (${model}) HTTP ${res.status}: ${errText}`
          );

          const isRetryable = res.status === 429 || res.status === 503;
          if (isRetryable && attempt < RETRY_DELAYS_MS.length) {
            await sleep(RETRY_DELAYS_MS[attempt]);
            continue;
          }

          break;
        } catch (err) {
          lastError =
            err instanceof Error ? err : new Error("Network error calling Gemini");
          if (attempt < RETRY_DELAYS_MS.length) {
            await sleep(RETRY_DELAYS_MS[attempt]);
            continue;
          }
        }
      }
    }
  }

  if (groqKey && options.groqFallbackPrompt) {
    let transcript = "";
    if (options.groqAudioBase64) {
      try {
        transcript = await transcribeWithGroqWhisper(
          groqKey,
          options.groqAudioBase64,
          options.groqAudioMime || "audio/webm",
          options.groqAudioPeakLevel
        );
      } catch {
        // Do not drop visual frame extraction if Whisper fails on a short/noisy audio chunk
        transcript = "";
      }
    }

    const userContent = transcript
      ? `${options.groqFallbackPrompt}\n\nSpoken audio transcript (only include if non-empty):\n${transcript}`
      : options.groqFallbackPrompt;

    if (options.groqImageBase64) {
      try {
        const text = await callGroqVisionCompletion(
          groqKey,
          userContent,
          options.groqImageBase64,
          temperature
        );
        return {
          text,
          usedProvider: "groq",
          usedModel: GROQ_VISION_MODELS[0],
        };
      } catch (visionErr) {
        if (!transcript) {
          throw visionErr;
        }
        // Vision failed, but audio transcript was captured — preserve it
        try {
          const text = await callGroqChatCompletion(
            groqKey,
            userContent,
            temperature
          );
          return { text, usedProvider: "groq", usedModel: "openai/gpt-oss-20b" };
        } catch {
          return {
            text: JSON.stringify({
              relevant: true,
              visual_summary: "",
              audio_transcript: transcript,
              combined_summary: transcript,
            }),
            usedProvider: "groq",
            usedModel: "whisper-large-v3-turbo",
          };
        }
      }
    }

    const text = await callGroqChatCompletion(groqKey, userContent, temperature);
    return { text, usedProvider: "groq", usedModel: "openai/gpt-oss-20b" };
  }

  throw (
    lastError ||
    new Error(
      "Missing Google Gemini API key (and no Groq fallback key configured)."
    )
  );
}

function buildCaptureSystemPrompt(
  sessionType: SessionMode,
  targetChatFilter?: string | null,
  isPinned?: boolean
): string {
  const pinContext = isPinned
    ? "The user explicitly PINNED this exact moment as important."
    : "";

  if (sessionType === "chat") {
    const filter = targetChatFilter?.trim() || "the active main conversation";
    return [
      "You are a precision OCR & chat conversation extractor for TabNote AI.",
      `Session mode: CHAT THREAD (Filtered). Target filter (case-insensitive partial match): "${filter}".`,
      pinContext,
      "STRICT EXTRACTION RULES:",
      `1. Check the active right-hand chat header or visible messages. Allow partial, case-insensitive matching on "${filter}" (for example, "anushka" matches "Anushka Sharma", "~ Anushka", or messages mentioning Anushka). If the chat header is scrolled out of view, fall back to extracting all visible messages in the active right-hand conversation pane and set "relevant": true.`,
      "2. Extract ALL visible chat messages from the active right-hand conversation pane VERBATIM — preserving sender context (who sent vs received), message timestamps, URLs/links, project/topic details, and messages in Hinglish, Roman Hindi, Telugu, English, or mixed languages.",
      "3. Completely ignore the left-side chat sidebar list, unread counts, search bar, and browser/app UI chrome.",
      "4. NEVER mention tab switching, window switching, screen capture, or UI layout.",
      '5. If there is NO spoken audio or audio is silent, leave "audio_transcript": "" (empty string). Never invent or hallucinate audio.',
      `6. Only set "relevant": false if a DIFFERENT active right-hand chat header is clearly visible and does NOT match "${filter}" anywhere in the header or visible messages.`,
      '7. Classify "detected_context" as ONE of: "meeting" (live video lecture, math/physics board, presentation with speaker audio, or video call), "chat" (messaging thread like WhatsApp/Telegram/Discord/Slack/DMs), "document" (PDF, article, study notes, docs page, or slides), or "other".',
      "8. Return ONLY valid JSON with this exact schema:",
      '{ "relevant": boolean, "detected_context": "meeting" | "chat" | "document" | "other", "visual_summary": string, "audio_transcript": string, "combined_summary": string }',
    ]
      .filter(Boolean)
      .join("\n");
  }

  if (sessionType === "document") {
    const focus = targetChatFilter?.trim();
    const focusRule = focus
      ? `Focus especially on content related to "${focus}", while capturing relevant surrounding section context.`
      : "Capture all visible pages, sections, and content in the active document viewport.";
    return [
      "You are a precision document, article, and slide OCR extractor for TabNote AI.",
      "Session mode: DOCUMENTS / ARTICLES (Pages, PDFs & Slides).",
      focusRule,
      pinContext,
      "STRICT EXTRACTION RULES:",
      "1. Extract all visible headings, body paragraphs, bullet lists, tables, mathematical formulas (clean Unicode like ∑, ∫, ≤, ≥, ≠, √, →, ², ³), diagrams, and code snippets accurately from the active document/PDF/slide viewport.",
      "2. Ignore browser tabs, bookmarks, OS toolbars, and navigation sidebars.",
      "3. NEVER mention tab switching, window switching, timestamps, or how the screen was captured.",
      '4. Always set "relevant": true whenever readable document text, formulas, diagrams, or code are visible in the frame (or when the user pinned the moment).',
      '5. Leave "audio_transcript": "" unless spoken narration is present.',
      '6. Classify "detected_context" as ONE of: "meeting" (live video lecture, math/physics board, presentation with speaker audio, or video call), "chat" (messaging thread like WhatsApp/Telegram/Discord/Slack/DMs), "document" (PDF, article, study notes, docs page, or slides), or "other".',
      "7. Return ONLY valid JSON with this exact schema:",
      '{ "relevant": boolean, "detected_context": "meeting" | "chat" | "document" | "other", "visual_summary": string, "audio_transcript": string, "combined_summary": string }',
    ]
      .filter(Boolean)
      .join("\n");
  }

  return [
    "You are a precision OCR & multimodal lecture extractor for TabNote AI.",
    "Session mode: MEETING / LECTURE (Full Session).",
    pinContext,
    "STRICT EXTRACTION RULES:",
    "1. Read handwritten notes, whiteboards, digital ink, and slides line-by-line VERBATIM — including fractions (e.g. 4/3), Greek letters (μ, σ, π, θ, λ, Δ), combinations (nCx, C(n, k)), exponents (p^x, q^(n-x)), subscripts, diagrams, and the full problem statement and solution steps.",
    "2. For spoken audio in English, Indian English, Telugu, Hindi, or Hinglish: transcribe and translate non-English speech cleanly into accurate English notes while preserving exact mathematical and technical terms.",
    "3. NEVER mention tab switching, window switching, timestamps, browser/app UI chrome, or how the screen was captured.",
    '4. If there is NO spoken audio or audio is silent, leave "audio_transcript": "" (empty string). Never invent or hallucinate audio.',
    '5. If there is no meaningful content (e.g., blank screen and silence), set "relevant": false and leave fields empty.',
    '6. Classify "detected_context" as ONE of: "meeting" (live video lecture, math/physics board, presentation with speaker audio, or video call), "chat" (messaging thread like WhatsApp/Telegram/Discord/Slack/DMs), "document" (PDF, article, study notes, docs page, or slides), or "other".',
    "7. Return ONLY valid JSON with this exact schema:",
    '{ "relevant": boolean, "detected_context": "meeting" | "chat" | "document" | "other", "visual_summary": string, "audio_transcript": string, "combined_summary": string }',
  ]
    .filter(Boolean)
    .join("\n");
}

function normalizeDetectedContext(raw?: string): DetectedContext {
  const val = (raw || "").trim().toLowerCase();
  if (val === "meeting" || val === "chat" || val === "document" || val === "other") {
    return val;
  }
  return "other";
}

function sanitizeExtractedChunk(
  parsed: Partial<ExtractedChunk>,
  fallbackAudioTranscript = ""
): ExtractedChunk {
  const rawAudio = (parsed.audio_transcript || fallbackAudioTranscript || "").trim();
  const cleanAudio = isSilentWhisperHallucination(rawAudio) ? "" : rawAudio;

  return {
    relevant: Boolean(parsed.relevant),
    visual_summary: (parsed.visual_summary || "").trim(),
    audio_transcript: cleanAudio,
    combined_summary: (parsed.combined_summary || "").trim(),
    detected_context: normalizeDetectedContext(parsed.detected_context),
  };
}

function applyContextIsolation(
  chunk: ExtractedChunk,
  sessionType: SessionMode
): ExtractedChunk {
  const detected = normalizeDetectedContext(chunk.detected_context);
  if (detected !== sessionType && detected !== "other") {
    return {
      ...chunk,
      relevant: false,
      detected_context: detected,
      context_mismatch: true,
      mismatch_reason: `Captured content belongs to ${detected}, not ${sessionType}`,
    };
  }
  return {
    ...chunk,
    detected_context: detected,
    context_mismatch: false,
  };
}

function enforceChatRelevance(
  chunk: ExtractedChunk,
  targetChatFilter?: string | null,
  isPinned?: boolean
): ExtractedChunk {
  const hasAnyText = Boolean(
    chunk.visual_summary || chunk.combined_summary || chunk.audio_transcript
  );
  if (!hasAnyText) {
    return chunk;
  }

  // Always save pinned moments when any content was extracted
  if (isPinned) {
    return {
      ...chunk,
      relevant: true,
      combined_summary: chunk.combined_summary || chunk.visual_summary || chunk.audio_transcript,
    };
  }

  if (chunk.visual_summary) {
    const filter = (targetChatFilter || "").trim().toLowerCase();
    if (!filter) {
      return {
        ...chunk,
        relevant: true,
        combined_summary: chunk.combined_summary || chunk.visual_summary,
      };
    }

    const haystack = `${chunk.visual_summary} ${chunk.combined_summary} ${chunk.audio_transcript}`.toLowerCase();
    const filterTokens = filter
      .split(/\s+/)
      .map((t) => t.replace(/^[@~#]+/, "").trim())
      .filter((t) => t.length > 1);

    const matchesAnyToken =
      haystack.includes(filter) ||
      filterTokens.some((token) => haystack.includes(token));

    if (chunk.relevant || matchesAnyToken) {
      return {
        ...chunk,
        relevant: true,
        combined_summary: chunk.combined_summary || chunk.visual_summary,
      };
    }
  }

  return chunk;
}

function enforceDocumentRelevance(
  chunk: ExtractedChunk,
  isPinned?: boolean
): ExtractedChunk {
  const hasAnyText = Boolean(
    chunk.visual_summary || chunk.combined_summary || chunk.audio_transcript
  );
  if (hasAnyText || isPinned) {
    return {
      ...chunk,
      relevant: hasAnyText ? true : chunk.relevant,
      combined_summary:
        chunk.combined_summary || chunk.visual_summary || chunk.audio_transcript,
    };
  }
  return chunk;
}

async function callGeminiSingleAttempt(
  geminiKey: string,
  parts: Array<Record<string, unknown>>,
  temperature = 0.2,
  model = "gemini-3.8-flash",
  timeoutMs = AI_FETCH_TIMEOUT_MS
): Promise<string> {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(
    geminiKey
  )}`;

  const res = await fetch(endpoint, {
    method: "POST",
    signal: AbortSignal.timeout(timeoutMs),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts }],
      generationConfig: {
        responseMimeType: "application/json",
        temperature,
      },
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini (${model}) HTTP ${res.status}: ${errText}`);
  }

  const data = (await res.json()) as {
    candidates?: Array<{
      content?: { parts?: Array<{ text?: string }> };
    }>;
  };
  return data.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
}

async function runGroqParallelCapture(params: {
  groqKey: string;
  systemPrompt: string;
  screenFrameBase64: string;
  hasAudio: boolean;
  audioBase64?: string | null;
  audioMime?: string | null;
  audioPeakLevel?: number | null;
  visionTimeoutMs?: number;
}): Promise<ExtractedChunk> {
  const visionPromise = params.screenFrameBase64
    ? callGroqVisionCompletion(
        params.groqKey,
        params.systemPrompt,
        params.screenFrameBase64,
        0.2,
        false,
        params.visionTimeoutMs ?? AI_FETCH_TIMEOUT_MS
      )
    : Promise.resolve("");

  const audioPromise =
    params.hasAudio && params.audioBase64
      ? transcribeWithGroqWhisper(
          params.groqKey,
          params.audioBase64,
          params.audioMime || "audio/webm",
          params.audioPeakLevel
        )
      : Promise.resolve("");

  const [visionSettled, audioSettled] = await Promise.allSettled([
    visionPromise,
    audioPromise,
  ]);

  const audioTranscript =
    audioSettled.status === "fulfilled" ? audioSettled.value.trim() : "";

  if (visionSettled.status === "fulfilled" && params.screenFrameBase64) {
    const parsed = parseJsonSafe<Partial<ExtractedChunk>>(
      visionSettled.value,
      {}
    );
    const cleaned = sanitizeExtractedChunk(parsed, audioTranscript);
    if (audioTranscript && !cleaned.relevant) {
      return {
        relevant: true,
        visual_summary: cleaned.visual_summary,
        audio_transcript: audioTranscript,
        combined_summary: cleaned.combined_summary || audioTranscript,
      };
    }
    return cleaned;
  }

  // If vision failed or wasn't provided, preserve audio transcript so zero entries are lost
  const visionErrorReason =
    visionSettled.status === "rejected"
      ? (visionSettled.reason instanceof Error
          ? visionSettled.reason.message
          : String(visionSettled.reason || "Groq vision failed")
        ).slice(0, 180)
      : undefined;

  if (visionErrorReason) {
    console.warn(
      `[TabNote AI] Groq Vision failed in runGroqParallelCapture: ${visionErrorReason}`
    );
  }

  if (audioTranscript) {
    return {
      relevant: true,
      visual_summary: "",
      audio_transcript: audioTranscript,
      combined_summary: audioTranscript,
      ...(visionErrorReason ? { vision_debug: visionErrorReason } : {}),
    };
  }

  if (visionSettled.status === "rejected") {
    throw visionSettled.reason instanceof Error
      ? visionSettled.reason
      : new Error("Groq vision capture failed.");
  }

  if (audioSettled.status === "rejected") {
    throw audioSettled.reason instanceof Error
      ? audioSettled.reason
      : new Error("Groq audio transcription failed.");
  }

  return {
    relevant: false,
    visual_summary: "",
    audio_transcript: "",
    combined_summary: "",
  };
}

export async function analyzeCaptureChunk(
  params: AnalyzeChunkParams
): Promise<ExtractedChunk> {
  const systemPrompt = buildCaptureSystemPrompt(
    params.sessionType,
    params.targetChatFilter,
    params.isPinned
  );

  const hasAudio =
    Boolean(params.audioBase64) &&
    (params.audioPeakLevel === null ||
      params.audioPeakLevel === undefined ||
      params.audioPeakLevel >= 2);

  if (!params.screenFrameBase64 && !hasAudio) {
    return {
      relevant: false,
      visual_summary: "",
      audio_transcript: "",
      combined_summary: "",
    };
  }

  if (!params.groqKey && !params.geminiKey) {
    throw new Error(
      `Missing ${params.provider === "groq" ? "Groq" : "Google Gemini"} API key.`
    );
  }

  if (params.sessionType === "chat") {
    const CHAT_VISION_TIMEOUT_MS = 20000;
    let groqErrorReason = "";

    if (params.groqKey) {
      try {
        const groqResult = await runGroqParallelCapture({
          groqKey: params.groqKey,
          systemPrompt,
          screenFrameBase64: params.screenFrameBase64,
          hasAudio,
          audioBase64: params.audioBase64,
          audioMime: params.audioMime,
          audioPeakLevel: params.audioPeakLevel,
          visionTimeoutMs: CHAT_VISION_TIMEOUT_MS,
        });

        // If audio was empty AND Groq Vision returned empty visual_summary, fall back to Gemini 2.5 Flash
        if (
          groqResult.audio_transcript ||
          groqResult.visual_summary ||
          !params.screenFrameBase64
        ) {
          return applyContextIsolation(
            enforceChatRelevance(
              groqResult,
              params.targetChatFilter,
              params.isPinned
            ),
            "chat"
          );
        }
        groqErrorReason =
          groqResult.vision_debug ||
          "Groq Vision returned an empty visual_summary for this chat frame.";
        console.warn(`[TabNote AI] Chat mode fallback: ${groqErrorReason}`);
      } catch (groqErr) {
        groqErrorReason =
          groqErr instanceof Error ? groqErr.message : String(groqErr);
        console.warn(
          `[TabNote AI] Chat mode Groq Vision failed, falling back to gemini-2.5-flash: ${groqErrorReason}`
        );
      }
    }

    if (!params.geminiKey) {
      throw new Error(
        groqErrorReason ||
          "Chat vision failed and no Google Gemini API key is configured for fallback."
      );
    }

    const chatParts: Array<Record<string, unknown>> = [{ text: systemPrompt }];
    if (params.screenFrameBase64) {
      chatParts.push({
        inline_data: {
          mime_type: "image/jpeg",
          data: stripDataUrlPrefix(params.screenFrameBase64),
        },
      });
    }
    if (hasAudio && params.audioBase64) {
      chatParts.push({
        inline_data: {
          mime_type: params.audioMime || "audio/webm",
          data: stripDataUrlPrefix(params.audioBase64),
        },
      });
    }

    try {
      const text = await callGeminiSingleAttempt(
        params.geminiKey,
        chatParts,
        0.2,
        "gemini-2.5-flash",
        CHAT_VISION_TIMEOUT_MS
      );
      const parsed = parseJsonSafe<Partial<ExtractedChunk>>(text, {});
      return applyContextIsolation(
        enforceChatRelevance(
          sanitizeExtractedChunk(parsed),
          params.targetChatFilter,
          params.isPinned
        ),
        "chat"
      );
    } catch (geminiErr) {
      const geminiReason =
        geminiErr instanceof Error ? geminiErr.message : String(geminiErr);
      throw new Error(
        groqErrorReason
          ? `Groq Vision failed (${groqErrorReason}); Gemini fallback failed (${geminiReason})`
          : geminiReason
      );
    }
  }

  if (params.sessionType === "document") {
    const DOC_VISION_TIMEOUT_MS = 20000;
    let groqErrorReason = "";

    if (params.groqKey) {
      try {
        const docResult = await runGroqParallelCapture({
          groqKey: params.groqKey,
          systemPrompt,
          screenFrameBase64: params.screenFrameBase64,
          hasAudio: false,
          visionTimeoutMs: DOC_VISION_TIMEOUT_MS,
        });
        if (docResult.visual_summary || !params.screenFrameBase64) {
          return applyContextIsolation(
            enforceDocumentRelevance(docResult, params.isPinned),
            "document"
          );
        }
        groqErrorReason =
          docResult.vision_debug ||
          "Groq Vision returned an empty visual_summary for this document frame.";
      } catch (groqErr) {
        groqErrorReason =
          groqErr instanceof Error ? groqErr.message : String(groqErr);
      }
    }

    if (!params.geminiKey) {
      throw new Error(
        groqErrorReason ||
          "Document capture failed and no Google Gemini API key is configured."
      );
    }

    const docParts: Array<Record<string, unknown>> = [{ text: systemPrompt }];
    if (params.screenFrameBase64) {
      docParts.push({
        inline_data: {
          mime_type: "image/jpeg",
          data: stripDataUrlPrefix(params.screenFrameBase64),
        },
      });
    }

    const text = await callGeminiSingleAttempt(
      params.geminiKey,
      docParts,
      0.2,
      "gemini-2.5-flash",
      DOC_VISION_TIMEOUT_MS
    );
    const parsed = parseJsonSafe<Partial<ExtractedChunk>>(text, {});
    return applyContextIsolation(
      enforceDocumentRelevance(sanitizeExtractedChunk(parsed), params.isPinned),
      "document"
    );
  }

  // Groq-first capture: run Groq Vision + Whisper in parallel whenever groqKey is available
  if (params.groqKey) {
    try {
      const meetingGroqResult = await runGroqParallelCapture({
        groqKey: params.groqKey,
        systemPrompt,
        screenFrameBase64: params.screenFrameBase64,
        hasAudio,
        audioBase64: params.audioBase64,
        audioMime: params.audioMime,
        audioPeakLevel: params.audioPeakLevel,
      });
      return applyContextIsolation(meetingGroqResult, "meeting");
    } catch (groqErr) {
      if (!params.geminiKey) {
        throw groqErr;
      }
      console.warn(
        "[TabNote AI] Groq capture failed, falling back to Gemini single-attempt:",
        groqErr instanceof Error ? groqErr.message : groqErr
      );
    }
  }

  // Fallback to fast single-attempt Gemini capture when groqKey is absent or Groq fails
  const parts: Array<Record<string, unknown>> = [{ text: systemPrompt }];

  if (params.screenFrameBase64) {
    parts.push({
      inline_data: {
        mime_type: "image/jpeg",
        data: stripDataUrlPrefix(params.screenFrameBase64),
      },
    });
  }

  if (hasAudio && params.audioBase64) {
    parts.push({
      inline_data: {
        mime_type: params.audioMime || "audio/webm",
        data: stripDataUrlPrefix(params.audioBase64),
      },
    });
  }

  const text = await callGeminiSingleAttempt(params.geminiKey, parts, 0.2);
  const parsed = parseJsonSafe<Partial<ExtractedChunk>>(text, {});
  return applyContextIsolation(sanitizeExtractedChunk(parsed), "meeting");
}

function formatLogsForPrompt(logs: TabLog[]): string {
  return logs
    .map((log) => {
      const parts: string[] = [];
      if (log.is_pinned) {
        parts.push("[PINNED BY USER]");
      }
      if (log.combined_summary) {
        parts.push(`Summary: ${log.combined_summary}`);
      }
      if (log.visual_summary) {
        parts.push(`Visual Content: ${log.visual_summary}`);
      }
      if (log.audio_transcript && !isSilentWhisperHallucination(log.audio_transcript)) {
        parts.push(`Spoken Audio: ${log.audio_transcript}`);
      }
      return parts.join("\n");
    })
    .filter(Boolean)
    .join("\n\n---\n\n");
}

function isValidDomain(val: string | undefined): val is NoteDomain {
  return (
    val === "math" ||
    val === "physics" ||
    val === "business" ||
    val === "tech" ||
    val === "chat" ||
    val === "document" ||
    val === "theory"
  );
}

async function classifySessionDomain(params: {
  provider: AIProvider;
  geminiKey: string;
  groqKey: string;
  sessionType: SessionMode;
  formattedLogs: string;
}): Promise<NoteDomain> {
  if (params.sessionType === "chat") {
    return "chat";
  }
  if (params.sessionType === "document") {
    return "document";
  }

  const classifyPrompt = [
    "Classify the primary subject domain of the captured session logs below into EXACTLY ONE of these 6 domains:",
    '- "math": Mathematics, calculus, probability, statistics, linear algebra, proofs, equations, worked math problems.',
    '- "physics": Physics concepts, mechanics, electromagnetism, thermodynamics, free-body diagrams, SI units, numerical physics problems.',
    '- "business": Business deals, client negotiations, term sheets, pricing, equity, revenue share, contracts, deliverables, partnerships.',
    '- "tech": Software engineering, programming, code walkthroughs, APIs, system architecture, CLI commands, debugging.',
    '- "chat": Messaging threads, team/friend chat logs, Discord/WhatsApp/Slack discussions.',
    '- "theory": General lectures, humanities, biology, history, conceptual discussions, or non-technical meetings.',
    'Return ONLY valid JSON: { "domain": "math" | "physics" | "business" | "tech" | "chat" | "theory" }',
    "",
    "LOGS:",
    params.formattedLogs.slice(0, 8000),
  ].join("\n");

  try {
    let rawText = "{}";
    if (params.provider === "groq") {
      if (params.groqKey) {
        rawText = await callGroqChatCompletion(params.groqKey, classifyPrompt, 0.1);
      }
    } else {
      const res = await callGeminiWithFallback({
        geminiKey: params.geminiKey,
        groqKey: params.groqKey,
        parts: [{ text: classifyPrompt }],
        temperature: 0.1,
        groqFallbackPrompt: classifyPrompt,
      });
      rawText = res.text;
    }

    const parsed = parseJsonSafe<{ domain?: string }>(rawText, {});
    if (isValidDomain(parsed.domain)) {
      return parsed.domain;
    }
  } catch {
    // Fall back safely to theory if classification fails
  }

  return "theory";
}

function getDomainTemplateInstructions(domain: NoteDomain): string {
  switch (domain) {
    case "math":
      return [
        "DOMAIN FORMAT: MATHEMATICS WORKED LECTURE NOTEBOOK.",
        "Format rules:",
        "- Use clean, readable Unicode math symbols such as P(X = k) = C(n, k) · p^k · q^(n-k), ∑, ∫, ≤, ≥, ≠, √, ±, →, ≈, ², ³. NEVER output raw LaTeX dollar signs ($...$) or \\frac / \\sum commands.",
        "- In `details_and_context`, clearly separate sections with these topic names (as relevant to the logs):",
        '  1. "Definitions & Theorems"',
        '  2. "Formulas & Notation"',
        '  3. "Given Data / Problem Statement"',
        '  4. "Step-by-Step Derivation & Worked Examples" (mirroring the exact solution steps worked out on screen)',
        "- Put final answers and crucial mathematical takeaways in `highlighted_callouts` (e.g. `Final Answer: ...`).",
        "- Leave `code_blocks` empty `[]` unless computational math code is shown.",
      ].join("\n");

    case "physics":
      return [
        "DOMAIN FORMAT: STRUCTURED PHYSICS NOTEBOOK.",
        "Format rules:",
        "- Use clean, readable Unicode math/physics symbols (Δ, θ, λ, μ, ω, ∑, ∫, ≤, ≥, ≠, √, ±, →, ≈, ·, ²). NEVER output raw LaTeX dollar signs ($...$).",
        "- In `tables`, include a clean table titled `Variables, Constants & SI Units` with headers `[\"Symbol\", \"Physical Quantity\", \"Value / Definition\", \"SI Units\"]`.",
        "- In `details_and_context`, organize using these headings:",
        '  1. "Physical Principle / Law"',
        '  2. "Governing Equations"',
        '  3. "Step-by-Step Derivation & Free-Body / System Breakdown"',
        '  4. "Solved Numerical Example (Given -> Formula -> Substitution -> Answer with Units)"',
        '  5. "Real-World Applications & Exam Traps"',
        "- Put final numerical answers with units and critical exam traps in `highlighted_callouts`.",
      ].join("\n");

    case "business":
      return [
        "DOMAIN FORMAT: EXECUTIVE DEAL MEMO / TERM SHEET.",
        "Format rules:",
        "- `summary` must read as a crisp **Executive Deal Summary**.",
        "- In `tables`, include a structured table titled `Commercial Terms & Financials` with headers `[\"Term / Category\", \"Agreed Details\", \"Financial / Metric\", \"Timeline / Owner\"]` covering pricing, equity, revenue share, timelines, and deliverables.",
        "- In `details_and_context`, organize using:",
        '  1. "Parties & Roles"',
        '  2. "Risks, Red Flags & Open Questions"',
        '  3. "Negotiation Context & Rationale" (if discussed)',
        "- In `highlighted_callouts`, list **Highlighted Key Decisions & Commitments**.",
        "- In `action_items`, list concrete next steps with explicit owners and deadlines.",
      ].join("\n");

    case "tech":
      return [
        "DOMAIN FORMAT: PROGRAMMING & TECHNICAL NOTES.",
        "Format rules:",
        "- `summary` must be an **Architecture / Concept Overview**.",
        "- In `code_blocks`, include clean, complete code snippets or CLI commands shown/discussed (`{ title, language, code }`).",
        "- In `details_and_context`, include:",
        '  1. "Step-by-Step Logic Walkthrough"',
        '  2. "Edge Cases, Performance & Commands"',
        "- Put critical engineering caveats or architectural takeaways in `highlighted_callouts`.",
      ].join("\n");

    case "chat":
      return [
        "DOMAIN FORMAT: CHAT THREAD & DISCUSSION NOTES.",
        "Format rules:",
        "- `summary` must describe the **Conversation Topic & Participants** clearly (who is talking and what the conversation is about).",
        "- In `details_and_context`, organize using:",
        '  1. "Key Messages & Timeline" (summarize the chronological flow of messages accurately, translating Hinglish/informal phrasing into clear notes while preserving exact project names, facts, and pinned `[PINNED BY USER]` moments)',
        '  2. "Links, Tasks & Decisions Mentioned" (list all URLs, repos, files, tools, or decisions shared in the thread)',
        "- In `highlighted_callouts`, highlight `[PINNED BY USER]` moments, key links, and critical commitments.",
        "- In `action_items`, list clear **Action Items / Follow-ups** with responsible people if mentioned.",
      ].join("\n");

    case "document":
      return [
        "DOMAIN FORMAT: DOCUMENT / ARTICLE / REFERENCE SUMMARY.",
        "Format rules:",
        "- `summary` must provide a concise **Executive Summary** of the entire captured document, article, or slide deck.",
        "- In `details_and_context`, organize captured pages into clean **Hierarchical Sections** (by chapter, heading, or topic) preserving key concepts, definitions, and any `[PINNED BY USER]` sections.",
        "- Preserve mathematical formulas using clean, readable Unicode symbols (`∑`, `∫`, `≤`, `≥`, `≠`, `√`, `±`, `→`, `≈`, `²`, `³` — never raw `$...$` LaTeX), and preserve tables in `tables` (`{ title, headers, rows }`) and code snippets in `code_blocks` (`{ title, language, code }`).",
        "- In `key_points` and `highlighted_callouts`, highlight core definitions, formulas, and critical takeaways.",
        "- In `action_items`, list any study tasks, follow-ups, or further reading noted.",
      ].join("\n");

    case "theory":
    default:
      return [
        "DOMAIN FORMAT: GENERAL THEORY / LECTURE NOTES.",
        "Format rules:",
        "- `summary` must state the **Core Thesis** clearly.",
        "- In `details_and_context`, provide a **Structured Concept Breakdown** with clear thematic subheadings.",
        "- In `tables`, include comparison or framework tables when contrasting concepts (`{ title, headers, rows }`), or `[]` if none apply.",
        "- In `highlighted_callouts`, provide a concise **Revision Summary** of the core takeaways.",
      ].join("\n");
  }
}

function buildSummarizePrompt(params: {
  domain: NoteDomain;
  sessionType: SessionMode;
  targetChatFilter?: string | null;
  formattedLogs: string;
}): string {
  const modeInstruction =
    params.sessionType === "chat"
      ? `Session Mode: CHAT THREAD (Filtered for "${
          params.targetChatFilter || "Target Conversation"
        }").
Generate a focused, cohesive note containing ONLY the filtered chat conversation and [PINNED BY USER] highlights. Emphasize pinned moments.`
      : params.sessionType === "document"
      ? `Session Mode: DOCUMENTS / ARTICLES${
          params.targetChatFilter ? ` (Focus: "${params.targetChatFilter}")` : ""
        }.
Synthesize all captured pages, headings, formulas, tables, code snippets, and [PINNED BY USER] highlights into clean hierarchical reference notes.`
      : `Session Mode: MEETING / LECTURE (Full Session).
Synthesize the entire session end-to-end into thorough, domain-native notes.`;

  const domainInstructions = getDomainTemplateInstructions(params.domain);

  return [
    "You are TabNote AI, an expert domain-adaptive note-taking assistant.",
    modeInstruction,
    "",
    domainInstructions,
    "",
    "STRICT CONTENT RULES:",
    "- Focus 100% on the actual subject matter, discussion, messages, equations, terms, code, decisions, and facts.",
    "- NEVER mention tab switching, window switching, timestamps, recording intervals, or how the screen was captured.",
    "- Return ONLY valid JSON matching this exact schema:",
    `{
  "detected_domain": "${params.domain}",
  "title": "Clear descriptive title",
  "summary": "Cohesive domain-appropriate summary paragraph",
  "key_points": ["Key point 1", "Key point 2"],
  "details_and_context": [
    { "topic": "Section Heading", "explanation": "Detailed multi-line explanation or step-by-step walkthrough" }
  ],
  "tables": [
    {
      "title": "Table title",
      "headers": ["Col 1", "Col 2"],
      "rows": [["Val 1", "Val 2"]]
    }
  ],
  "highlighted_callouts": ["Highlighted takeaway, final answer, or key commitment"],
  "code_blocks": [
    { "title": "Snippet title", "language": "typescript", "code": "const x = 1;" }
  ],
  "action_items": ["Action item 1"]
}`,
    "",
    "CHRONOLOGICAL CONTENT LOGS:",
    params.formattedLogs || "No content logs were recorded.",
  ].join("\n");
}

function normalizeStructuredNote(
  raw: Partial<StructuredNote>,
  fallbackDomain: NoteDomain
): StructuredNote {
  const domain = isValidDomain(raw.detected_domain)
    ? raw.detected_domain
    : fallbackDomain;

  return {
    detected_domain: domain,
    title: raw.title?.trim() || "Session Notes",
    summary: raw.summary?.trim() || "No summary available.",
    key_points: Array.isArray(raw.key_points)
      ? raw.key_points.map((x) => String(x).trim()).filter(Boolean)
      : [],
    details_and_context: Array.isArray(raw.details_and_context)
      ? raw.details_and_context
          .map((item) => ({
            topic: String(item?.topic || "").trim(),
            explanation: String(item?.explanation || "").trim(),
          }))
          .filter((item) => item.topic || item.explanation)
      : [],
    tables: Array.isArray(raw.tables)
      ? raw.tables
          .map((t) => ({
            title: String(t?.title || "").trim(),
            headers: Array.isArray(t?.headers)
              ? t.headers.map((h) => String(h).trim())
              : [],
            rows: Array.isArray(t?.rows)
              ? t.rows.map((r) =>
                  Array.isArray(r) ? r.map((cell) => String(cell).trim()) : []
                )
              : [],
          }))
          .filter((t) => t.headers.length > 0 && t.rows.length > 0)
      : [],
    highlighted_callouts: Array.isArray(raw.highlighted_callouts)
      ? raw.highlighted_callouts.map((x) => String(x).trim()).filter(Boolean)
      : [],
    code_blocks: Array.isArray(raw.code_blocks)
      ? raw.code_blocks
          .map((c) => ({
            title: String(c?.title || "").trim(),
            language: String(c?.language || "text").trim(),
            code: String(c?.code || "").trim(),
          }))
          .filter((c) => Boolean(c.code))
      : [],
    action_items: Array.isArray(raw.action_items)
      ? raw.action_items.map((x) => String(x).trim()).filter(Boolean)
      : [],
  };
}

export async function generateStructuredNote(
  params: SummarizeSessionParams
): Promise<StructuredNote> {
  if (params.provider === "groq" && !params.groqKey) {
    throw new Error("Missing Groq API key.");
  }
  if (params.provider !== "groq" && !params.geminiKey && !params.groqKey) {
    throw new Error("Missing Google Gemini API key.");
  }

  const formattedLogs = formatLogsForPrompt(params.logs);

  const chosenDomain: NoteDomain =
    params.noteFormat && params.noteFormat !== "auto"
      ? params.noteFormat
      : await classifySessionDomain({
          provider: params.provider,
          geminiKey: params.geminiKey,
          groqKey: params.groqKey,
          sessionType: params.sessionType,
          formattedLogs,
        });

  const prompt = buildSummarizePrompt({
    domain: chosenDomain,
    sessionType: params.sessionType,
    targetChatFilter: params.targetChatFilter,
    formattedLogs,
  });

  if (params.provider === "groq") {
    const text = await callGroqChatCompletion(
      params.groqKey,
      prompt,
      0.25,
      15000
    );
    return normalizeStructuredNote(
      parseJsonSafe<Partial<StructuredNote>>(text, {}),
      chosenDomain
    );
  }

  const { text } = await callGeminiWithFallback({
    geminiKey: params.geminiKey,
    groqKey: params.groqKey,
    parts: [{ text: prompt }],
    temperature: 0.25,
    groqFallbackPrompt: prompt,
  });

  return normalizeStructuredNote(
    parseJsonSafe<Partial<StructuredNote>>(text, {}),
    chosenDomain
  );
}

export const synthesizeStructuredNote = generateStructuredNote;
