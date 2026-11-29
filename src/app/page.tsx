"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  AppWindow,
  BookOpen,
  CheckCircle2,
  ClipboardList,
  Download,
  FileText,
  FolderOpen,
  Layers,
  Loader2,
  MessageSquareText,
  Mic,
  Monitor,
  Pause,
  Pin,
  Play,
  Radio,
  RefreshCw,
  Settings,
  Sparkles,
  Square,
  Upload,
  Users,
  Video,
  X,
} from "lucide-react";
import { SettingsModal } from "@/components/SettingsModal";
import { getDomainMeta } from "@/lib/domain-labels";
import { exportNoteToPdf } from "@/lib/pdf-export";
import type {
  CaptureTarget,
  CredentialsConfig,
  NoteFormatPreference,
  SessionMode,
  StructuredNote,
  TabLog,
  TabSession,
} from "@/types/tabnote";

const STORAGE_KEY = "tabnote_credentials_v1";
const MEETING_CAPTURE_INTERVAL_MS = 15000;
const CHAT_CAPTURE_INTERVAL_MS = 4000;
const DOCUMENT_CAPTURE_INTERVAL_MS = 5000;

const ENV_SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL || "";
const ENV_SUPABASE_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";

const DEFAULT_CREDENTIALS: CredentialsConfig = {
  groqKey: "",
  supabaseUrl: ENV_SUPABASE_URL,
  supabaseKey: ENV_SUPABASE_KEY,
};

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const res = typeof reader.result === "string" ? reader.result : "";
      const idx = res.indexOf(",");
      resolve(idx !== -1 ? res.slice(idx + 1) : res);
    };
    reader.onerror = () => reject(new Error("Failed to read audio blob"));
    reader.readAsDataURL(blob);
  });
}

function formatElapsedLabel(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function downscaleImageFile(file: File): Promise<File> {
  if (!file.type.startsWith("image/")) return file;
  try {
    const objectUrl = URL.createObjectURL(file);
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Image decode failed"));
      el.src = objectUrl;
    });
    URL.revokeObjectURL(objectUrl);

    const maxWidth = 1280;
    const scale = img.width > maxWidth ? maxWidth / img.width : 1;
    const width = Math.round(img.width * scale);
    const height = Math.round(img.height * scale);

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return file;
    ctx.drawImage(img, 0, 0, width, height);

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", 0.72)
    );
    if (!blob) return file;
    const baseName = file.name.replace(/\.[^.]+$/, "") || "screenshot";
    return new File([blob], `${baseName}.jpg`, { type: "image/jpeg" });
  } catch {
    return file;
  }
}

export default function TabNotePage() {
  const [credentials, setCredentials] =
    useState<CredentialsConfig>(DEFAULT_CREDENTIALS);
  const [settingsOpen, setSettingsOpen] = useState(false);

  // Session & capture configuration
  const [sessionMode, setSessionMode] = useState<SessionMode>("meeting");
  const [targetChatFilter, setTargetChatFilter] = useState("");
  const [captureTarget, setCaptureTarget] = useState<CaptureTarget>("tab");
  const [noteFormat, setNoteFormat] = useState<NoteFormatPreference>("auto");

  // Recording state
  const [isRecording, setIsRecording] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [isSummarizing, setIsSummarizing] = useState(false);
  const [isCapturingChunk, setIsCapturingChunk] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [audioLevel, setAudioLevel] = useState(0);
  const [hasAudioTrack, setHasAudioTrack] = useState(false);

  // Data state
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(null);
  const [loadedSessionMode, setLoadedSessionMode] =
    useState<SessionMode | null>(null);
  const [logs, setLogs] = useState<TabLog[]>([]);
  const [finalNote, setFinalNote] = useState<StructuredNote | null>(null);
  const [savedSessions, setSavedSessions] = useState<TabSession[]>([]);
  const [supabaseConnected, setSupabaseConnected] = useState<boolean | null>(null);
  const [serverGroqReady, setServerGroqReady] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [captureNotice, setCaptureNotice] = useState<string | null>(null);

  // File upload state (Chat & Document modes only)
  const [queuedFiles, setQueuedFiles] = useState<File[]>([]);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [isUploadingFiles, setIsUploadingFiles] = useState(false);
  const [uploadProgressText, setUploadProgressText] = useState<string | null>(
    null
  );
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Refs for stable interval & media access
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const rafRef = useRef<number | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const initialCaptureTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  const captureTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const clockTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const credentialsRef = useRef(credentials);
  const isPausedRef = useRef(isPaused);
  const isRecordingRef = useRef(isRecording);
  const sessionIdRef = useRef(currentSessionId);
  const sessionModeRef = useRef(sessionMode);
  const targetFilterRef = useRef(targetChatFilter);
  const captureTargetRef = useRef(captureTarget);
  const noteFormatRef = useRef<NoteFormatPreference>(noteFormat);
  const elapsedRef = useRef(elapsedSeconds);
  const logsRef = useRef<TabLog[]>(logs);
  const maxAudioLevelInWindowRef = useRef<number>(0);
  const isCapturingInFlightRef = useRef<boolean>(false);
  const inFlightCapturePromiseRef = useRef<Promise<void> | null>(null);
  const hasContextMismatchRef = useRef<boolean>(false);

  useEffect(() => {
    credentialsRef.current = credentials;
  }, [credentials]);

  useEffect(() => {
    isPausedRef.current = isPaused;
  }, [isPaused]);

  useEffect(() => {
    isRecordingRef.current = isRecording;
  }, [isRecording]);

  useEffect(() => {
    sessionIdRef.current = currentSessionId;
  }, [currentSessionId]);

  useEffect(() => {
    sessionModeRef.current = sessionMode;
  }, [sessionMode]);

  useEffect(() => {
    targetFilterRef.current = targetChatFilter;
  }, [targetChatFilter]);

  useEffect(() => {
    captureTargetRef.current = captureTarget;
  }, [captureTarget]);

  useEffect(() => {
    noteFormatRef.current = noteFormat;
  }, [noteFormat]);

  useEffect(() => {
    elapsedRef.current = elapsedSeconds;
  }, [elapsedSeconds]);

  useEffect(() => {
    logsRef.current = logs;
  }, [logs]);

  const buildAuthHeaders = useCallback(
    (creds: CredentialsConfig = credentialsRef.current): Record<string, string> => {
      const groqKey = creds.groqKey.trim();
      const headers: Record<string, string> = {
        "x-ai-provider": "groq",
      };
      if (groqKey) {
        headers["x-ai-key"] = groqKey;
        headers["x-groq-key"] = groqKey;
      }
      if (creds.supabaseUrl.trim())
        headers["x-supabase-url"] = creds.supabaseUrl.trim();
      if (creds.supabaseKey.trim())
        headers["x-supabase-key"] = creds.supabaseKey.trim();
      return headers;
    },
    []
  );

  const buildHeaders = useCallback(
    (creds: CredentialsConfig = credentialsRef.current): Record<string, string> => ({
      "Content-Type": "application/json",
      ...buildAuthHeaders(creds),
    }),
    [buildAuthHeaders]
  );

  const fetchSavedSessions = useCallback(
    async (creds?: CredentialsConfig) => {
      try {
        const res = await fetch("/api/sessions", {
          headers: buildHeaders(creds),
        });
        if (!res.ok) {
          setSupabaseConnected(false);
          return;
        }
        const data = (await res.json()) as { sessions?: TabSession[] };
        setSavedSessions(data.sessions || []);
        setSupabaseConnected(true);
      } catch {
        setSupabaseConnected(false);
      }
    },
    [buildHeaders]
  );

  const checkHealth = useCallback(
    async (creds?: CredentialsConfig) => {
      try {
        const res = await fetch("/api/health", {
          headers: buildAuthHeaders(creds),
        });
        const data = (await res.json()) as {
          groqConfigured?: boolean;
          supabaseConfigured?: boolean;
        };
        setServerGroqReady(Boolean(data.groqConfigured));
        if (typeof data.supabaseConfigured === "boolean" && !data.supabaseConfigured) {
          setSupabaseConnected(false);
        }
      } catch {
        // Ignore network errors on health check
      }
    },
    [buildAuthHeaders]
  );

  // Load credentials from localStorage on mount
  useEffect(() => {
    let loaded = { ...DEFAULT_CREDENTIALS };
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<CredentialsConfig>;
        loaded = {
          groqKey: parsed.groqKey?.trim() || "",
          supabaseUrl: parsed.supabaseUrl?.trim() || ENV_SUPABASE_URL,
          supabaseKey: parsed.supabaseKey?.trim() || ENV_SUPABASE_KEY,
        };
      }
    } catch {
      // Ignore malformed localStorage
    }
    setCredentials(loaded);
    credentialsRef.current = loaded;
    void checkHealth(loaded);
    void fetchSavedSessions(loaded);
  }, [checkHealth, fetchSavedSessions]);

  const handleSaveCredentials = (next: CredentialsConfig) => {
    setCredentials(next);
    credentialsRef.current = next;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage quota errors
    }
    setErrorMessage(null);
    void checkHealth(next);
    void fetchSavedSessions(next);
  };

  const cleanupMedia = useCallback(() => {
    if (initialCaptureTimerRef.current) {
      clearTimeout(initialCaptureTimerRef.current);
      initialCaptureTimerRef.current = null;
    }
    if (captureTimerRef.current) {
      clearInterval(captureTimerRef.current);
      captureTimerRef.current = null;
    }
    if (clockTimerRef.current) {
      clearInterval(clockTimerRef.current);
      clockTimerRef.current = null;
    }
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (
      mediaRecorderRef.current &&
      mediaRecorderRef.current.state !== "inactive"
    ) {
      try {
        mediaRecorderRef.current.stop();
      } catch {
        // Ignore recorder stop errors
      }
    }
    mediaRecorderRef.current = null;
    audioChunksRef.current = [];

    if (audioContextRef.current) {
      void audioContextRef.current.close().catch(() => {});
      audioContextRef.current = null;
    }
    analyserRef.current = null;

    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setAudioLevel(0);
    maxAudioLevelInWindowRef.current = 0;
    isCapturingInFlightRef.current = false;
    inFlightCapturePromiseRef.current = null;
    setCaptureNotice(null);
    setHasAudioTrack(false);
  }, []);

  useEffect(() => {
    return () => cleanupMedia();
  }, [cleanupMedia]);

  const waitForVideoReady = async (
    video: HTMLVideoElement,
    timeoutMs = 3000
  ): Promise<boolean> => {
    if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
      return true;
    }

    try {
      await video.play();
    } catch {
      // Ignore autoplay promise rejection if stream not ready yet
    }

    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (
        video.readyState >= 2 &&
        video.videoWidth > 0 &&
        video.videoHeight > 0
      ) {
        return true;
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    return (
      video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0
    );
  };

  const captureVideoFrame = async (): Promise<string> => {
    const video = videoRef.current;
    if (!video) return "";

    const ready = await waitForVideoReady(video, 2000);
    if (!ready || video.videoWidth === 0 || video.videoHeight === 0) {
      return "";
    }

    const maxWidth = 1280;
    const scale =
      video.videoWidth > maxWidth ? maxWidth / video.videoWidth : 1;
    const width = Math.round(video.videoWidth * scale);
    const height = Math.round(video.videoHeight * scale);

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return "";
    ctx.drawImage(video, 0, 0, width, height);
    return canvas.toDataURL("image/jpeg", 0.72);
  };

  const flushAudioChunk = (): Promise<{
    base64: string | null;
    mime: string | null;
  }> => {
    return new Promise((resolve) => {
      const recorder = mediaRecorderRef.current;
      const stream = streamRef.current;
      if (!recorder || recorder.state === "inactive") {
        resolve({ base64: null, mime: null });
        return;
      }

      let settled = false;
      const finish = (val: { base64: string | null; mime: string | null }) => {
        if (settled) return;
        settled = true;
        clearTimeout(safetyTimer);
        resolve(val);
      };

      const safetyTimer = setTimeout(() => {
        finish({ base64: null, mime: null });
      }, 2000);

      const mimeType = recorder.mimeType || "audio/webm";
      recorder.onstop = async () => {
        const chunks = audioChunksRef.current;
        audioChunksRef.current = [];

        // Restart recorder if still actively recording
        if (isRecordingRef.current && stream && stream.getAudioTracks().length > 0) {
          try {
            const audioStream = new MediaStream(stream.getAudioTracks());
            const nextRecorder = new MediaRecorder(audioStream, {
              mimeType: MediaRecorder.isTypeSupported("audio/webm")
                ? "audio/webm"
                : undefined,
            });
            nextRecorder.ondataavailable = (ev) => {
              if (ev.data && ev.data.size > 0) {
                audioChunksRef.current.push(ev.data);
              }
            };
            mediaRecorderRef.current = nextRecorder;
            nextRecorder.start();
          } catch {
            mediaRecorderRef.current = null;
          }
        }

        if (chunks.length === 0) {
          finish({ base64: null, mime: null });
          return;
        }

        try {
          const blob = new Blob(chunks, { type: mimeType });
          if (blob.size <= 2000) {
            finish({ base64: null, mime: null });
            return;
          }
          const base64 = await blobToBase64(blob);
          finish({ base64, mime: mimeType });
        } catch {
          finish({ base64: null, mime: null });
        }
      };

      try {
        recorder.stop();
      } catch {
        finish({ base64: null, mime: null });
      }
    });
  };

  const sendCaptureChunk = useCallback(
    async (isPinned: boolean) => {
      const sid = sessionIdRef.current;
      if (!sid) return;
      if (isCapturingInFlightRef.current && !isPinned) {
        if (inFlightCapturePromiseRef.current) {
          await inFlightCapturePromiseRef.current;
        }
        return;
      }

      isCapturingInFlightRef.current = true;
      setIsCapturingChunk(true);

      const run = (async () => {
        try {
          const frameBase64 = await captureVideoFrame();
          const peakAudioLevel = maxAudioLevelInWindowRef.current;
          maxAudioLevelInWindowRef.current = 0;

          const audio = isPinned
            ? { base64: null, mime: null }
            : await flushAudioChunk();

          const nonSilentAudioBase64 = peakAudioLevel >= 2 ? audio.base64 : null;

          if (!frameBase64 && !nonSilentAudioBase64) {
            return;
          }

          const res = await fetch(`/api/sessions/${sid}/capture`, {
            method: "POST",
            headers: buildHeaders(),
            body: JSON.stringify({
              timestamp_label: formatElapsedLabel(elapsedRef.current),
              screen_frame_base64: frameBase64,
              audio_base64: nonSilentAudioBase64,
              audio_mime: nonSilentAudioBase64 ? audio.mime : null,
              audio_peak_level: peakAudioLevel,
              session_type: sessionModeRef.current,
              target_chat_filter:
                sessionModeRef.current === "chat" ||
                sessionModeRef.current === "document"
                  ? targetFilterRef.current.trim() || null
                  : null,
              source_type: captureTargetRef.current,
              is_pinned: isPinned,
            }),
          });

          let data: {
            skipped?: boolean;
            context_mismatch?: boolean;
            reason?: string;
            log?: TabLog | null;
            error?: string;
          } = {};
          try {
            data = (await res.json()) as typeof data;
          } catch {
            // Non-JSON response body
          }

          if (!res.ok) {
            const errMsg =
              data.error ||
              `Capture failed (HTTP ${res.status}${res.statusText ? `: ${res.statusText}` : ""}).`;
            const isTransientRateLimit =
              res.status === 429 ||
              res.status === 503 ||
              /\b(429|503)\b|rate.?limit|overloaded|too many requests|service unavailable|timed?\s*out/i.test(
                errMsg
              );
            if (isTransientRateLimit) {
              setCaptureNotice("Retrying next chunk...");
            } else {
              setErrorMessage(errMsg);
            }
            return;
          }

          // Clear any transient error or retry notice once a subsequent capture succeeds
          setErrorMessage(null);
          setCaptureNotice(null);

          if (data.skipped) {
            if (data.context_mismatch) {
              hasContextMismatchRef.current = true;
            }
            const skipMsg = data.reason || "Target chat not visible in frame";
            setStatusMessage(skipMsg);
            setCaptureNotice(skipMsg);
          } else if (data.log) {
            const savedLog = data.log;
            logsRef.current = [...logsRef.current, savedLog];
            setLogs((prev) => [...prev, savedLog]);
            setStatusMessage(
              isPinned
                ? "Pinned moment saved to Supabase Content Log."
                : "Captured and saved content log."
            );
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : "Capture failed";
          setErrorMessage(msg);
        } finally {
          isCapturingInFlightRef.current = false;
          inFlightCapturePromiseRef.current = null;
          setIsCapturingChunk(false);
        }
      })();

      inFlightCapturePromiseRef.current = run;
      await run;
    },
    [buildHeaders]
  );

  const startAudioMonitor = (stream: MediaStream) => {
    const audioTracks = stream.getAudioTracks();
    if (audioTracks.length === 0) {
      setHasAudioTrack(false);
      return;
    }
    setHasAudioTrack(true);

    try {
      const audioCtx = new AudioContext();
      const source = audioCtx.createMediaStreamSource(
        new MediaStream(audioTracks)
      );
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);

      audioContextRef.current = audioCtx;
      analyserRef.current = analyser;

      const dataArray = new Uint8Array(analyser.frequencyBinCount);
      const tick = () => {
        if (!analyserRef.current) return;
        analyserRef.current.getByteFrequencyData(dataArray);
        let sum = 0;
        for (let i = 0; i < dataArray.length; i++) {
          sum += dataArray[i];
        }
        const avg = sum / dataArray.length;
        const level = Math.min(100, Math.round((avg / 128) * 100));
        if (level > maxAudioLevelInWindowRef.current) {
          maxAudioLevelInWindowRef.current = level;
        }
        setAudioLevel(level);
        rafRef.current = requestAnimationFrame(tick);
      };
      rafRef.current = requestAnimationFrame(tick);
    } catch {
      // AudioContext may fail if unsupported
    }

    try {
      const audioStream = new MediaStream(audioTracks);
      const recorder = new MediaRecorder(audioStream, {
        mimeType: MediaRecorder.isTypeSupported("audio/webm")
          ? "audio/webm"
          : undefined,
      });
      audioChunksRef.current = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          audioChunksRef.current.push(ev.data);
        }
      };
      mediaRecorderRef.current = recorder;
      recorder.start();
    } catch {
      mediaRecorderRef.current = null;
    }
  };

  const handleStartCapture = async () => {
    setErrorMessage(null);
    setStatusMessage(null);

    try {
      // 1. Create Supabase session FIRST before opening getDisplayMedia()
      const sessionRes = await fetch("/api/sessions", {
        method: "POST",
        headers: buildHeaders(),
        body: JSON.stringify({
          session_type: sessionMode,
          target_chat_filter:
            sessionMode === "chat" || sessionMode === "document"
              ? targetChatFilter.trim() || null
              : null,
        }),
      });

      let sessionData: {
        session?: TabSession;
        error?: string;
      } = {};
      try {
        sessionData = (await sessionRes.json()) as typeof sessionData;
      } catch {
        // Non-JSON error response
      }

      if (!sessionRes.ok || !sessionData.session) {
        setSupabaseConnected(false);
        setErrorMessage(
          sessionData.error ||
            `Could not create session in Supabase (HTTP ${sessionRes.status}). Check your Supabase credentials and schema.`
        );
        return;
      }

      const newSession = sessionData.session;
      setSupabaseConnected(true);

      // 2. Open browser screen/tab/window capture picker
      type ExtendedDisplayMediaOptions = DisplayMediaStreamOptions & {
        preferCurrentTab?: boolean;
      };

      const captureAudio = sessionMode !== "document";
      let displayOptions: ExtendedDisplayMediaOptions;
      if (captureTarget === "tab") {
        displayOptions = {
          video: { displaySurface: "browser" },
          audio: captureAudio,
          preferCurrentTab: false,
        };
      } else if (captureTarget === "window") {
        displayOptions = {
          video: { displaySurface: "window" },
          audio: captureAudio,
        };
      } else {
        displayOptions = {
          video: { displaySurface: "monitor" },
          audio: captureAudio,
        };
      }

      const stream = await navigator.mediaDevices.getDisplayMedia(displayOptions);
      streamRef.current = stream;

      if (videoRef.current) {
        const video = videoRef.current;
        video.muted = true;
        video.playsInline = true;
        video.srcObject = stream;
        try {
          await video.play();
        } catch {
          // Will retry in waitForVideoReady
        }
        await waitForVideoReady(video, 3000);
      }

      setCurrentSessionId(newSession.id);
      sessionIdRef.current = newSession.id;
      setLoadedSessionMode(sessionMode);
      hasContextMismatchRef.current = false;
      logsRef.current = [];
      setLogs([]);
      setFinalNote(null);
      setElapsedSeconds(0);
      elapsedRef.current = 0;
      setIsPaused(false);
      isPausedRef.current = false;
      setIsRecording(true);
      isRecordingRef.current = true;

      startAudioMonitor(stream);

      // Handle user stopping screen share from browser native bar
      const videoTrack = stream.getVideoTracks()[0];
      if (videoTrack) {
        videoTrack.onended = () => {
          if (isRecordingRef.current) {
            void handleStopAndSummarize();
          }
        };
      }

      clockTimerRef.current = setInterval(() => {
        if (!isPausedRef.current) {
          setElapsedSeconds((prev) => prev + 1);
        }
      }, 1000);

      // Trigger first capture chunk after 2 seconds so logs start populating immediately
      initialCaptureTimerRef.current = setTimeout(() => {
        if (!isPausedRef.current && isRecordingRef.current) {
          void sendCaptureChunk(false);
        }
      }, 2000);

      const intervalMs =
        sessionMode === "chat"
          ? CHAT_CAPTURE_INTERVAL_MS
          : sessionMode === "document"
          ? DOCUMENT_CAPTURE_INTERVAL_MS
          : MEETING_CAPTURE_INTERVAL_MS;

      captureTimerRef.current = setInterval(() => {
        if (!isPausedRef.current && isRecordingRef.current) {
          void sendCaptureChunk(false);
        }
      }, intervalMs);

      setStatusMessage(
        sessionMode === "chat"
          ? "Recording active. Initial capture in 2s, then every 4 seconds for fast chat scrolling."
          : sessionMode === "document"
          ? "Document capture active. Capturing pages every 5 seconds."
          : "Recording active. Initial capture in 2s, then every 15 seconds."
      );
    } catch (err) {
      cleanupMedia();
      const msg =
        err instanceof Error ? err.message : "Screen capture was cancelled.";
      setErrorMessage(msg);
    }
  };

  const handleTogglePause = () => {
    const nextPaused = !isPaused;
    setIsPaused(nextPaused);
    isPausedRef.current = nextPaused;
    if (mediaRecorderRef.current) {
      try {
        if (nextPaused && mediaRecorderRef.current.state === "recording") {
          mediaRecorderRef.current.pause();
        } else if (!nextPaused && mediaRecorderRef.current.state === "paused") {
          mediaRecorderRef.current.resume();
        }
      } catch {
        // Ignore pause/resume errors
      }
    }
    setStatusMessage(nextPaused ? "Capture paused." : "Capture resumed.");
  };

  const handlePinMoment = () => {
    if (!isRecording || (sessionMode !== "chat" && sessionMode !== "document")) {
      return;
    }
    void sendCaptureChunk(true);
  };

  const summarizeSession = useCallback(
    async (sid: string) => {
      if (loadedSessionMode && loadedSessionMode !== sessionModeRef.current) {
        setStatusMessage(null);
        setErrorMessage(
          `Generating failed: Context mismatch between selected mode (${sessionModeRef.current}) and loaded session mode (${loadedSessionMode}).`
        );
        return;
      }

      if (logsRef.current.length === 0) {
        setFinalNote(null);
        setStatusMessage(null);
        setErrorMessage(
          hasContextMismatchRef.current
            ? "Generating failed: Context mismatch between selected mode and captured content."
            : "Generating failed: No content logs were captured in this session (0 entries)."
        );
        return;
      }

      setIsSummarizing(true);
      setStatusMessage("Synthesizing structured notes...");
      setErrorMessage(null);

      try {
        const res = await fetch(`/api/sessions/${sid}/summarize`, {
          method: "POST",
          headers: buildHeaders(),
          body: JSON.stringify({
            noteFormat: noteFormatRef.current,
            sessionType: sessionModeRef.current,
          }),
        });
        let data: {
          final_note?: StructuredNote;
          error?: string;
        } = {};
        try {
          data = (await res.json()) as typeof data;
        } catch {
          // Non-JSON response
        }

        if (!res.ok || !data.final_note) {
          const rawErr =
            data.error ||
            `Context mismatch or summarization error (HTTP ${res.status}).`;
          setErrorMessage(
            rawErr.startsWith("Generating failed")
              ? rawErr
              : `Generating failed: ${rawErr}`
          );
          setStatusMessage(null);
          return;
        }

        setFinalNote(data.final_note);
        setStatusMessage("Note generated and saved to Supabase.");
        void fetchSavedSessions();
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : "Summarization failed.";
        setErrorMessage(
          msg.startsWith("Generating failed")
            ? msg
            : `Generating failed: ${msg}`
        );
        setStatusMessage(null);
      } finally {
        setIsSummarizing(false);
      }
    },
    [buildHeaders, fetchSavedSessions, loadedSessionMode]
  );

  const handleStopAndSummarize = async () => {
    const sid = sessionIdRef.current;

    // Stop interval timers immediately so no new scheduled tick fires
    if (initialCaptureTimerRef.current) {
      clearTimeout(initialCaptureTimerRef.current);
      initialCaptureTimerRef.current = null;
    }
    if (captureTimerRef.current) {
      clearInterval(captureTimerRef.current);
      captureTimerRef.current = null;
    }
    if (clockTimerRef.current) {
      clearInterval(clockTimerRef.current);
      clockTimerRef.current = null;
    }

    setIsRecording(false);
    isRecordingRef.current = false;
    setIsPaused(false);
    isPausedRef.current = false;

    // Wait for any currently in-flight capture request to finish saving first
    if (inFlightCapturePromiseRef.current) {
      await inFlightCapturePromiseRef.current;
    }

    // Flush and capture any remaining audio/frame from the final seconds before stopping
    if (sid && streamRef.current) {
      await sendCaptureChunk(false);
    }

    cleanupMedia();

    if (!sid) return;
    await summarizeSession(sid);
  };

  const handleRegenerateNote = async () => {
    if (!currentSessionId || isRecording || isSummarizing) return;
    await summarizeSession(currentSessionId);
  };

  const addFilesToQueue = (incoming: FileList | File[]) => {
    if (sessionMode !== "chat" && sessionMode !== "document") return;
    const validExts = new Set(["png", "jpg", "jpeg", "webp", "pdf"]);
    const filtered = Array.from(incoming).filter((file) => {
      const ext = file.name.split(".").pop()?.toLowerCase() || "";
      return (
        validExts.has(ext) ||
        file.type === "application/pdf" ||
        file.type.startsWith("image/")
      );
    });
    if (filtered.length === 0) {
      setErrorMessage(
        "Unsupported file format. Please upload PNG, JPG, JPEG, WEBP, or PDF files."
      );
      return;
    }
    setErrorMessage(null);
    setQueuedFiles((prev) => [...prev, ...filtered]);
  };

  const handleRemoveQueuedFile = (index: number) => {
    setQueuedFiles((prev) => prev.filter((_, idx) => idx !== index));
  };

  const handleProcessQueuedFiles = async (autoSummarize: boolean) => {
    if (
      queuedFiles.length === 0 ||
      isUploadingFiles ||
      isSummarizing ||
      (sessionMode !== "chat" && sessionMode !== "document")
    ) {
      return;
    }

    setErrorMessage(null);
    setCaptureNotice(null);
    setIsUploadingFiles(true);

    try {
      // Reuse active matching session or create a new Supabase session
      let sid =
        currentSessionId && loadedSessionMode === sessionMode
          ? currentSessionId
          : null;

      if (!sid) {
        setUploadProgressText("Creating session...");
        const sessionRes = await fetch("/api/sessions", {
          method: "POST",
          headers: buildHeaders(),
          body: JSON.stringify({
            session_type: sessionMode,
            target_chat_filter: targetChatFilter.trim() || null,
          }),
        });

        let sessionData: { session?: TabSession; error?: string } = {};
        try {
          sessionData = (await sessionRes.json()) as typeof sessionData;
        } catch {
          // Non-JSON response
        }

        if (!sessionRes.ok || !sessionData.session) {
          setSupabaseConnected(false);
          setErrorMessage(
            sessionData.error ||
              `Could not create session in Supabase (HTTP ${sessionRes.status}).`
          );
          return;
        }

        sid = sessionData.session.id;
        setSupabaseConnected(true);
        setCurrentSessionId(sid);
        sessionIdRef.current = sid;
        setLoadedSessionMode(sessionMode);
        hasContextMismatchRef.current = false;
        logsRef.current = [];
        setLogs([]);
        setFinalNote(null);
      }

      const filesToProcess = [...queuedFiles];
      for (let i = 0; i < filesToProcess.length; i++) {
        const rawFile = filesToProcess[i];
        setUploadProgressText(
          `Processing file ${i + 1} of ${filesToProcess.length}...`
        );

        const preparedFile = rawFile.type.startsWith("image/")
          ? await downscaleImageFile(rawFile)
          : rawFile;

        const formData = new FormData();
        formData.append("file", preparedFile);
        formData.append("sessionType", sessionMode);
        if (targetChatFilter.trim()) {
          formData.append("targetChatFilter", targetChatFilter.trim());
        }

        const res = await fetch(`/api/sessions/${sid}/upload`, {
          method: "POST",
          headers: buildAuthHeaders(),
          body: formData,
        });

        let data: {
          skipped?: boolean;
          reason?: string;
          logs?: TabLog[];
          log?: TabLog | null;
          error?: string;
        } = {};
        try {
          data = (await res.json()) as typeof data;
        } catch {
          // Non-JSON response
        }

        if (!res.ok) {
          const errMsg =
            data.error ||
            `Generating failed: Upload error on "${rawFile.name}" (HTTP ${res.status}).`;
          if (res.status === 422) {
            hasContextMismatchRef.current = true;
          }
          setErrorMessage(errMsg);
          setStatusMessage(null);
          return;
        }

        if (data.skipped) {
          const msg = data.reason || `Skipped "${rawFile.name}".`;
          setStatusMessage(msg);
          setCaptureNotice(msg);
        } else {
          const newLogs =
            Array.isArray(data.logs) && data.logs.length > 0
              ? data.logs
              : data.log
              ? [data.log]
              : [];
          if (newLogs.length > 0) {
            logsRef.current = [...logsRef.current, ...newLogs];
            setLogs((prev) => [...prev, ...newLogs]);
          }
          setStatusMessage(`Extracted "${rawFile.name}" to Content Log.`);
        }
      }

      setQueuedFiles([]);
      setUploadProgressText(null);
      void fetchSavedSessions();

      if (autoSummarize) {
        await summarizeSession(sid);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "File upload failed.";
      setErrorMessage(
        msg.startsWith("Generating failed")
          ? msg
          : `Generating failed: ${msg}`
      );
    } finally {
      setIsUploadingFiles(false);
      setUploadProgressText(null);
    }
  };

  const handleLoadSession = async (sessionId: string) => {
    if (!sessionId) return;
    setErrorMessage(null);
    setStatusMessage("Loading saved session...");
    try {
      const res = await fetch(`/api/sessions/${sessionId}`, {
        headers: buildHeaders(),
      });
      const data = (await res.json()) as {
        session?: TabSession;
        logs?: TabLog[];
        error?: string;
      };

      if (!res.ok || !data.session) {
        setErrorMessage(data.error || "Failed to load session.");
        return;
      }

      setCurrentSessionId(data.session.id);
      const loadedMode: SessionMode =
        data.session.session_type === "chat"
          ? "chat"
          : data.session.session_type === "document"
          ? "document"
          : "meeting";
      setLoadedSessionMode(loadedMode);
      hasContextMismatchRef.current = false;
      setSessionMode(loadedMode);
      setTargetChatFilter(data.session.target_chat_filter || "");
      const loadedLogs = data.logs || [];
      logsRef.current = loadedLogs;
      setLogs(loadedLogs);
      setFinalNote(data.session.final_note || null);
      setStatusMessage(`Loaded "${data.session.title}".`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to load session";
      setErrorMessage(msg);
    }
  };

  // Status badges
  const hasCustomApiKey =
    Boolean(credentials.groqKey.trim()) || serverGroqReady;

  const hasCustomSupabase =
    Boolean(credentials.supabaseUrl.trim()) &&
    Boolean(credentials.supabaseKey.trim());

  const hasEnvSupabase =
    Boolean(ENV_SUPABASE_URL.trim()) && Boolean(ENV_SUPABASE_KEY.trim());

  const supabaseReady =
    supabaseConnected === true || hasCustomSupabase || hasEnvSupabase;

  return (
    <div className="flex min-h-screen flex-col bg-white text-slate-900">
      {/* Top Header */}
      <header className="sticky top-0 z-30 border-b border-sky-100 bg-white/95 backdrop-blur-xs">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-3 px-5 py-3">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-sky-600 text-white shadow-xs">
              <FileText className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-lg font-bold tracking-tight text-slate-900">
                TabNote <span className="text-sky-600">AI</span>
              </h1>
              <p className="text-xs text-slate-500">
                Content-only screen &amp; audio note synthesizer
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-sky-200 bg-sky-50 px-3 py-1.5 text-xs font-semibold text-sky-700 transition hover:bg-sky-100"
            >
              <Settings className="h-3.5 w-3.5" />
              Configure Keys
            </button>

            {/* API Status Pill */}
            <div
              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium ${
                hasCustomApiKey
                  ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                  : "border-red-200 bg-red-50 text-red-700"
              }`}
              title="Cloud AI API key status"
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  hasCustomApiKey ? "bg-emerald-500" : "bg-red-500"
                }`}
              />
              <span>
                API: {hasCustomApiKey ? "Connected" : "Disconnected"}
              </span>
            </div>

            {/* Supabase Status Pill */}
            <div
              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium ${
                supabaseReady
                  ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                  : "border-red-200 bg-red-50 text-red-700"
              }`}
              title="Supabase connection status"
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  supabaseReady ? "bg-emerald-500" : "bg-red-500"
                }`}
              />
              <span>
                Supabase: {supabaseReady ? "Connected" : "Disconnected"}
              </span>
            </div>
          </div>
        </div>
      </header>

      {/* Error / Status Banner */}
      {(errorMessage || statusMessage) && (
        <div
          className={`border-b px-5 py-2.5 ${
            errorMessage
              ? "border-red-200 bg-red-50"
              : "border-sky-100 bg-sky-50/50"
          }`}
        >
          <div className="mx-auto flex max-w-[1440px] items-center justify-between gap-2 text-xs">
            {errorMessage ? (
              <span className="font-semibold text-red-700">{errorMessage}</span>
            ) : (
              <span className="font-medium text-sky-700">{statusMessage}</span>
            )}
            <button
              type="button"
              onClick={() => {
                setErrorMessage(null);
                setStatusMessage(null);
              }}
              className={
                errorMessage
                  ? "font-medium text-red-500 hover:text-red-700"
                  : "text-slate-400 hover:text-slate-600"
              }
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Main Split-Screen Layout */}
      <main className="mx-auto grid w-full max-w-[1440px] flex-1 grid-cols-1 gap-6 p-5 lg:grid-cols-12">
        {/* LEFT PANE: Capture Controls, Preview & Real-time Supabase Content Log */}
        <section className="flex flex-col gap-5 lg:col-span-5">
          {/* Mode & Target Card */}
          <div className="rounded-2xl border border-sky-100 bg-white p-5 shadow-xs">
            {/* Session Mode Toggle */}
            <div className="mb-4">
              <label className="mb-2 block text-xs font-semibold uppercase tracking-wider text-slate-500">
                1. Session Mode
              </label>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <button
                  type="button"
                  disabled={isRecording}
                  onClick={() => {
                    setSessionMode("meeting");
                    if (noteFormat === "document") {
                      setNoteFormat("auto");
                      noteFormatRef.current = "auto";
                    }
                  }}
                  className={`flex items-center gap-2 rounded-xl border px-3 py-2.5 text-left text-xs font-semibold transition ${
                    sessionMode === "meeting"
                      ? "border-sky-600 bg-sky-50 text-sky-800 ring-1 ring-sky-600"
                      : "border-slate-200 bg-white text-slate-600 hover:border-sky-300"
                  } disabled:cursor-not-allowed disabled:opacity-60`}
                >
                  <Users className="h-4 w-4 shrink-0 text-sky-600" />
                  <div>
                    <div>Meeting / Lecture</div>
                    <div className="text-[10px] font-normal text-slate-500">
                      Full session end-to-end
                    </div>
                  </div>
                </button>

                <button
                  type="button"
                  disabled={isRecording}
                  onClick={() => {
                    setSessionMode("chat");
                    if (noteFormat === "document") {
                      setNoteFormat("auto");
                      noteFormatRef.current = "auto";
                    }
                  }}
                  className={`flex items-center gap-2 rounded-xl border px-3 py-2.5 text-left text-xs font-semibold transition ${
                    sessionMode === "chat"
                      ? "border-sky-600 bg-sky-50 text-sky-800 ring-1 ring-sky-600"
                      : "border-slate-200 bg-white text-slate-600 hover:border-sky-300"
                  } disabled:cursor-not-allowed disabled:opacity-60`}
                >
                  <MessageSquareText className="h-4 w-4 shrink-0 text-sky-600" />
                  <div>
                    <div>Chat Thread</div>
                    <div className="text-[10px] font-normal text-slate-500">
                      Filtered + Pin moments
                    </div>
                  </div>
                </button>

                <button
                  type="button"
                  disabled={isRecording}
                  onClick={() => {
                    setSessionMode("document");
                    setNoteFormat("document");
                    noteFormatRef.current = "document";
                  }}
                  className={`flex items-center gap-2 rounded-xl border px-3 py-2.5 text-left text-xs font-semibold transition ${
                    sessionMode === "document"
                      ? "border-sky-600 bg-sky-50 text-sky-800 ring-1 ring-sky-600"
                      : "border-slate-200 bg-white text-slate-600 hover:border-sky-300"
                  } disabled:cursor-not-allowed disabled:opacity-60`}
                >
                  <BookOpen className="h-4 w-4 shrink-0 text-sky-600" />
                  <div>
                    <div>Documents / Articles</div>
                    <div className="text-[10px] font-normal text-slate-500">
                      Pages, PDFs &amp; slides
                    </div>
                  </div>
                </button>
              </div>
            </div>

            {/* Chat Thread Filter Input */}
            {sessionMode === "chat" && (
              <div className="mb-4 rounded-xl border border-sky-100 bg-sky-50/60 p-3">
                <label className="mb-1.5 block text-xs font-semibold text-sky-900">
                  Target Chat / Person / Topic
                </label>
                <input
                  type="text"
                  disabled={isRecording}
                  value={targetChatFilter}
                  onChange={(e) => setTargetChatFilter(e.target.value)}
                  placeholder='e.g. "Only chat with Tripathi" or "Hackathon discussion"'
                  className="w-full rounded-lg border border-sky-200 bg-white px-3 py-2 text-sm text-slate-900 outline-none transition focus:border-sky-500 focus:ring-2 focus:ring-sky-100 disabled:bg-slate-100"
                />
                <p className="mt-1 text-[11px] text-sky-700">
                  Unrelated chats and sidebars are automatically ignored and never
                  saved.
                </p>
              </div>
            )}

            {/* Document / Section Focus Input */}
            {sessionMode === "document" && (
              <div className="mb-4 rounded-xl border border-sky-100 bg-sky-50/60 p-3">
                <label className="mb-1.5 block text-xs font-semibold text-sky-900">
                  Document / Section Focus (Optional)
                </label>
                <input
                  type="text"
                  disabled={isRecording}
                  value={targetChatFilter}
                  onChange={(e) => setTargetChatFilter(e.target.value)}
                  placeholder='e.g. "Chapter 3" or leave blank to capture all visible pages'
                  className="w-full rounded-lg border border-sky-200 bg-white px-3 py-2 text-sm text-slate-900 outline-none transition focus:border-sky-500 focus:ring-2 focus:ring-sky-100 disabled:bg-slate-100"
                />
                <p className="mt-1 text-[11px] text-sky-700">
                  Captures visible pages, PDFs, formulas, and slides every 5
                  seconds without requiring audio.
                </p>
              </div>
            )}

            {/* 3-Way macOS Capture Target Selector */}
            <div className="mb-4">
              <label className="mb-2 block text-xs font-semibold uppercase tracking-wider text-slate-500">
                2. Capture Target
              </label>
              <div className="grid grid-cols-3 gap-2">
                <button
                  type="button"
                  disabled={isRecording}
                  onClick={() => setCaptureTarget("tab")}
                  className={`flex flex-col items-center justify-center gap-1 rounded-xl border py-2.5 text-xs font-medium transition ${
                    captureTarget === "tab"
                      ? "border-sky-600 bg-sky-50 text-sky-800 ring-1 ring-sky-600"
                      : "border-slate-200 bg-white text-slate-600 hover:border-sky-300"
                  } disabled:cursor-not-allowed disabled:opacity-60`}
                >
                  <Layers className="h-4 w-4 text-sky-600" />
                  <span>Selected Tab</span>
                </button>

                <button
                  type="button"
                  disabled={isRecording}
                  onClick={() => setCaptureTarget("window")}
                  className={`flex flex-col items-center justify-center gap-1 rounded-xl border py-2.5 text-xs font-medium transition ${
                    captureTarget === "window"
                      ? "border-sky-600 bg-sky-50 text-sky-800 ring-1 ring-sky-600"
                      : "border-slate-200 bg-white text-slate-600 hover:border-sky-300"
                  } disabled:cursor-not-allowed disabled:opacity-60`}
                >
                  <AppWindow className="h-4 w-4 text-sky-600" />
                  <span>Selected Window</span>
                </button>

                <button
                  type="button"
                  disabled={isRecording}
                  onClick={() => setCaptureTarget("screen")}
                  className={`flex flex-col items-center justify-center gap-1 rounded-xl border py-2.5 text-xs font-medium transition ${
                    captureTarget === "screen"
                      ? "border-sky-600 bg-sky-50 text-sky-800 ring-1 ring-sky-600"
                      : "border-slate-200 bg-white text-slate-600 hover:border-sky-300"
                  } disabled:cursor-not-allowed disabled:opacity-60`}
                >
                  <Monitor className="h-4 w-4 text-sky-600" />
                  <span>Entire Screen</span>
                </button>
              </div>
            </div>

            {/* Recording Controls */}
            <div className="flex flex-wrap items-center gap-2">
              {!isRecording ? (
                <button
                  type="button"
                  disabled={isSummarizing}
                  onClick={() => void handleStartCapture()}
                  className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl bg-sky-600 px-4 py-2.5 text-sm font-semibold text-white shadow-xs transition hover:bg-sky-700 disabled:opacity-60"
                >
                  <Radio className="h-4 w-4" />
                  Start Capture
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={handleTogglePause}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-sky-200 bg-sky-50 px-3.5 py-2.5 text-xs font-semibold text-sky-800 transition hover:bg-sky-100"
                  >
                    {isPaused ? (
                      <>
                        <Play className="h-3.5 w-3.5" /> Resume
                      </>
                    ) : (
                      <>
                        <Pause className="h-3.5 w-3.5" /> Pause
                      </>
                    )}
                  </button>

                  {(sessionMode === "chat" || sessionMode === "document") && (
                    <button
                      type="button"
                      disabled={isCapturingChunk}
                      onClick={handlePinMoment}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs font-semibold text-amber-800 transition hover:bg-amber-100 disabled:opacity-60"
                    >
                      <Pin className="h-3.5 w-3.5" />
                      Pin This Moment
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => void handleStopAndSummarize()}
                    className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2.5 text-xs font-semibold text-white shadow-xs transition hover:bg-slate-800"
                  >
                    <Square className="h-3.5 w-3.5 fill-current" />
                    Stop &amp; Generate Note
                  </button>
                </>
              )}
            </div>
          </div>

          {/* Upload Screenshots or PDFs (Strictly Chat Thread & Documents / Articles modes) */}
          {(sessionMode === "chat" || sessionMode === "document") && (
            <div className="rounded-2xl border border-sky-100 bg-white p-5 shadow-xs">
              <div className="mb-3 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Upload className="h-4 w-4 text-sky-600" />
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-600">
                    Upload Screenshots or PDFs
                  </h3>
                </div>
                {uploadProgressText && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-sky-200 bg-sky-50 px-2.5 py-0.5 text-[11px] font-semibold text-sky-700">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    {uploadProgressText}
                  </span>
                )}
              </div>

              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDraggingFiles(true);
                }}
                onDragLeave={() => setIsDraggingFiles(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDraggingFiles(false);
                  if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
                    addFilesToQueue(e.dataTransfer.files);
                  }
                }}
                onClick={() => fileInputRef.current?.click()}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    fileInputRef.current?.click();
                  }
                }}
                className={`flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed p-5 text-center transition ${
                  isDraggingFiles
                    ? "border-sky-600 bg-sky-50"
                    : "border-sky-200 bg-sky-50/30 hover:border-sky-400 hover:bg-sky-50/60"
                }`}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept={
                    sessionMode === "chat"
                      ? ".png,.jpg,.jpeg,.webp,.pdf,image/png,image/jpeg,image/webp,application/pdf"
                      : ".pdf,.png,.jpg,.jpeg,.webp,application/pdf,image/png,image/jpeg,image/webp"
                  }
                  onChange={(e) => {
                    if (e.target.files && e.target.files.length > 0) {
                      addFilesToQueue(e.target.files);
                      e.target.value = "";
                    }
                  }}
                  className="hidden"
                />
                <Upload className="mb-2 h-6 w-6 text-sky-600" />
                <p className="text-xs font-semibold text-slate-800">
                  {sessionMode === "chat"
                    ? "Drop chat screenshots or chat export PDFs"
                    : "Drop PDFs, lecture notes, or page screenshots"}
                </p>
                <p className="mt-1 text-[11px] text-slate-500">
                  Drag &amp; drop files here or click to browse (PNG, JPG, WEBP,
                  PDF)
                </p>
              </div>

              {queuedFiles.length > 0 && (
                <div className="mt-3 space-y-2">
                  <div className="max-h-36 space-y-1.5 overflow-y-auto pr-1">
                    {queuedFiles.map((file, idx) => {
                      const isPdf =
                        file.type === "application/pdf" ||
                        file.name.toLowerCase().endsWith(".pdf");
                      return (
                        <div
                          key={`${file.name}-${idx}`}
                          className="flex items-center justify-between gap-2 rounded-lg border border-sky-100 bg-sky-50/40 px-3 py-1.5 text-xs"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <span
                              className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-bold uppercase ${
                                isPdf
                                  ? "bg-rose-100 text-rose-700"
                                  : "bg-sky-100 text-sky-700"
                              }`}
                            >
                              {isPdf ? "PDF" : "Image"}
                            </span>
                            <span className="truncate font-medium text-slate-800">
                              {file.name}
                            </span>
                            <span className="shrink-0 text-[11px] text-slate-500">
                              {formatFileSize(file.size)}
                            </span>
                          </div>
                          <button
                            type="button"
                            disabled={isUploadingFiles}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleRemoveQueuedFile(idx);
                            }}
                            className="rounded p-0.5 text-slate-400 hover:bg-slate-200 hover:text-slate-700 disabled:opacity-40"
                            aria-label={`Remove ${file.name}`}
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      );
                    })}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <button
                      type="button"
                      disabled={isUploadingFiles || isSummarizing || isRecording}
                      onClick={() => void handleProcessQueuedFiles(true)}
                      className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-sky-600 px-3.5 py-2 text-xs font-semibold text-white shadow-xs transition hover:bg-sky-700 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {isUploadingFiles ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Sparkles className="h-3.5 w-3.5" />
                      )}
                      Extract &amp; Generate Note
                    </button>

                    <button
                      type="button"
                      disabled={isUploadingFiles || isSummarizing || isRecording}
                      onClick={() => void handleProcessQueuedFiles(false)}
                      className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-sky-200 bg-sky-50 px-3 py-2 text-xs font-semibold text-sky-800 transition hover:bg-sky-100 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      Add to Session Log
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Live Preview & Audio Level */}
          <div className="rounded-2xl border border-sky-100 bg-white p-4 shadow-xs">
            <div className="mb-2.5 flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-700">
                <Video className="h-4 w-4 text-sky-600" />
                <span>Live Capture Preview</span>
              </div>
              <div className="flex items-center gap-2 text-xs">
                {isRecording && (
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-rose-50 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-rose-600">
                    <span
                      className={`h-2 w-2 rounded-full ${
                        isPaused ? "bg-amber-500" : "animate-pulse bg-rose-500"
                      }`}
                    />
                    {isPaused ? "PAUSED" : "REC"} {formatElapsedLabel(elapsedSeconds)}
                  </span>
                )}
                {isCapturingChunk && (
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium text-sky-600">
                    <Loader2 className="h-3 w-3 animate-spin" /> Syncing...
                  </span>
                )}
              </div>
            </div>

            <div className="relative aspect-video w-full overflow-hidden rounded-xl border border-sky-100 bg-slate-950">
              <video
                ref={videoRef}
                autoPlay
                muted
                playsInline
                className="h-full w-full object-contain"
              />
              {!isRecording && (
                <div className="absolute inset-0 flex flex-col items-center justify-center bg-sky-50/90 p-4 text-center">
                  <Monitor className="mb-2 h-8 w-8 text-sky-500" />
                  <p className="text-xs font-medium text-slate-600">
                    Select a mode and target above, then click{" "}
                    <span className="font-semibold text-sky-700">
                      Start Capture
                    </span>
                    .
                  </p>
                </div>
              )}
            </div>

            {/* Live Web Audio Level Bar */}
            <div className="mt-3 flex items-center gap-3">
              <div className="flex items-center gap-1.5 text-xs font-medium text-slate-600">
                <Mic className="h-3.5 w-3.5 text-sky-600" />
                <span>Audio</span>
              </div>
              <div className="h-2 flex-1 overflow-hidden rounded-full bg-sky-100">
                <div
                  className="h-full rounded-full bg-sky-600 transition-all duration-100"
                  style={{ width: `${hasAudioTrack ? audioLevel : 0}%` }}
                />
              </div>
              <span className="w-16 text-right text-[11px] text-slate-500">
                {isRecording
                  ? hasAudioTrack
                    ? `${audioLevel}%`
                    : "No audio"
                  : "Idle"}
              </span>
            </div>
          </div>

          {/* Real-time Supabase Content Log */}
          <div className="flex flex-1 flex-col rounded-2xl border border-sky-100 bg-white p-4 shadow-xs">
            <div className="mb-3 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-600">
                <Activity className="h-4 w-4 text-sky-600" />
                <span>Supabase Content Log</span>
              </div>
              <div className="flex items-center gap-2">
                {isCapturingChunk ? (
                  <span className="inline-flex items-center gap-1 rounded-full border border-sky-200 bg-sky-50 px-2.5 py-0.5 text-[11px] font-semibold text-sky-700">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    Capturing chunk...
                  </span>
                ) : captureNotice ? (
                  <span className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-[11px] font-medium text-slate-600">
                    {captureNotice}
                  </span>
                ) : null}
                <span className="rounded-full bg-sky-50 px-2.5 py-0.5 text-[11px] font-semibold text-sky-700">
                  {logs.length} {logs.length === 1 ? "entry" : "entries"}
                </span>
              </div>
            </div>

            <div className="max-h-72 flex-1 space-y-2.5 overflow-y-auto pr-1">
              {logs.length === 0 ? (
                <div className="rounded-xl border border-dashed border-sky-200 bg-sky-50/30 p-5 text-center text-xs text-slate-500">
                  Extracted content chunks will appear here every{" "}
                  {sessionMode === "chat"
                    ? "4 seconds"
                    : sessionMode === "document"
                    ? "5 seconds"
                    : "15 seconds"}{" "}
                  while capturing.
                </div>
              ) : (
                logs.map((log) => (
                  <div
                    key={log.id}
                    className={`rounded-xl border p-3 text-xs ${
                      log.is_pinned
                        ? "border-amber-200 bg-amber-50/50"
                        : "border-sky-100 bg-sky-50/30"
                    }`}
                  >
                    <div className="mb-1 flex items-center justify-between">
                      <span className="font-mono text-[11px] font-semibold text-sky-700">
                        {log.timestamp_label || "Captured"}
                      </span>
                      {log.is_pinned && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-800">
                          <Pin className="h-2.5 w-2.5" /> Pinned
                        </span>
                      )}
                    </div>
                    {log.combined_summary && (
                      <p className="font-medium text-slate-800">
                        {log.combined_summary}
                      </p>
                    )}
                    {log.visual_summary && (
                      <p className="mt-1 text-slate-600">
                        <span className="font-semibold text-slate-700">
                          Visual:
                        </span>{" "}
                        {log.visual_summary}
                      </p>
                    )}
                    {log.audio_transcript && (
                      <p className="mt-1 text-slate-600">
                        <span className="font-semibold text-slate-700">
                          Audio:
                        </span>{" "}
                        {log.audio_transcript}
                      </p>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        </section>

        {/* RIGHT PANE: Generated Structured Note + Saved Sessions + PDF Export */}
        <section className="flex flex-col rounded-2xl border border-sky-100 bg-white p-6 shadow-xs lg:col-span-7">
          {/* Toolbar */}
          <div className="mb-5 flex flex-wrap items-center justify-between gap-3 border-b border-sky-100 pb-4">
            <div className="flex items-center gap-2">
              <ClipboardList className="h-5 w-5 text-sky-600" />
              <h2 className="text-base font-bold text-slate-900">
                Structured Note
              </h2>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              {/* Note Format Selector */}
              <select
                aria-label="Note Format"
                value={noteFormat}
                onChange={(e) => {
                  const val = e.target.value as NoteFormatPreference;
                  setNoteFormat(val);
                  noteFormatRef.current = val;
                }}
                className="rounded-lg border border-sky-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 outline-none transition focus:border-sky-500"
                title="Note domain format (Auto-Detect or override)"
              >
                <option value="auto">Format: Auto-Detect</option>
                <option value="document">Format: Academic / Reference</option>
                <option value="chat">Format: Chat / Discussion</option>
                <option value="math">Format: Mathematics</option>
                <option value="physics">Format: Physics</option>
                <option value="business">Format: Business Deal</option>
                <option value="tech">Format: Tech / Code</option>
                <option value="theory">Format: Theory</option>
              </select>

              {/* Saved Sessions Dropdown */}
              <div className="relative flex items-center">
                <FolderOpen className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-sky-600" />
                <select
                  aria-label="Saved Sessions"
                  value={currentSessionId || ""}
                  onChange={(e) => void handleLoadSession(e.target.value)}
                  className="rounded-lg border border-sky-200 bg-sky-50/70 py-1.5 pl-8 pr-7 text-xs font-medium text-slate-700 outline-none transition focus:border-sky-500"
                >
                  <option value="">Saved Sessions ({savedSessions.length})</option>
                  {savedSessions.map((s) => {
                    const modeTag =
                      s.session_type === "chat"
                        ? "[Chat]"
                        : s.session_type === "document"
                        ? "[Doc]"
                        : "[Meeting]";
                    return (
                      <option key={s.id} value={s.id}>
                        {modeTag} {s.title}
                      </option>
                    );
                  })}
                </select>
              </div>

              {/* Regenerate Note (locked to loaded session's original mode) */}
              {currentSessionId && !isRecording && (
                <button
                  type="button"
                  disabled={
                    isSummarizing ||
                    logs.length === 0 ||
                    Boolean(loadedSessionMode && loadedSessionMode !== sessionMode)
                  }
                  onClick={() => void handleRegenerateNote()}
                  title={
                    loadedSessionMode && loadedSessionMode !== sessionMode
                      ? `Locked: switch Session Mode back to "${loadedSessionMode}" to regenerate this session`
                      : "Regenerate structured note from saved logs"
                  }
                  className="inline-flex items-center gap-1.5 rounded-lg border border-sky-200 bg-sky-50 px-3 py-1.5 text-xs font-semibold text-sky-700 transition hover:bg-sky-100 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${
                      isSummarizing ? "animate-spin" : ""
                    }`}
                  />
                  {loadedSessionMode && loadedSessionMode !== sessionMode
                    ? `Locked (${loadedSessionMode})`
                    : "Regenerate Note"}
                </button>
              )}

              {/* Save Note as PDF */}
              <button
                type="button"
                disabled={!finalNote || logs.length === 0}
                onClick={() => finalNote && exportNoteToPdf(finalNote)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3.5 py-1.5 text-xs font-semibold text-white shadow-xs transition hover:bg-sky-700 disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-400"
              >
                <Download className="h-3.5 w-3.5" />
                Save Note as PDF
              </button>
            </div>
          </div>

          {/* Note Content */}
          {isSummarizing ? (
            <div className="flex flex-1 flex-col items-center justify-center py-20 text-center">
              <Loader2 className="mb-3 h-9 w-9 animate-spin text-sky-600" />
              <p className="text-sm font-semibold text-slate-800">
                Generating your structured note...
              </p>
              <p className="mt-1 text-xs text-slate-500">
                Synthesizing chronological logs with Groq (openai/gpt-oss-120b).
              </p>
            </div>
          ) : !finalNote ? (
            <div className="flex flex-1 flex-col items-center justify-center rounded-xl border border-dashed border-sky-200 bg-sky-50/20 p-10 text-center">
              <FileText className="mb-3 h-10 w-10 text-sky-400" />
              <h3 className="text-sm font-semibold text-slate-800">
                No Note Generated Yet
              </h3>
              <p className="mt-1 max-w-md text-xs leading-relaxed text-slate-500">
                Start a capture session on the left and click{" "}
                <span className="font-semibold text-slate-700">
                  Stop &amp; Generate Note
                </span>{" "}
                when finished, or select a previous session from the{" "}
                <span className="font-semibold text-sky-700">
                  Saved Sessions
                </span>{" "}
                dropdown.
              </p>
            </div>
          ) : (
            (() => {
              const domainMeta = getDomainMeta(finalNote.detected_domain);
              return (
                <div className="space-y-6">
                  {/* Domain Badge & Title */}
                  <div>
                    <span className="mb-2 inline-flex items-center rounded-full border border-sky-200 bg-sky-50 px-2.5 py-0.5 text-[11px] font-bold tracking-wide text-sky-700">
                      {domainMeta.pdfBadge}
                    </span>
                    <h3 className="text-xl font-bold tracking-tight text-slate-900">
                      {finalNote.title}
                    </h3>
                  </div>

                  {/* Summary */}
                  <div className="rounded-xl border border-sky-100 bg-sky-50/40 p-4">
                    <h4 className="mb-1.5 text-xs font-bold uppercase tracking-wider text-sky-700">
                      {domainMeta.summaryHeading}
                    </h4>
                    <p className="whitespace-pre-line text-sm leading-relaxed text-slate-700">
                      {finalNote.summary}
                    </p>
                  </div>

                  {/* Domain Tables (Variables & SI Units / Commercial Terms / Comparisons) */}
                  {finalNote.tables && finalNote.tables.length > 0 && (
                    <div className="space-y-4">
                      {finalNote.tables.map((table, tIdx) => (
                        <div key={tIdx}>
                          {table.title && (
                            <h4 className="mb-2 text-xs font-bold uppercase tracking-wider text-sky-700">
                              {table.title}
                            </h4>
                          )}
                          <div className="overflow-x-auto rounded-xl border border-sky-200">
                            <table className="w-full border-collapse text-left text-xs">
                              <thead>
                                <tr className="border-b border-sky-200 bg-sky-50">
                                  {table.headers.map((header, hIdx) => (
                                    <th
                                      key={hIdx}
                                      className="px-3 py-2 font-semibold text-sky-900"
                                    >
                                      {header}
                                    </th>
                                  ))}
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-sky-100 bg-white">
                                {table.rows.map((row, rIdx) => (
                                  <tr key={rIdx} className="hover:bg-sky-50/30">
                                    {table.headers.map((_, cIdx) => (
                                      <td
                                        key={cIdx}
                                        className="px-3 py-2 align-top text-slate-700"
                                      >
                                        {row[cIdx] || ""}
                                      </td>
                                    ))}
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Key Points */}
                  {finalNote.key_points.length > 0 && (
                    <div>
                      <h4 className="mb-2.5 text-xs font-bold uppercase tracking-wider text-sky-700">
                        Key Points
                      </h4>
                      <ul className="space-y-2">
                        {finalNote.key_points.map((point, idx) => (
                          <li
                            key={idx}
                            className="flex items-start gap-2.5 text-sm text-slate-700"
                          >
                            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-sky-600" />
                            <span>{point}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {/* Detailed Breakdown / Worked Examples */}
                  {finalNote.details_and_context.length > 0 && (
                    <div>
                      <h4 className="mb-2.5 text-xs font-bold uppercase tracking-wider text-sky-700">
                        {domainMeta.breakdownHeading}
                      </h4>
                      <div className="space-y-3">
                        {finalNote.details_and_context.map((item, idx) => (
                          <div
                            key={idx}
                            className="rounded-xl border border-slate-200 bg-white p-4"
                          >
                            <h5 className="text-sm font-semibold text-slate-900">
                              {item.topic}
                            </h5>
                            <p className="mt-1 whitespace-pre-line text-sm leading-relaxed text-slate-600">
                              {item.explanation}
                            </p>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Code Blocks (Tech) */}
                  {finalNote.code_blocks && finalNote.code_blocks.length > 0 && (
                    <div className="space-y-3">
                      <h4 className="text-xs font-bold uppercase tracking-wider text-sky-700">
                        Code &amp; Commands
                      </h4>
                      {finalNote.code_blocks.map((block, idx) => (
                        <div
                          key={idx}
                          className="overflow-hidden rounded-xl border border-slate-200 bg-slate-950 text-slate-100"
                        >
                          {block.title && (
                            <div className="flex items-center justify-between border-b border-slate-800 bg-slate-900 px-3.5 py-2 text-xs font-semibold text-sky-300">
                              <span>{block.title}</span>
                              <span className="font-mono text-[10px] uppercase text-slate-400">
                                {block.language}
                              </span>
                            </div>
                          )}
                          <pre className="overflow-x-auto p-3.5 font-mono text-xs leading-relaxed">
                            <code>{block.code}</code>
                          </pre>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Highlighted Callouts (Final Answers / Key Decisions) */}
                  {finalNote.highlighted_callouts &&
                    finalNote.highlighted_callouts.length > 0 && (
                      <div>
                        <h4 className="mb-2.5 text-xs font-bold uppercase tracking-wider text-sky-700">
                          {domainMeta.calloutHeading}
                        </h4>
                        <div className="space-y-2">
                          {finalNote.highlighted_callouts.map((callout, idx) => (
                            <div
                              key={idx}
                              className="rounded-r-xl border border-sky-200 border-l-4 border-l-sky-600 bg-sky-50/70 px-4 py-3 text-sm font-medium text-sky-950"
                            >
                              {callout}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                  {/* Action Items */}
                  {finalNote.action_items.length > 0 && (
                    <div>
                      <h4 className="mb-2.5 text-xs font-bold uppercase tracking-wider text-sky-700">
                        Action Items
                      </h4>
                      <ul className="space-y-2 rounded-xl border border-sky-100 bg-sky-50/30 p-4">
                        {finalNote.action_items.map((action, idx) => (
                          <li
                            key={idx}
                            className="flex items-start gap-2.5 text-sm text-slate-800"
                          >
                            <span className="mt-1 h-3.5 w-3.5 shrink-0 rounded-sm border-2 border-sky-600" />
                            <span>{action}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              );
            })()
          )}
        </section>
      </main>

      <SettingsModal
        isOpen={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        credentials={credentials}
        onSave={handleSaveCredentials}
      />
    </div>
  );
}
