import { createClient, SupabaseClient } from "@supabase/supabase-js";
import type { NextRequest } from "next/server";

export function getSupabaseCredentials(req?: NextRequest): {
  supabaseUrl: string;
  supabaseKey: string;
} {
  const supabaseUrl =
    req?.headers.get("x-supabase-url")?.trim() ||
    process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ||
    process.env.SUPABASE_URL?.trim() ||
    "";

  const supabaseKey =
    req?.headers.get("x-supabase-key")?.trim() ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim() ||
    process.env.SUPABASE_ANON_KEY?.trim() ||
    "";

  return { supabaseUrl, supabaseKey };
}

export function createSupabaseFromRequest(req?: NextRequest): SupabaseClient {
  const { supabaseUrl, supabaseKey } = getSupabaseCredentials(req);

  if (!supabaseUrl || !supabaseKey) {
    throw new Error(
      "Missing Supabase credentials. Configure NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY in .env.local or Settings."
    );
  }

  return createClient(supabaseUrl, supabaseKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}
