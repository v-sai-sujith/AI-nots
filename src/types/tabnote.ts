export type AIProvider = "gemini" | "groq";

export type SessionMode = "meeting" | "chat";

export type CaptureTarget = "tab" | "window" | "screen";

export interface DetailContextItem {
  topic: string;
  explanation: string;
}

export interface StructuredNote {
  title: string;
  summary: string;
  key_points: string[];
  details_and_context: DetailContextItem[];
  action_items: string[];
}

export interface TabSession {
  id: string;
  title: string;
  session_type: SessionMode;
  target_chat_filter: string | null;
  status: "recording" | "completed" | "paused" | string;
  final_note: StructuredNote | null;
  created_at: string;
  updated_at?: string;
}

export interface TabLog {
  id: string;
  session_id: string;
  timestamp_label: string;
  visual_summary: string | null;
  audio_transcript: string | null;
  combined_summary: string | null;
  source_type: CaptureTarget | string;
  is_pinned: boolean;
  captured_at: string;
  created_at?: string;
}

export interface CapturePayload {
  timestamp_label: string;
  screen_frame_base64: string;
  audio_base64?: string | null;
  audio_mime?: string | null;
  session_type: SessionMode;
  target_chat_filter?: string | null;
  source_type?: CaptureTarget;
  is_pinned?: boolean;
}

export interface CredentialsConfig {
  aiProvider: AIProvider;
  geminiKey: string;
  groqKey: string;
  supabaseUrl: string;
  supabaseKey: string;
}
