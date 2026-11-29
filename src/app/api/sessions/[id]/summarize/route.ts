import { NextRequest, NextResponse } from "next/server";
import { generateStructuredNote } from "@/lib/ai";
import { resolveRequestConfig } from "@/lib/request-config";
import { createSupabaseFromRequest } from "@/lib/supabase";
import type {
  NoteFormatPreference,
  SessionMode,
  TabLog,
} from "@/types/tabnote";

const VALID_FORMATS = new Set<NoteFormatPreference>([
  "auto",
  "math",
  "physics",
  "business",
  "tech",
  "chat",
  "document",
  "theory",
]);

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id: sessionId } = await context.params;
    const config = resolveRequestConfig(req);
    const supabase = createSupabaseFromRequest(req);

    let noteFormat: NoteFormatPreference = "auto";
    let requestedSessionType: SessionMode | null = null;
    try {
      const body = (await req.json()) as {
        noteFormat?: string;
        sessionType?: string;
      };
      if (
        body?.noteFormat &&
        VALID_FORMATS.has(body.noteFormat as NoteFormatPreference)
      ) {
        noteFormat = body.noteFormat as NoteFormatPreference;
      }
      if (
        body?.sessionType === "meeting" ||
        body?.sessionType === "chat" ||
        body?.sessionType === "document"
      ) {
        requestedSessionType = body.sessionType;
      }
    } catch {
      // Optional JSON body; defaults to "auto"
    }

    const { data: session, error: sessionError } = await supabase
      .from("tab_sessions")
      .select("*")
      .eq("id", sessionId)
      .single();

    if (sessionError || !session) {
      return NextResponse.json(
        { error: sessionError?.message || "Session not found" },
        { status: 404 }
      );
    }

    const sessionType: SessionMode =
      session.session_type === "chat"
        ? "chat"
        : session.session_type === "document"
        ? "document"
        : "meeting";

    if (requestedSessionType && requestedSessionType !== sessionType) {
      return NextResponse.json(
        {
          error:
            "Generating failed: Context mismatch between selected mode and captured content.",
        },
        { status: 422 }
      );
    }

    const { data: logs, error: logsError } = await supabase
      .from("tab_logs")
      .select("*")
      .eq("session_id", sessionId)
      .order("captured_at", { ascending: true });

    if (logsError) {
      return NextResponse.json({ error: logsError.message }, { status: 500 });
    }

    if (!logs || logs.length === 0) {
      return NextResponse.json(
        {
          error:
            "Generating failed: Context mismatch between selected mode and captured content.",
        },
        { status: 422 }
      );
    }

    const finalNote = await generateStructuredNote({
      provider: config.aiProvider,
      geminiKey: config.geminiKey,
      groqKey: config.groqKey,
      sessionType,
      targetChatFilter: session.target_chat_filter,
      noteFormat,
      logs: logs as TabLog[],
    });

    const { data: updatedSession, error: updateError } = await supabase
      .from("tab_sessions")
      .update({
        title: finalNote.title || session.title,
        final_note: finalNote,
        status: "completed",
        updated_at: new Date().toISOString(),
      })
      .eq("id", sessionId)
      .select("*")
      .single();

    if (updateError) {
      return NextResponse.json({ error: updateError.message }, { status: 500 });
    }

    return NextResponse.json({
      session: updatedSession,
      final_note: finalNote,
      detected_domain: finalNote.detected_domain || "theory",
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Summarization failed";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
