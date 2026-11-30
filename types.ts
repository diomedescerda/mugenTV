// Shared types for 無限テレビ (Mugen TV)

export type SourceKind = "local" | "youtube" | "bilibili" | "live" | "archive";

export interface ResolvedStream {
  videoUrl: string;
  audioUrl?: string;
  resolvedAt: number;
}

export interface MediaItem {
  /** Unique ID for logging/state */
  id: string;
  /** Source engine that produced it */
  source: SourceKind;
  /** Display title */
  title: string;
  /** Channel/uploader, if known */
  channel?: string;
  /** URL for remote sources, absolute path for local */
  url: string;
  /** Approximate duration in seconds (undefined for live) */
  duration?: number;
  /** Thumbnail URL if available */
  thumbnail?: string;
  /** Why this was picked (from the LLM or autopilot) */
  reason?: string;
  /** ffmpeg input options needed to open/play this item */
  inputArgs: string[];
  /** Explicit ffmpeg audio stream specifier (e.g. "0:2" for Japanese track on local dual-audio MKVs) */
  audioMap?: string;
  /** Start playback at this offset in seconds (used for seeking/fast-forwarding) */
  startOffsetSec?: number;
  /** Pre-resolved direct stream URLs (cached so skipping/transitions are instant) */
  resolved?: ResolvedStream;
  /** Audio-only source? */
  audioOnly?: boolean;
  /** True when it's a live stream (duration unknown, never ends) */
  isLive?: boolean;
}

export interface PlaybackStatus {
  positionSec: number;
  durationSec: number | null;
  startOffsetSec: number;
  startedAt: number;
  canSeek: boolean;
  isLive: boolean;
  runId: number;
}

export interface Channel {
  id: string;
  label: string;
  emoji: string;
  /** Prompt fed to the director for this channel */
  prompt: string;
}

export const CHANNELS: Channel[] = [
  { id: "omakase", label: "おまかせ", emoji: "📺", prompt: "surprise me with the best japanese content mix (variety shows, anime, music, tv)" },
  { id: "variety", label: "バラエティ", emoji: "😂", prompt: "japanese variety shows and comedy (gaki no tsukai, wednesday downtown, knight scoop, owarai)" },
  { id: "anime", label: "アニメ", emoji: "🌸", prompt: "japanese anime episodes from local library (yu yu hakusho, hajime no ippo, serial experiments lain)" },
  { id: "movie", label: "映画", emoji: "🎬", prompt: "japanese movie from the 90s or 2000s (kitano, iwai, kurosawa, classic cinema)" },
  { id: "live", label: "生放送", emoji: "🔴", prompt: "24/7 live japanese tv: news, weather, live broadcast" },
  { id: "music", label: "音楽・出演", emoji: "🎵", prompt: "japanese music live performances, atarashii gakko tv appearance, city pop, j-pop" },
];
