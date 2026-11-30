import type { MediaItem } from "../types";

// ---------------------------------------------------------------
// YouTube source via yt-dlp (region/language biased to Japan)
// Supports dual video+audio DASH streams AND live HLS manifests.
// ---------------------------------------------------------------

const BLOCK_RE =
  /english|eng sub|engsub|dubbed|eng dub|español|espanol|castellano|latino|sub español|subtitulado|reaction|リアクション|海外の反応|外国人の反応|review|podcast|ダイノジ|ゆっくり解説/i;

/** Check for Japanese kana (Hiragana/Katakana) or CJK characters */
export function hasKana(text: string): boolean {
  return /[\u3040-\u309f\u30a0-\u30ff]/.test(text);
}

export function looksJapanese(text: string): boolean {
  return /[\u3040-\u309f\u30a0-\u30ff\u4e00-\u9fff]/.test(text);
}

async function run(args: string[], timeoutMs = 35_000) {
  const proc = Bun.spawn(["yt-dlp", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, LC_ALL: "C.UTF-8" },
  });
  const timer = setTimeout(() => {
    try { proc.kill(); } catch {}
  }, timeoutMs);
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  return { out, err, code };
}

export interface SearchOpts {
  /** Search phrase in Japanese */
  query: string;
  /** Max results (default 10) */
  limit?: number;
  /** Include live channels (24/7 streams) */
  live?: boolean;
  /** Randomize results after filtering */
  shuffle?: boolean;
  /** Filter results < minDur or > maxDur seconds */
  minDur?: number;
  maxDur?: number;
}

export async function searchYouTube(opts: SearchOpts): Promise<MediaItem[]> {
  const limit = opts.limit ?? 10;
  const args: string[] = [
    `ytsearch${limit}:${opts.query}`,
    "--dump-json",
    "--flat-playlist",
    "--no-warnings",
    "--socket-timeout", "12",
    "--extractor-args", "youtube:player_client=default,web_safari;lang=ja",
    "--geo-bypass-country", "JP",
  ];

  const { out } = await run(args);
  const items: MediaItem[] = [];
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    try {
      const j = JSON.parse(line);
      const id = j.id as string;
      const title = (j.title || "").toString();
      const channel = (j.channel || j.uploader || "").toString();
      if (!id || !title) continue;
      if (BLOCK_RE.test(title) || BLOCK_RE.test(channel)) continue;
      // Enforce Japanese characters in title or channel
      if (!looksJapanese(title) && !looksJapanese(channel)) continue;

      const isLive = j.live_status === "is_live" || j.is_live === true;
      const dur = typeof j.duration === "number" && j.duration > 0 ? Math.round(j.duration) : undefined;
      if (!isLive) {
        if (opts.minDur && dur && dur < opts.minDur) continue;
        if (opts.maxDur && dur && dur > opts.maxDur) continue;
      }

      items.push({
        id: `yt:${id}`,
        source: "youtube",
        title,
        channel,
        url: `https://www.youtube.com/watch?v=${id}`,
        duration: dur,
        thumbnail: j.thumbnails?.[0]?.url || (j.thumbnail as string),
        inputArgs: ["-hide_banner", "-loglevel", "warning"],
        isLive,
      });
    } catch {
      /* skip bad line */
    }
  }
  if (opts.shuffle) {
    return items.sort(() => Math.random() - 0.5);
  }
  return items;
}

export interface ResolvedYouTube {
  videoUrl: string;
  audioUrl?: string;
  mediaUrl: string;
  isLive?: boolean;
}

/**
 * Resolve a YouTube VOD or Live URL into direct ffmpeg-playable URL(s).
 * For VODs, yt-dlp returns 2 lines (720p video URL + Japanese audio URL).
 * For Live streams or muxed formats, yt-dlp returns 1 line.
 */
export async function resolveUrl(url: string): Promise<ResolvedYouTube | null> {
  const fmt =
    process.env.MUGEN_YT_FMT ||
    "bv*[height<=720][vcodec^=avc1]+(ba[language^=ja]/ba[acodec^=mp4a]/ba)/bv*[height<=720]+(ba[language^=ja]/ba)/b[height<=720]/b/best";
  const { out, code } = await run(
    [
      url,
      "-f", fmt,
      "--no-playlist",
      "--no-warnings",
      "--socket-timeout", "12",
      "--extractor-args", "youtube:lang=ja",
      "--get-url",
    ],
    25_000,
  );
  if (code !== 0) return null;
  const urls = out
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("http"));
  if (!urls.length) return null;

  const videoUrl = urls[0];
  const audioUrl = urls.length >= 2 ? urls[1] : undefined;
  const isLive = videoUrl.includes("hls_playlist") || videoUrl.includes(".m3u8");
  return {
    videoUrl,
    audioUrl,
    mediaUrl: videoUrl,
    isLive,
  };
}

/** Well-known 24/7 Japanese live channels (news, weather, public broadcasts) */
export const LIVE_CHANNELS: { name: string; url: string }[] = [
  { name: "ウェザーニュース LiVE (WeatherNews 24/7)", url: "https://www.youtube.com/@weathernews/live" },
  { name: "ANNnewsCH (テレビ朝日ニュース 24/7)", url: "https://www.youtube.com/@ANNnewsCH/live" },
  { name: "TBS NEWS DIG (JNNニュース 24/7)", url: "https://www.youtube.com/@tbsnewsdig/live" },
  { name: "日テレNEWS24 (Nippon TV News)", url: "https://www.youtube.com/@ntvnews24/live" },
  { name: "FNNプライムオンライン (フジテレビ系)", url: "https://www.youtube.com/@fnnprime/live" },
  { name: "テレ東BIZ (TV Tokyo News)", url: "https://www.youtube.com/@tvtokyobiz/live" },
];

export async function getLiveNewsItem(): Promise<MediaItem | null> {
  const shuffled = [...LIVE_CHANNELS].sort(() => Math.random() - 0.5);
  for (const ch of shuffled) {
    const res = await resolveUrl(ch.url);
    if (res?.videoUrl) {
      return {
        id: `live:${ch.url}`,
        source: "live",
        title: ch.name,
        channel: "生放送",
        url: ch.url,
        isLive: true,
        inputArgs: ["-hide_banner", "-loglevel", "warning"],
        resolved: {
          videoUrl: res.videoUrl,
          audioUrl: res.audioUrl,
          resolvedAt: Date.now(),
        },
      };
    }
  }
  return null;
}
