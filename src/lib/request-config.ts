import { createClient, SupabaseClient } from "@supabase/supabase-js";
import type { NextRequest } from "next/server";
import type { AIProvider } from "@/types/tabnote";

export interface ResolvedRequestConfig {
  aiProvider: AIProvider;
  aiKey: string;
  supabaseUrl: string;
  supabaseKey: string;
}

export function resolveRequestConfig(req: NextRequest): ResolvedRequestConfig {
  const headerProvider = req.headers.get("x-ai-provider")?.trim().toLowerCase();
  const envProvider = process.env.AI_PROVIDER?.trim().toLowerCase();
  const aiProvider: AIProvider =
    headerProvider === "groq" || (headerProvider !== "gemini" && envProvider === "groq")
      ? "groq"
      : "gemini";

  const headerAiKey = req.headers.get("x-ai-key")?.trim();
  const envAiKey =
    aiProvider === "groq"
      ? process.env.GROQ_API_KEY?.trim()
      : process.env.GEMINI_API_KEY?.trim();

  const aiKey = headerAiKey || envAiKey || "";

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
    supabaseUrl,
    supabaseKey,
  };
}

export function createSupabaseFromRequest(req: NextRequest): SupabaseClient {
  const { supabaseUrl, supabaseKey } = resolveRequestConfig(req);

  if (!supabaseUrl || !supabaseKey) {
    throw new Error(
      "Missing Supabase credentials. Configure Supabase URL and Anon Key in Settings or environment variables."
    );
  }

  return createClient(supabaseUrl, supabaseKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}
