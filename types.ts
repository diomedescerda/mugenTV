// Shared types for 無限テレビ (Mugen TV)

export type SourceKind = "local" | "youtube" | "bilibili" | "live" | "archive";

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
  /** Approximate duration in seconds (Infinity for live) */
  duration?: number;
  /** Thumbnail URL if available */
  thumbnail?: string;
  /** Why this was picked (from the LLM or autopilot) */
  reason?: string;
  /** ffmpeg input options needed to open/play this item */
  inputArgs: string[];
  /** ffmpeg output options (maps etc.) applied after -i */
  outputArgs?: string[];
  /** Audio-only source? */
  audioOnly?: boolean;
  /** True when it's a live stream (duration unknown, never ends) */
  isLive?: boolean;
}

export interface QueueEntry {
  item: MediaItem;
  /** Filled at play-time */
  startedAt?: number;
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
  { id: "variety", label: "バラエティ", emoji: "😂", prompt: "japanese variety shows / comedy (gaki no tsukai, downtown, matsumoto, game shows)" },
  { id: "anime", label: "アニメ", emoji: "🌸", prompt: "japanese anime episodes (continue local library or find retro anime)" },
  { id: "movie", label: "映画", emoji: "🎬", prompt: "japanese movies (90s/2000s cinema, kitano, iwai, retro films)" },
  { id: "live", label: "生放送", emoji: "🔴", prompt: "24/7 live japanese tv: news, weather, public channels" },
  { id: "music", label: "音楽", emoji: "🎵", prompt: "japanese music: city pop, j-pop, idol performances, atarashii gakko, live shows" },
];
