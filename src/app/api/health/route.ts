import { NextRequest, NextResponse } from "next/server";
import { resolveRequestConfig } from "@/lib/request-config";

export async function GET(req: NextRequest) {
  const config = resolveRequestConfig(req);
  const groqConfigured = Boolean(config.groqKey);
  const supabaseConfigured = Boolean(config.supabaseUrl && config.supabaseKey);

  return NextResponse.json(
    {
      ok: groqConfigured && supabaseConfigured,
      provider: "groq",
      groqConfigured,
      supabaseConfigured,
    },
    { status: groqConfigured ? 200 : 503 }
  );
}
