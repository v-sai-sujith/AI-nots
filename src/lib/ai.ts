import type {
  AIProvider,
  SessionMode,
  StructuredNote,
  TabLog,
} from "@/types/tabnote";

export interface ExtractedChunk {
  relevant: boolean;
  visual_summary: string;
  audio_transcript: string;
  combined_summary: string;
}

interface AnalyzeChunkParams {
  provider: AIProvider;
  geminiKey: string;
  groqKey: string;
  screenFrameBase64: string;
  audioBase64?: string | null;
  audioMime?: string | null;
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
  logs: TabLog[];
}

const GEMINI_FALLBACK_MODELS = [
  "gemini-3.8-flash",
  "gemini-3.5-flash",
  "gemini-3.5-flash-lite",
] as const;

const RETRY_DELAYS_MS = [1000, 2500] as const;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stripDataUrlPrefix(base64OrDataUrl: string): string {
  const idx = base64OrDataUrl.indexOf(",");
  return idx !== -1 ? base64OrDataUrl.slice(idx + 1) : base64OrDataUrl;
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
  groqAudioBase64?: string | null;
  groqAudioMime?: string | null;
}

/**
 * Calls Google Gemini with up to 2 exponential-backoff retries (1s, 2.5s) on HTTP 429/503,
 * cascades across gemini-3.8-flash -> gemini-3.5-flash -> gemini-3.5-flash-lite,
 * and falls back to Groq (openai/gpt-oss-20b) if a Groq key is configured.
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

          // Break out of retry loop to try next model in fallback chain
          if (isRetryable || res.status === 404) {
            break;
          }

          // Non-retryable client error (e.g. 400 invalid key) -> still break to allow Groq fallback if configured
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

  // Fallback to Groq if a Groq key is configured
  if (groqKey && options.groqFallbackPrompt) {
    let transcript = "";
    if (options.groqAudioBase64) {
      transcript = await transcribeWithGroqWhisper(
        groqKey,
        options.groqAudioBase64,
        options.groqAudioMime || "audio/webm"
      );
    }

    const userContent = transcript
      ? `${options.groqFallbackPrompt}\n\nAudio transcript:\n${transcript}`
      : options.groqFallbackPrompt;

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

async function transcribeWithGroqWhisper(
  apiKey: string,
  audioBase64: string,
  audioMime: string
): Promise<string> {
  const cleanBase64 = stripDataUrlPrefix(audioBase64);
  const buffer = Buffer.from(cleanBase64, "base64");
  if (buffer.byteLength < 100) {
    return "";
  }

  const ext = audioMime.includes("mp4") ? "mp4" : "webm";
  const blob = new Blob([buffer], { type: audioMime || "audio/webm" });
  const formData = new FormData();
  formData.append("file", blob, `chunk.${ext}`);
  formData.append("model", "whisper-large-v3-turbo");
  formData.append("response_format", "json");

  const res = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
    method: "POST",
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
  return (data.text || "").trim();
}

async function callGroqChatCompletion(
  apiKey: string,
  prompt: string,
  temperature = 0.2
): Promise<string> {
  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: "openai/gpt-oss-20b",
      temperature,
      response_format: { type: "json_object" },
      messages: [{ role: "user", content: prompt }],
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Groq error (${res.status}): ${errText}`);
  }

  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };

  return data.choices?.[0]?.message?.content || "{}";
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
      "You are a precision content extractor for TabNote AI.",
      `Session mode: CHAT THREAD (Filtered). Target filter: "${filter}".`,
      pinContext,
      "STRICT EXTRACTION RULES:",
      "1. Extract ONLY messages, replies, or spoken content directly matching the target chat/person/topic.",
      "2. Ignore sidebar chat lists, unread badges, notifications, unrelated conversations, and browser/app UI chrome.",
      "3. NEVER mention tab switching, window switching, timestamps, screen capture, or UI layout.",
      `4. If the target chat/topic ("${filter}") is NOT visible in the frame and NOT discussed in the audio, set "relevant": false and leave all text fields as empty strings "".`,
      "5. Return ONLY valid JSON with this exact schema:",
      '{ "relevant": boolean, "visual_summary": string, "audio_transcript": string, "combined_summary": string }',
    ]
      .filter(Boolean)
      .join("\n");
  }

  return [
    "You are a precision content extractor for TabNote AI.",
    "Session mode: MEETING / LECTURE (Full Session).",
    pinContext,
    "STRICT EXTRACTION RULES:",
    "1. Extract ONLY the actual conversation, spoken discussion, code, diagrams, or slide/video content.",
    "2. NEVER mention tab switching, window switching, timestamps, browser/app UI chrome, or how the screen was captured.",
    '3. If there is no meaningful content (e.g., blank screen and silence), set "relevant": false and leave fields empty.',
    "4. Return ONLY valid JSON with this exact schema:",
    '{ "relevant": boolean, "visual_summary": string, "audio_transcript": string, "combined_summary": string }',
  ]
    .filter(Boolean)
    .join("\n");
}

export async function analyzeCaptureChunk(
  params: AnalyzeChunkParams
): Promise<ExtractedChunk> {
  const systemPrompt = buildCaptureSystemPrompt(
    params.sessionType,
    params.targetChatFilter,
    params.isPinned
  );

  if (params.provider === "groq") {
    if (!params.groqKey) {
      throw new Error("Missing Groq API key.");
    }

    let audioTranscript = "";
    if (params.audioBase64) {
      audioTranscript = await transcribeWithGroqWhisper(
        params.groqKey,
        params.audioBase64,
        params.audioMime || "audio/webm"
      );
    }

    if (!audioTranscript) {
      return {
        relevant: false,
        visual_summary: "",
        audio_transcript: "",
        combined_summary: "",
      };
    }

    const text = await callGroqChatCompletion(
      params.groqKey,
      `${systemPrompt}\n\nAudio transcript from this segment:\n${audioTranscript}`,
      0.2
    );

    const parsed = parseJsonSafe<Partial<ExtractedChunk>>(text, {});
    return {
      relevant: Boolean(parsed.relevant),
      visual_summary: (parsed.visual_summary || "").trim(),
      audio_transcript: (parsed.audio_transcript || audioTranscript).trim(),
      combined_summary: (parsed.combined_summary || "").trim(),
    };
  }

  if (!params.geminiKey && !params.groqKey) {
    throw new Error("Missing Google Gemini API key.");
  }

  const parts: Array<Record<string, unknown>> = [{ text: systemPrompt }];

  if (params.screenFrameBase64) {
    parts.push({
      inline_data: {
        mime_type: "image/jpeg",
        data: stripDataUrlPrefix(params.screenFrameBase64),
      },
    });
  }

  if (params.audioBase64) {
    parts.push({
      inline_data: {
        mime_type: params.audioMime || "audio/webm",
        data: stripDataUrlPrefix(params.audioBase64),
      },
    });
  }

  const { text } = await callGeminiWithFallback({
    geminiKey: params.geminiKey,
    groqKey: params.groqKey,
    parts,
    temperature: 0.2,
    groqFallbackPrompt: systemPrompt,
    groqAudioBase64: params.audioBase64,
    groqAudioMime: params.audioMime,
  });

  const parsed = parseJsonSafe<Partial<ExtractedChunk>>(text, {});
  return {
    relevant: Boolean(parsed.relevant),
    visual_summary: (parsed.visual_summary || "").trim(),
    audio_transcript: (parsed.audio_transcript || "").trim(),
    combined_summary: (parsed.combined_summary || "").trim(),
  };
}

function buildSummarizePrompt(
  sessionType: SessionMode,
  targetChatFilter: string | null | undefined,
  logs: TabLog[]
): string {
  const formattedLogs = logs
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
      if (log.audio_transcript) {
        parts.push(`Spoken Audio: ${log.audio_transcript}`);
      }
      return parts.join("\n");
    })
    .filter(Boolean)
    .join("\n\n---\n\n");

  const modeInstruction =
    sessionType === "chat"
      ? `Session Mode: CHAT THREAD (Filtered for "${targetChatFilter || "Target Conversation"}").
Generate a focused, cohesive note containing ONLY the filtered chat conversation and [PINNED BY USER] highlights. Emphasize pinned moments.`
      : `Session Mode: MEETING / LECTURE (Full Session).
Synthesize the entire session end-to-end into a thorough, well-structured set of notes covering all topics, explanations, decisions, and action items.`;

  return [
    "You are TabNote AI, an expert note-taking assistant.",
    modeInstruction,
    "STRICT RULES:",
    "- Focus 100% on the actual subject matter, discussion, ideas, decisions, and facts.",
    "- NEVER mention tab switching, window switching, timestamps, recording intervals, or how the screen was captured.",
    "- Return ONLY valid JSON matching this exact structure:",
    `{
  "title": "Clear descriptive title",
  "summary": "Cohesive executive summary paragraph",
  "key_points": ["Key point 1", "Key point 2"],
  "details_and_context": [
    { "topic": "Topic name", "explanation": "Detailed explanation and context" }
  ],
  "action_items": ["Action item 1", "Action item 2"]
}`,
    "",
    "CHRONOLOGICAL CONTENT LOGS:",
    formattedLogs || "No content logs were recorded.",
  ].join("\n");
}

function normalizeStructuredNote(raw: Partial<StructuredNote>): StructuredNote {
  return {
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
    action_items: Array.isArray(raw.action_items)
      ? raw.action_items.map((x) => String(x).trim()).filter(Boolean)
      : [],
  };
}

export async function generateStructuredNote(
  params: SummarizeSessionParams
): Promise<StructuredNote> {
  const prompt = buildSummarizePrompt(
    params.sessionType,
    params.targetChatFilter,
    params.logs
  );

  if (params.provider === "groq") {
    if (!params.groqKey) {
      throw new Error("Missing Groq API key.");
    }
    const text = await callGroqChatCompletion(params.groqKey, prompt, 0.25);
    return normalizeStructuredNote(parseJsonSafe<Partial<StructuredNote>>(text, {}));
  }

  if (!params.geminiKey && !params.groqKey) {
    throw new Error("Missing Google Gemini API key.");
  }

  const { text } = await callGeminiWithFallback({
    geminiKey: params.geminiKey,
    groqKey: params.groqKey,
    parts: [{ text: prompt }],
    temperature: 0.25,
    groqFallbackPrompt: prompt,
  });

  return normalizeStructuredNote(parseJsonSafe<Partial<StructuredNote>>(text, {}));
}
