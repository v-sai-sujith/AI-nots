import type {
  AIProvider,
  SessionMode,
  StructuredNote,
  TabLog,
} from "@/types/tabnote";

export interface ExtractedChunk {
  relevant: boolean;
  visual_content: string;
  audio_transcript: string;
  combined_summary: string;
}

interface AnalyzeChunkParams {
  provider: AIProvider;
  apiKey: string;
  screenFrameBase64: string;
  audioBase64?: string | null;
  audioMime?: string | null;
  sessionType: SessionMode;
  targetChatFilter?: string | null;
  isPinned?: boolean;
}

interface SummarizeSessionParams {
  provider: AIProvider;
  apiKey: string;
  sessionType: SessionMode;
  targetChatFilter?: string | null;
  logs: TabLog[];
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
      '{ "relevant": boolean, "visual_content": string, "audio_transcript": string, "combined_summary": string }',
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
    "3. If there is no meaningful content (e.g., blank screen and silence), set \"relevant\": false and leave fields empty.",
    "4. Return ONLY valid JSON with this exact schema:",
    '{ "relevant": boolean, "visual_content": string, "audio_transcript": string, "combined_summary": string }',
  ]
    .filter(Boolean)
    .join("\n");
}

async function analyzeWithGemini(
  params: AnalyzeChunkParams
): Promise<ExtractedChunk> {
  const systemPrompt = buildCaptureSystemPrompt(
    params.sessionType,
    params.targetChatFilter,
    params.isPinned
  );

  const parts: Array<Record<string, unknown>> = [
    { text: systemPrompt },
  ];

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

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(
    params.apiKey
  )}`;

  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts }],
      generationConfig: {
        responseMimeType: "application/json",
        temperature: 0.2,
      },
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini capture error (${res.status}): ${errText}`);
  }

  const data = (await res.json()) as {
    candidates?: Array<{
      content?: { parts?: Array<{ text?: string }> };
    }>;
  };

  const text = data.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
  const parsed = parseJsonSafe<Partial<ExtractedChunk>>(text, {});

  return {
    relevant: Boolean(parsed.relevant),
    visual_content: (parsed.visual_content || "").trim(),
    audio_transcript: (parsed.audio_transcript || "").trim(),
    combined_summary: (parsed.combined_summary || "").trim(),
  };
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

async function analyzeWithGroq(
  params: AnalyzeChunkParams
): Promise<ExtractedChunk> {
  let audioTranscript = "";
  if (params.audioBase64) {
    audioTranscript = await transcribeWithGroqWhisper(
      params.apiKey,
      params.audioBase64,
      params.audioMime || "audio/webm"
    );
  }

  if (!audioTranscript) {
    return {
      relevant: false,
      visual_content: "",
      audio_transcript: "",
      combined_summary: "",
    };
  }

  const systemPrompt = buildCaptureSystemPrompt(
    params.sessionType,
    params.targetChatFilter,
    params.isPinned
  );

  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${params.apiKey}`,
    },
    body: JSON.stringify({
      model: "openai/gpt-oss-20b",
      temperature: 0.2,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: systemPrompt },
        {
          role: "user",
          content: `Audio transcript from this 15-second segment:\n${audioTranscript}`,
        },
      ],
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Groq analysis error (${res.status}): ${errText}`);
  }

  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };

  const text = data.choices?.[0]?.message?.content || "{}";
  const parsed = parseJsonSafe<Partial<ExtractedChunk>>(text, {});

  return {
    relevant: Boolean(parsed.relevant),
    visual_content: (parsed.visual_content || "").trim(),
    audio_transcript: (parsed.audio_transcript || audioTranscript).trim(),
    combined_summary: (parsed.combined_summary || "").trim(),
  };
}

export async function analyzeCaptureChunk(
  params: AnalyzeChunkParams
): Promise<ExtractedChunk> {
  if (!params.apiKey) {
    throw new Error(
      `Missing ${params.provider === "groq" ? "Groq" : "Google Gemini"} API key.`
    );
  }

  if (params.provider === "groq") {
    return analyzeWithGroq(params);
  }
  return analyzeWithGemini(params);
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
      if (log.visual_content) {
        parts.push(`Visual Content: ${log.visual_content}`);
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
  if (!params.apiKey) {
    throw new Error(
      `Missing ${params.provider === "groq" ? "Groq" : "Google Gemini"} API key.`
    );
  }

  const prompt = buildSummarizePrompt(
    params.sessionType,
    params.targetChatFilter,
    params.logs
  );

  if (params.provider === "groq") {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${params.apiKey}`,
      },
      body: JSON.stringify({
        model: "openai/gpt-oss-20b",
        temperature: 0.25,
        response_format: { type: "json_object" },
        messages: [{ role: "user", content: prompt }],
      }),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Groq summarize error (${res.status}): ${errText}`);
    }

    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const text = data.choices?.[0]?.message?.content || "{}";
    return normalizeStructuredNote(parseJsonSafe<Partial<StructuredNote>>(text, {}));
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent?key=${encodeURIComponent(
    params.apiKey
  )}`;

  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: "application/json",
        temperature: 0.25,
      },
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini summarize error (${res.status}): ${errText}`);
  }

  const data = (await res.json()) as {
    candidates?: Array<{
      content?: { parts?: Array<{ text?: string }> };
    }>;
  };
  const text = data.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
  return normalizeStructuredNote(parseJsonSafe<Partial<StructuredNote>>(text, {}));
}
