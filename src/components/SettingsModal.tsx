"use client";

import React, { useState, useEffect } from "react";
import { X, KeyRound, Database, CheckCircle2, Sparkles } from "lucide-react";
import type { AIProvider, CredentialsConfig } from "@/types/tabnote";

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  credentials: CredentialsConfig;
  onSave: (next: CredentialsConfig) => void;
}

export function SettingsModal({
  isOpen,
  onClose,
  credentials,
  onSave,
}: SettingsModalProps) {
  const [form, setForm] = useState<CredentialsConfig>(credentials);

  useEffect(() => {
    if (isOpen) {
      setForm(credentials);
    }
  }, [isOpen, credentials]);

  if (!isOpen) return null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onSave(form);
    onClose();
  };

  const setProvider = (aiProvider: AIProvider) => {
    setForm((prev) => ({ ...prev, aiProvider }));
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-xs">
      <div className="w-full max-w-lg rounded-2xl border border-sky-100 bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-sky-100 px-6 py-4">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-sky-50 text-sky-600">
              <KeyRound className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                API Keys &amp; Supabase Settings
              </h2>
              <p className="text-xs text-slate-500">
                Stored locally in your browser &amp; sent via request headers.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-600"
            aria-label="Close settings"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-5 p-6">
          <div>
            <label className="mb-2 block text-xs font-semibold uppercase tracking-wide text-slate-600">
              Active Cloud AI Provider
            </label>
            <div className="grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={() => setProvider("gemini")}
                className={`flex flex-col items-start rounded-xl border p-3 text-left transition ${
                  form.aiProvider === "gemini"
                    ? "border-sky-600 bg-sky-50/70 ring-1 ring-sky-600"
                    : "border-slate-200 bg-white hover:border-sky-300"
                }`}
              >
                <div className="flex w-full items-center justify-between">
                  <span className="text-sm font-semibold text-slate-900">
                    Google Gemini
                  </span>
                  <span className="inline-flex items-center gap-1 rounded-full bg-sky-100 px-2 py-0.5 text-[10px] font-semibold text-sky-700">
                    <Sparkles className="h-2.5 w-2.5" /> Recommended
                  </span>
                </div>
                <span className="mt-1 text-[11px] text-slate-500">
                  gemini-3.5-flash-lite + gemini-3.8-flash
                </span>
              </button>

              <button
                type="button"
                onClick={() => setProvider("groq")}
                className={`flex flex-col items-start rounded-xl border p-3 text-left transition ${
                  form.aiProvider === "groq"
                    ? "border-sky-600 bg-sky-50/70 ring-1 ring-sky-600"
                    : "border-slate-200 bg-white hover:border-sky-300"
                }`}
              >
                <span className="text-sm font-semibold text-slate-900">
                  Groq Cloud
                </span>
                <span className="mt-1 text-[11px] text-slate-500">
                  whisper-large-v3-turbo + gpt-oss-20b
                </span>
              </button>
            </div>
          </div>

          <div className="space-y-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">
                Google Gemini API Key
              </label>
              <input
                type="password"
                value={form.geminiKey}
                onChange={(e) =>
                  setForm((prev) => ({ ...prev, geminiKey: e.target.value }))
                }
                placeholder="AIzaSy... (or leave blank to use server env)"
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm text-slate-900 outline-none transition focus:border-sky-500 focus:ring-2 focus:ring-sky-100"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">
                Groq API Key
              </label>
              <input
                type="password"
                value={form.groqKey}
                onChange={(e) =>
                  setForm((prev) => ({ ...prev, groqKey: e.target.value }))
                }
                placeholder="gsk_... (or leave blank to use server env)"
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm text-slate-900 outline-none transition focus:border-sky-500 focus:ring-2 focus:ring-sky-100"
              />
            </div>
          </div>

          <div className="space-y-3 border-t border-slate-100 pt-4">
            <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-slate-600">
              <Database className="h-3.5 w-3.5 text-sky-600" />
              Supabase Connection
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">
                Supabase Project URL
              </label>
              <input
                type="url"
                value={form.supabaseUrl}
                onChange={(e) =>
                  setForm((prev) => ({ ...prev, supabaseUrl: e.target.value }))
                }
                placeholder="https://your-project.supabase.co"
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm text-slate-900 outline-none transition focus:border-sky-500 focus:ring-2 focus:ring-sky-100"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">
                Supabase Anon Key
              </label>
              <input
                type="password"
                value={form.supabaseKey}
                onChange={(e) =>
                  setForm((prev) => ({ ...prev, supabaseKey: e.target.value }))
                }
                placeholder="eyJ... or sb_publishable_..."
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm text-slate-900 outline-none transition focus:border-sky-500 focus:ring-2 focus:ring-sky-100"
              />
            </div>
          </div>

          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-600 transition hover:bg-slate-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-4 py-2 text-sm font-semibold text-white shadow-xs transition hover:bg-sky-700"
            >
              <CheckCircle2 className="h-4 w-4" />
              Save Credentials
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
