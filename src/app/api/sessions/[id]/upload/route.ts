import { NextRequest, NextResponse } from "next/server";
import { analyzeCaptureChunk, analyzeUploadedPdf } from "@/lib/ai";
import { resolveRequestConfig } from "@/lib/request-config";
import { createSupabaseFromRequest } from "@/lib/supabase";
import type { SessionMode } from "@/types/tabnote";

const ALLOWED_IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp"]);

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id: sessionId } = await context.params;
    const config = resolveRequestConfig(req);
    const supabase = createSupabaseFromRequest(req);

    const formData = await req.formData();
    const file = formData.get("file");
    const rawSessionType = String(formData.get("sessionType") || "").trim();
    const rawFilter =
      formData.get("targetChatFilter") ?? formData.get("documentFocus");
    const targetFilter =
      typeof rawFilter === "string" ? rawFilter.trim() || null : null;

    if (rawSessionType === "meeting") {
      return NextResponse.json(
        {
          error:
            "File upload is only supported in Chat Thread and Documents / Articles modes.",
        },
        { status: 400 }
      );
    }

    if (rawSessionType !== "chat" && rawSessionType !== "document") {
      return NextResponse.json(
        { error: "Invalid sessionType. Expected 'chat' or 'document'." },
        { status: 400 }
      );
    }

    const sessionType: Exclude<SessionMode, "meeting"> = rawSessionType;

    if (!(file instanceof File)) {
      return NextResponse.json(
        { error: "No file provided in upload form data." },
        { status: 400 }
      );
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

    if (session.session_type !== sessionType) {
      return NextResponse.json(
        {
          error:
            "Generating failed: Context mismatch between selected mode and uploaded file.",
        },
        { status: 422 }
      );
    }

    const fileName = file.name || "uploaded-file";
    const ext = fileName.split(".").pop()?.toLowerCase() || "";
    const mime = (file.type || "").toLowerCase();
    const isPdf = mime === "application/pdf" || ext === "pdf";
    const isImage = mime.startsWith("image/") || ALLOWED_IMAGE_EXTS.has(ext);

    if (!isPdf && !isImage) {
      return NextResponse.json(
        {
          error: `Unsupported file type "${fileName}". Upload PNG, JPG, JPEG, WEBP, or PDF files.`,
        },
        { status: 400 }
      );
    }

    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    if (isPdf) {
      const pdfResult = await analyzeUploadedPdf({
        groqKey: config.groqKey,
        pdfBuffer: buffer,
        fileName,
        sessionType,
        targetChatFilter: targetFilter,
      });

      if (pdfResult.context_mismatch) {
        return NextResponse.json(
          {
            error:
              "Generating failed: Context mismatch between selected mode and uploaded file.",
            details: pdfResult.mismatch_reason,
          },
          { status: 422 }
        );
      }

      if (pdfResult.pages.length === 0) {
        return NextResponse.json({
          skipped: true,
          reason:
            sessionType === "chat" && targetFilter
              ? `Target chat "${targetFilter}" not found in "${fileName}".`
              : `No readable content extracted from "${fileName}".`,
          logs: [],
          log: null,
        });
      }

      const nowIso = new Date().toISOString();
      const rowsToInsert = pdfResult.pages.map((pg) => ({
        session_id: sessionId,
        timestamp_label: pg.pageLabel,
        visual_summary: pg.chunk.visual_summary || null,
        audio_transcript: null,
        combined_summary: pg.chunk.combined_summary || null,
        source_type: "upload",
        is_pinned: false,
        captured_at: nowIso,
      }));

      const { data: insertedLogs, error: insertError } = await supabase
        .from("tab_logs")
        .insert(rowsToInsert)
        .select("*");

      if (insertError) {
        return NextResponse.json(
          { error: insertError.message },
          { status: 500 }
        );
      }

      return NextResponse.json({
        skipped: false,
        logs: insertedLogs || [],
        log: insertedLogs?.[0] || null,
      });
    }

    // Image file path (.png, .jpg, .jpeg, .webp)
    const imageBase64 = `data:${mime || "image/jpeg"};base64,${buffer.toString(
      "base64"
    )}`;

    const extracted = await analyzeCaptureChunk({
      groqKey: config.groqKey,
      screenFrameBase64: imageBase64,
      audioBase64: null,
      audioMime: null,
      audioPeakLevel: 0,
      sessionType,
      targetChatFilter: targetFilter,
      isPinned: false,
      retryOn429: true,
    });

    if (extracted.context_mismatch) {
      return NextResponse.json(
        {
          error:
            "Generating failed: Context mismatch between selected mode and uploaded file.",
          details: extracted.mismatch_reason,
        },
        { status: 422 }
      );
    }

    const hasContent =
      Boolean(extracted.combined_summary) || Boolean(extracted.visual_summary);

    if (!extracted.relevant || !hasContent) {
      return NextResponse.json({
        skipped: true,
        reason:
          sessionType === "chat" && targetFilter
            ? `Target chat "${targetFilter}" not visible in "${fileName}".`
            : `No readable content extracted from "${fileName}".`,
        logs: [],
        log: null,
      });
    }

    const { data: inserted, error: insertError } = await supabase
      .from("tab_logs")
      .insert({
        session_id: sessionId,
        timestamp_label: fileName,
        visual_summary: extracted.visual_summary || null,
        audio_transcript: null,
        combined_summary: extracted.combined_summary || null,
        source_type: "upload",
        is_pinned: false,
        captured_at: new Date().toISOString(),
      })
      .select("*")
      .single();

    if (insertError) {
      return NextResponse.json(
        { error: insertError.message },
        { status: 500 }
      );
    }

    return NextResponse.json({
      skipped: false,
      logs: inserted ? [inserted] : [],
      log: inserted,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "File upload failed";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
