import { NextRequest, NextResponse } from "next/server";
import { createSupabaseFromRequest } from "@/lib/supabase";

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const supabase = createSupabaseFromRequest(req);

    const { data: session, error: sessionError } = await supabase
      .from("tab_sessions")
      .select("*")
      .eq("id", id)
      .single();

    if (sessionError) {
      return NextResponse.json({ error: sessionError.message }, { status: 404 });
    }

    const { data: logs, error: logsError } = await supabase
      .from("tab_logs")
      .select("*")
      .eq("session_id", id)
      .order("captured_at", { ascending: true });

    if (logsError) {
      return NextResponse.json({ error: logsError.message }, { status: 500 });
    }

    return NextResponse.json({
      session,
      logs: logs || [],
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to load session";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
