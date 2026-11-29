import { NextRequest, NextResponse } from "next/server";
import { analyzeCaptureChunk } from "@/lib/ai";
import { resolveRequestConfig } from "@/lib/request-config";
import { createSupabaseFromRequest } from "@/lib/supabase";
import type { CapturePayload, CaptureTarget, SessionMode } from "@/types/tabnote";

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id: sessionId } = await context.params;
    const config = resolveRequestConfig(req);
    const supabase = createSupabaseFromRequest(req);
    const body = (await req.json()) as CapturePayload;

    const sessionType: SessionMode =
      body.session_type === "chat"
        ? "chat"
        : body.session_type === "document"
        ? "document"
        : "meeting";
    const targetFilter = body.target_chat_filter?.trim() || null;
    const sourceType: CaptureTarget =
      body.source_type === "window" || body.source_type === "screen"
        ? body.source_type
        : "tab";
    const isPinned = Boolean(body.is_pinned);

    const extracted = await analyzeCaptureChunk({
      provider: config.aiProvider,
      geminiKey: config.geminiKey,
      groqKey: config.groqKey,
      screenFrameBase64: body.screen_frame_base64 || "",
      audioBase64: body.audio_base64 || null,
      audioMime: body.audio_mime || "audio/webm",
      audioPeakLevel: body.audio_peak_level ?? null,
      sessionType,
      targetChatFilter: targetFilter,
      isPinned,
    });

    if (extracted.context_mismatch) {
      const mismatchReason =
        extracted.mismatch_reason ||
        `Captured content does not match ${sessionType} mode.`;
      console.warn(
        `[TabNote AI] Context mismatch skipped for session ${sessionId}: ${mismatchReason}`
      );
      return NextResponse.json({
        skipped: true,
        context_mismatch: true,
        reason: mismatchReason,
        log: null,
      });
    }

    const hasContent =
      Boolean(extracted.combined_summary) ||
      Boolean(extracted.visual_summary) ||
      Boolean(extracted.audio_transcript);

    if (!extracted.relevant || !hasContent) {
      const skipReason =
        sessionType === "chat"
          ? "Target chat not visible in frame"
          : "No meaningful content detected in this capture.";
      if (sessionType === "chat") {
        console.warn(
          `[TabNote AI] Skipped chat chunk for session ${sessionId}: ${skipReason}`
        );
      }
      return NextResponse.json({
        skipped: true,
        reason: skipReason,
        log: null,
      });
    }

    const nowIso = new Date().toISOString();
    const { data: inserted, error } = await supabase
      .from("tab_logs")
      .insert({
        session_id: sessionId,
        timestamp_label: body.timestamp_label || "",
        visual_summary: extracted.visual_summary || null,
        audio_transcript: extracted.audio_transcript || null,
        combined_summary: extracted.combined_summary || null,
        source_type: sourceType,
        is_pinned: isPinned,
        captured_at: nowIso,
      })
      .select("*")
      .single();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({
      skipped: false,
      log: inserted,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Capture failed";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
