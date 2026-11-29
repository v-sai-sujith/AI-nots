import type { NextRequest } from "next/server";
import type { AIProvider } from "@/types/tabnote";

export interface ResolvedRequestConfig {
  aiProvider: AIProvider;
  aiKey: string;
  geminiKey: string;
  groqKey: string;
  supabaseUrl: string;
  supabaseKey: string;
}

export function resolveRequestConfig(req: NextRequest): ResolvedRequestConfig {
  const headerProvider = req.headers.get("x-ai-provider")?.trim().toLowerCase();
  const envProvider = process.env.AI_PROVIDER?.trim().toLowerCase();
  const aiProvider: AIProvider =
    headerProvider === "groq" ||
    (headerProvider !== "gemini" && envProvider === "groq")
      ? "groq"
      : "gemini";

  const headerAiKey = req.headers.get("x-ai-key")?.trim() || "";
  const headerGeminiKey = req.headers.get("x-gemini-key")?.trim() || "";
  const headerGroqKey = req.headers.get("x-groq-key")?.trim() || "";

  const geminiKey =
    headerGeminiKey ||
    (aiProvider === "gemini" ? headerAiKey : "") ||
    process.env.GEMINI_API_KEY?.trim() ||
    "";

  const groqKey =
    headerGroqKey ||
    (aiProvider === "groq" ? headerAiKey : "") ||
    process.env.GROQ_API_KEY?.trim() ||
    "";

  const aiKey = aiProvider === "groq" ? groqKey : geminiKey;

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
    aiProvider,
    aiKey,
    geminiKey,
    groqKey,
    supabaseUrl,
    supabaseKey,
  };
}
