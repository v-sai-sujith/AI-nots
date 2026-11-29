import { NextRequest, NextResponse } from "next/server";
import { createSupabaseFromRequest } from "@/lib/supabase";
import type { SessionMode } from "@/types/tabnote";

export async function GET(req: NextRequest) {
  try {
    const supabase = createSupabaseFromRequest(req);
    const { data, error } = await supabase
      .from("tab_sessions")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(50);

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ sessions: data || [] });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to list sessions";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const supabase = createSupabaseFromRequest(req);
    const body = (await req.json()) as {
      title?: string;
      session_type?: SessionMode;
      target_chat_filter?: string | null;
    };

    const sessionType: SessionMode =
      body.session_type === "chat"
        ? "chat"
        : body.session_type === "document"
        ? "document"
        : "meeting";
    const targetFilter =
      sessionType === "chat" || sessionType === "document"
        ? body.target_chat_filter?.trim() || null
        : null;

    const defaultTitle =
      sessionType === "chat"
        ? targetFilter
          ? `Chat: ${targetFilter}`
          : "Chat Thread Session"
        : sessionType === "document"
        ? targetFilter
          ? `Doc: ${targetFilter}`
          : "Document / Article Session"
        : "Meeting / Lecture Session";

    const { data, error } = await supabase
      .from("tab_sessions")
      .insert({
        title: body.title?.trim() || defaultTitle,
        session_type: sessionType,
        target_chat_filter: targetFilter,
        status: "recording",
      })
      .select("*")
      .single();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ session: data }, { status: 201 });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to create session";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
