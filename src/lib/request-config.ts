import type { NextRequest } from "next/server";
import type { AIProvider } from "@/types/tabnote";

export interface ResolvedRequestConfig {
  aiProvider: AIProvider;
  groqKey: string;
  supabaseUrl: string;
  supabaseKey: string;
}

export function resolveRequestConfig(req: NextRequest): ResolvedRequestConfig {
  const headerGroqKey = req.headers.get("x-groq-key")?.trim() || "";
  const headerAiKey = req.headers.get("x-ai-key")?.trim() || "";

  const groqKey =
    headerGroqKey || headerAiKey || process.env.GROQ_API_KEY?.trim() || "";

  const supabaseUrl =
    req.headers.get("x-supabase-url")?.trim() ||
    process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ||
    process.env.SUPABASE_URL?.trim() ||
    "";

  const supabaseKey =
    req.headers.get("x-supabase-key")?.trim() ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim() ||
    process.env.SUPABASE_ANON_KEY?.trim() ||
    "";

  return {
    aiProvider: "groq",
    groqKey,
    supabaseUrl,
    supabaseKey,
  };
}
