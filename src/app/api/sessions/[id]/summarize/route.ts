import { NextRequest, NextResponse } from "next/server";
import { generateStructuredNote } from "@/lib/ai";
import { resolveRequestConfig } from "@/lib/request-config";
import { createSupabaseFromRequest } from "@/lib/supabase";
import type { SessionMode, TabLog } from "@/types/tabnote";

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id: sessionId } = await context.params;
    const config = resolveRequestConfig(req);
    const supabase = createSupabaseFromRequest(req);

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
            "No captured logs found for this session. Capture content before generating a note.",
        },
        { status: 400 }
      );
    }

    const sessionType: SessionMode =
      session.session_type === "chat" ? "chat" : "meeting";

    const finalNote = await generateStructuredNote({
      provider: config.aiProvider,
      geminiKey: config.geminiKey,
      groqKey: config.groqKey,
      sessionType,
      targetChatFilter: session.target_chat_filter,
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
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Summarization failed";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
