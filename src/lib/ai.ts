import { extractText } from "unpdf";
import type {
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
  groqKey: string;
  screenFrameBase64: string;
  audioBase64?: string | null;
  audioMime?: string | null;
  audioPeakLevel?: number | null;
  sessionType: SessionMode;
  targetChatFilter?: string | null;
  isPinned?: boolean;
  retryOn429?: boolean;
}

interface SummarizeSessionParams {
  groqKey: string;
  sessionType: SessionMode;
  targetChatFilter?: string | null;
  noteFormat?: NoteFormatPreference;
  logs: TabLog[];
}

const GROQ_VISION_MODELS = [
  "meta-llama/llama-4-scout-17b-16e-instruct",
] as const;

const GROQ_CHAT_MODELS = [
  "openai/gpt-oss-120b",
  "openai/gpt-oss-20b",
  "qwen/qwen3.8-27b",
] as const;

const AI_FETCH_TIMEOUT_MS = 6000;
const CHAT_DOC_VISION_TIMEOUT_MS = 20000;
const SYNTHESIS_TIMEOUT_MS = 25000;
const MAX_PDF_CHUNK_CHARS = 12000; // ~3,000 tokens (< 4,500 tokens per chunk)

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

function parseRetryAfterMs(res: Response, fallbackMs = 1500): number {
  const header = res.headers.get("retry-after");
  if (!header) return fallbackMs;
  const seconds = Number(header);
  if (!Number.isNaN(seconds) && seconds > 0) {
    return Math.min(8000, Math.max(500, Math.round(seconds * 1000)));
  }
  return fallbackMs;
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

async function callGroqVisionCompletion(
  apiKey: string,
  prompt: string,
  imageBase64: string,
  temperature = 0.2,
  timeoutMs = AI_FETCH_TIMEOUT_MS,
  retryOn429 = false
): Promise<string> {
  const dataUrl = toJpegDataUrl(imageBase64);
  let lastError: Error | null = null;
  let lastRetryAfterMs = 1500;
  let saw429 = false;

  const attemptModels = async () => {
    for (const model of GROQ_VISION_MODELS) {
      const res = await fetch(
        "https://api.groq.com/openai/v1/chat/completions",
        {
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
        }
      );

      if (res.ok) {
        const data = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        return data.choices?.[0]?.message?.content || "{}";
      }

      if (res.status === 429) {
        saw429 = true;
        lastRetryAfterMs = parseRetryAfterMs(res);
      }

      const errText = await res.text();
      const msg = `Groq vision (${model}) error (${res.status}): ${errText.slice(
        0,
        200
      )}`;
      console.warn(`[TabNote AI] ${msg}`);
      lastError = new Error(msg);
    }
    return null;
  };

  const firstPass = await attemptModels();
  if (firstPass !== null) return firstPass;

  if (retryOn429 && saw429) {
    await sleep(lastRetryAfterMs);
    const secondPass = await attemptModels();
    if (secondPass !== null) return secondPass;
  }

  throw lastError || new Error("Groq vision extraction failed.");
}

async function callGroqChatCompletion(
  apiKey: string,
  prompt: string,
  temperature = 0.2,
  timeoutMs = SYNTHESIS_TIMEOUT_MS,
  retryOn429 = true
): Promise<string> {
  let lastError: Error | null = null;
  let lastRetryAfterMs = 1500;
  let saw429 = false;

  const attemptModels = async () => {
    for (const model of GROQ_CHAT_MODELS) {
      const res = await fetch(
        "https://api.groq.com/openai/v1/chat/completions",
        {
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
        }
      );

      if (res.ok) {
        const data = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        return data.choices?.[0]?.message?.content || "{}";
      }

      if (res.status === 429) {
        saw429 = true;
        lastRetryAfterMs = parseRetryAfterMs(res);
      }

      const errText = await res.text();
      const msg = `Groq (${model}) error (${res.status}): ${errText.slice(
        0,
        200
      )}`;
      console.warn(`[TabNote AI] ${msg}`);
      lastError = new Error(msg);
    }
    return null;
  };

  const firstPass = await attemptModels();
  if (firstPass !== null) return firstPass;

  if (retryOn429 && saw429) {
    await sleep(lastRetryAfterMs);
    const secondPass = await attemptModels();
    if (secondPass !== null) return secondPass;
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
  if (
    val === "meeting" ||
    val === "chat" ||
    val === "document" ||
    val === "other"
  ) {
    return val;
  }
  return "other";
}

function sanitizeExtractedChunk(
  parsed: Partial<ExtractedChunk>,
  fallbackAudioTranscript = ""
): ExtractedChunk {
  const rawAudio = (
    parsed.audio_transcript ||
    fallbackAudioTranscript ||
    ""
  ).trim();
  const cleanAudio = isSilentWhisperHallucination(rawAudio) ? "" : rawAudio;

  return {
    relevant: Boolean(parsed.relevant),
    visual_summary: (parsed.visual_summary || "").trim(),
    audio_transcript: cleanAudio,
    combined_summary: (parsed.combined_summary || "").trim(),
    detected_context: normalizeDetectedContext(parsed.detected_context),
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

  if (isPinned) {
    return {
      ...chunk,
      relevant: true,
      combined_summary:
        chunk.combined_summary ||
        chunk.visual_summary ||
        chunk.audio_transcript,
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

    const haystack =
      `${chunk.visual_summary} ${chunk.combined_summary} ${chunk.audio_transcript}`.toLowerCase();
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
        chunk.combined_summary ||
        chunk.visual_summary ||
        chunk.audio_transcript,
    };
  }
  return chunk;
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

async function runGroqParallelCapture(params: {
  groqKey: string;
  sessionType: SessionMode;
  systemPrompt: string;
  screenFrameBase64: string;
  hasAudio: boolean;
  audioBase64?: string | null;
  audioMime?: string | null;
  audioPeakLevel?: number | null;
  visionTimeoutMs?: number;
  retryOn429?: boolean;
}): Promise<ExtractedChunk> {
  const visionPromise = params.screenFrameBase64
    ? callGroqVisionCompletion(
        params.groqKey,
        params.systemPrompt,
        params.screenFrameBase64,
        0.2,
        params.visionTimeoutMs ?? AI_FETCH_TIMEOUT_MS,
        Boolean(params.retryOn429)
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
        detected_context: cleaned.detected_context,
      };
    }
    return cleaned;
  }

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
      detected_context:
        params.sessionType === "meeting" ? "meeting" : "other",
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
    detected_context: "other",
  };
}

export async function analyzeCaptureChunk(
  params: AnalyzeChunkParams
): Promise<ExtractedChunk> {
  if (!params.groqKey) {
    throw new Error("Missing Groq API key (GROQ_API_KEY).");
  }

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
      detected_context: "other",
    };
  }

  if (params.sessionType === "chat") {
    const groqResult = await runGroqParallelCapture({
      groqKey: params.groqKey,
      sessionType: "chat",
      systemPrompt,
      screenFrameBase64: params.screenFrameBase64,
      hasAudio,
      audioBase64: params.audioBase64,
      audioMime: params.audioMime,
      audioPeakLevel: params.audioPeakLevel,
      visionTimeoutMs: CHAT_DOC_VISION_TIMEOUT_MS,
      retryOn429: Boolean(params.retryOn429),
    });
    return applyContextIsolation(
      enforceChatRelevance(
        groqResult,
        params.targetChatFilter,
        params.isPinned
      ),
      "chat"
    );
  }

  if (params.sessionType === "document") {
    const docResult = await runGroqParallelCapture({
      groqKey: params.groqKey,
      sessionType: "document",
      systemPrompt,
      screenFrameBase64: params.screenFrameBase64,
      hasAudio: false,
      visionTimeoutMs: CHAT_DOC_VISION_TIMEOUT_MS,
      retryOn429: Boolean(params.retryOn429),
    });
    return applyContextIsolation(
      enforceDocumentRelevance(docResult, params.isPinned),
      "document"
    );
  }

  // Meeting / Lecture pipeline (audio via whisper-large-v3-turbo + vision via llama-4-scout)
  const meetingResult = await runGroqParallelCapture({
    groqKey: params.groqKey,
    sessionType: "meeting",
    systemPrompt,
    screenFrameBase64: params.screenFrameBase64,
    hasAudio,
    audioBase64: params.audioBase64,
    audioMime: params.audioMime,
    audioPeakLevel: params.audioPeakLevel,
  });
  return applyContextIsolation(meetingResult, "meeting");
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
      if (
        log.audio_transcript &&
        !isSilentWhisperHallucination(log.audio_transcript)
      ) {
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
    params.formattedLogs.slice(0, 6000),
  ].join("\n");

  try {
    const rawText = await callGroqChatCompletion(
      params.groqKey,
      classifyPrompt,
      0.1,
      10000,
      true
    );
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

/**
 * Condenses very large log strings into <= 12,000-char (~3,000 token) batches
 * so final note synthesis stays safely below Groq's per-minute token ceiling.
 */
async function condenseLargeLogsIfNeeded(
  groqKey: string,
  formattedLogs: string
): Promise<string> {
  if (formattedLogs.length <= MAX_PDF_CHUNK_CHARS) {
    return formattedLogs;
  }

  const sections = formattedLogs.split("\n\n---\n\n");
  const batches: string[] = [];
  let buf = "";

  for (const section of sections) {
    if (buf.length + section.length > MAX_PDF_CHUNK_CHARS && buf.length > 0) {
      batches.push(buf);
      buf = section;
    } else {
      buf += `${buf ? "\n\n---\n\n" : ""}${section}`;
    }
  }
  if (buf) batches.push(buf);

  const condensedParts: string[] = [];
  for (let i = 0; i < batches.length; i++) {
    const prompt = [
      "Condense the following chronological content logs into a dense, lossless factual summary preserving all formulas, definitions, names, decisions, links, code, and [PINNED BY USER] items.",
      'Return ONLY valid JSON: { "condensed": string }',
      "",
      batches[i],
    ].join("\n");

    const raw = await callGroqChatCompletion(
      groqKey,
      prompt,
      0.15,
      SYNTHESIS_TIMEOUT_MS,
      true
    );
    const parsed = parseJsonSafe<{ condensed?: string }>(raw, {});
    condensedParts.push((parsed.condensed || batches[i].slice(0, 3500)).trim());
  }

  return condensedParts.join("\n\n---\n\n");
}

export async function generateStructuredNote(
  params: SummarizeSessionParams
): Promise<StructuredNote> {
  if (!params.groqKey) {
    throw new Error("Missing Groq API key (GROQ_API_KEY).");
  }

  const rawFormattedLogs = formatLogsForPrompt(params.logs);
  const formattedLogs = await condenseLargeLogsIfNeeded(
    params.groqKey,
    rawFormattedLogs
  );

  const chosenDomain: NoteDomain =
    params.noteFormat && params.noteFormat !== "auto"
      ? params.noteFormat
      : await classifySessionDomain({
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

  const text = await callGroqChatCompletion(
    params.groqKey,
    prompt,
    0.25,
    SYNTHESIS_TIMEOUT_MS,
    true
  );

  return normalizeStructuredNote(
    parseJsonSafe<Partial<StructuredNote>>(text, {}),
    chosenDomain
  );
}

export const synthesizeStructuredNote = generateStructuredNote;

export interface UploadedPdfResult {
  pages: Array<{
    pageLabel: string;
    chunk: ExtractedChunk;
  }>;
  context_mismatch: boolean;
  mismatch_reason?: string;
}

export async function analyzeUploadedPdf(params: {
  groqKey: string;
  pdfBuffer: Buffer;
  fileName: string;
  sessionType: "chat" | "document";
  targetChatFilter?: string | null;
}): Promise<UploadedPdfResult> {
  if (!params.groqKey) {
    throw new Error("Missing Groq API key (GROQ_API_KEY).");
  }

  let pageTexts: string[] = [];
  try {
    const parsedPdf = await extractText(new Uint8Array(params.pdfBuffer), {
      mergePages: false,
    });
    pageTexts = Array.isArray(parsedPdf.text)
      ? parsedPdf.text.map((p) => String(p || "").trim())
      : [String(parsedPdf.text || "").trim()];
  } catch (err) {
    throw new Error(
      `Failed to parse PDF "${params.fileName}": ${
        err instanceof Error ? err.message : "Invalid PDF file"
      }`
    );
  }

  const combinedText = pageTexts.filter(Boolean).join("\n\n");
  if (!combinedText) {
    throw new Error(
      `No selectable text found in "${params.fileName}". Please upload a text-based PDF or convert scanned pages to PNG/JPG screenshots for Groq Vision OCR.`
    );
  }

  const basePrompt = buildCaptureSystemPrompt(
    params.sessionType,
    params.targetChatFilter,
    false
  );

  // Chunk large PDFs cleanly under 4,500 tokens (~12,000 chars) per Groq request
  const pageGroups: Array<{ label: string; text: string }> = [];
  let currentLabel = `${params.fileName} (p.1)`;
  let currentStart = 1;
  let currentBuf = "";

  pageTexts.forEach((rawPageText, idx) => {
    const pageNum = idx + 1;
    if (!rawPageText) return;

    // Split any single overly long page into <= MAX_PDF_CHUNK_CHARS segments
    const slices: string[] = [];
    for (let i = 0; i < rawPageText.length; i += MAX_PDF_CHUNK_CHARS) {
      slices.push(rawPageText.slice(i, i + MAX_PDF_CHUNK_CHARS));
    }

    for (const slice of slices) {
      if (
        currentBuf.length + slice.length > MAX_PDF_CHUNK_CHARS &&
        currentBuf.length > 0
      ) {
        pageGroups.push({
          label:
            currentStart === pageNum - 1
              ? `${params.fileName} (p.${currentStart})`
              : `${params.fileName} (p.${currentStart}-${pageNum - 1})`,
          text: currentBuf,
        });
        currentStart = pageNum;
        currentBuf = `[Page ${pageNum}]\n${slice}`;
      } else {
        if (!currentBuf) currentStart = pageNum;
        currentBuf += `${currentBuf ? "\n\n" : ""}[Page ${pageNum}]\n${slice}`;
      }
      currentLabel = `${params.fileName} (p.${currentStart}${
        pageNum > currentStart ? `-${pageNum}` : ""
      })`;
    }
  });

  if (currentBuf) {
    pageGroups.push({ label: currentLabel, text: currentBuf });
  }

  const results: Array<{ pageLabel: string; chunk: ExtractedChunk }> = [];
  for (const group of pageGroups) {
    const prompt = [
      basePrompt,
      `Uploaded PDF excerpt (${group.label}):`,
      group.text,
    ].join("\n\n");

    const rawText = await callGroqChatCompletion(
      params.groqKey,
      prompt,
      0.2,
      SYNTHESIS_TIMEOUT_MS,
      true
    );

    const parsed = parseJsonSafe<Partial<ExtractedChunk>>(rawText, {});
    const checked = applyContextIsolation(
      params.sessionType === "chat"
        ? enforceChatRelevance(
            sanitizeExtractedChunk(parsed),
            params.targetChatFilter,
            false
          )
        : enforceDocumentRelevance(sanitizeExtractedChunk(parsed), false),
      params.sessionType
    );

    if (checked.context_mismatch) {
      return {
        pages: [],
        context_mismatch: true,
        mismatch_reason: checked.mismatch_reason,
      };
    }

    if (
      checked.relevant &&
      (checked.visual_summary || checked.combined_summary)
    ) {
      results.push({ pageLabel: group.label, chunk: checked });
    }
  }

  return { pages: results, context_mismatch: false };
}
