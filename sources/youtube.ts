import type { MediaItem } from "../types";

// ---------------------------------------------------------------
// YouTube source via yt-dlp (region/language biased to Japan)
// ---------------------------------------------------------------

const BLOCK_RE =
  /english|eng sub|engsub|dubbed|eng dub|español|espanol|castellano|latino|sub español|reaction|リアクション|review|ポッドキャスト|podcast/i;

/** Japanese-script check ( Hiragana \u3040-\u309f, Katakana \u30a0-\u30ff, CJK \u4e00-\u9fff) */
export function looksJapanese(text: string): boolean {
  return /[\u3040-\u309f\u30a0-\u30ff]/.test(text) || /[\u4e00-\u9fff]/.test(text);
}

async function run(args: string[], timeoutMs = 45_000) {
  const proc = Bun.spawn(["yt-dlp", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, LC_ALL: "C.UTF-8" },
  });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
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
  /** Max results (default 8) */
  limit?: number;
  /** Include live channels (24/7 streams) */
  live?: boolean;
  /** Page from the start or randomize */
  shuffle?: boolean;
  /** Filter results < minDur or > maxDur seconds */
  minDur?: number;
  maxDur?: number;
}

export async function searchYouTube(opts: SearchOpts): Promise<MediaItem[]> {
  const limit = opts.limit ?? 8;
  const args: string[] = [
    `ytsearch${limit}:${opts.query}`,
    "--dump-json",
    "--flat-playlist",
    "--no-warnings",
    "--socket-timeout", "15",
    "--extractor-args", "youtube:player_client=default,web_safari",
    "--geo-bypass-country", "JP",
  ];
  if (opts.shuffle) args.push("--playlist-random");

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

      const dur = typeof j.duration === "number" && j.duration > 0 ? Math.round(j.duration) : undefined;
      if (opts.minDur && dur && dur < opts.minDur) continue;
      if (opts.maxDur && dur && dur > opts.maxDur) continue;

      const isLive = j.live_status === "is_live" || j.is_live === true;
      items.push({
        id: `yt:${id}`,
        source: "youtube",
        title,
        channel,
        url: `https://www.youtube.com/watch?v=${id}`,
        duration: dur,
        thumbnail: j.thumbnails?.[0]?.url || (j.thumbnail as string),
        inputArgs: ["-hide_banner", "-loglevel", "warning", "-referer", "https://www.youtube.com/"],
        isLive,
      });
    } catch {
      /* skip bad line */
    }
  }
  return items;
}

/** Resolve a single youtube/bilibili/etc URL into a direct ffmpeg-playable URL + metadata */
export async function resolveUrl(url: string): Promise<{ mediaUrl: string; title?: string; duration?: number; isLive?: boolean } | null> {
  // prefer m3u8 hls variant (229=avc1@240p m3u8) then progressive 18, then generic
  const fmt = process.env.MUGEN_YT_FMT || "229+140/18/bv*[height<=720][vcodec^=avc1]+ba[acodec^=mp4a]/bv*+ba/best";
  const { out, code } = await run([url, "-f", fmt, "--no-playlist", "--no-warnings", "--get-url", "--print", "%(title)s|%(duration)s|%(is_live)s"], 30_000);
  if (code !== 0) return null;
  const direct = out.split("\n").find((l) => l.startsWith("http"));
  if (!direct) return null;
  const metaLine = out.split("\n").find((l) => !l.startsWith("http"));
  let title: string | undefined, duration: number | undefined, isLive: boolean | undefined;
  if (metaLine) {
    const [t, d, l] = metaLine.split("|");
    title = t;
    duration = d && d !== "NA" ? Math.round(parseFloat(d)) : undefined;
    isLive = l === "True" || l === "true";
  }
  return { mediaUrl: direct, title, duration, isLive };
}

/** Well-known 24/7 Japanese live channels (news, weather, ambient) */
export const LIVE_CHANNELS: { name: string; url: string }[] = [
  { name: "ウェザーニュース (WeatherNews LiVE)", url: "https://www.youtube.com/@weathernews/live" },
  { name: "ANNnewsCH (ANN ニュース)", url: "https://www.youtube.com/@ANNnewsCH/live" },
  { name: "TBS NEWS DIG", url: "https://www.youtube.com/@tbsnewsdig/live" },
  { name: "日テレNEWS (Nippon TV)", url: "https://www.youtube.com/@ntvnews24/live" },
  { name: "FNNプライムオンライン", url: "https://www.youtube.com/@fnnprime/live" },
  { name: "日経CNBC", url: "https://www.youtube.com/@nikkeicnbc/live" },
  { name: "KBS京都", url: "https://www.youtube.com/@kbskyoto/live" },
  { name: "とちぎテレビ", url: "https://www.youtube.com/@tochigitv/live" },
];

export async function getLiveNewsItem(): Promise<MediaItem | null> {
  // shuffle order for variety
  const shuffled = [...LIVE_CHANNELS].sort(() => Math.random() - 0.5);
  for (const ch of shuffled) {
    const res = await resolveUrl(ch.url);
    if (res?.mediaUrl) {
      return {
        id: `live:${ch.url}`,
        source: "live",
        title: ch.name,
        channel: "生放送",
        url: ch.url,
        isLive: true,
        inputArgs: ["-hide_banner", "-loglevel", "warning", "-referer", "https://www.youtube.com/"],
      };
    }
  }
  return null;
}
