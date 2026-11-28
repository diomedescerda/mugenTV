import type { MediaItem } from "../types";
import { looksJapanese } from "./youtube";

// ---------------------------------------------------------------
// Bilibili source. Search via native API (yt-dlp's search gets 412),
// stream resolution via yt-dlp. Japanese-only audio filter.
// ---------------------------------------------------------------

const UA = "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0";

// Mandarin/Cantonese dub & audio re-creation markers (REJECT)
const DUB_RE = /国配|国语|中配|普通话|粤语|粤配|配音|解说|英语配音|Eng Dub|英語吹替|吹き替え|解读|影评|考据/i;
// English/Spanish subtitle markers (REJECT)
const ENG_ES_SUB_RE = /英字|英文字幕|eng ?sub|engsub|español|espanol|subtitulado|castellano|latino/i;

function parseDur(d: string): number | null {
  const m = d.trim().match(/^(?:(\d+):)?(\d+):(\d+)$/);
  if (!m) return null;
  return (m[1] ? +m[1] * 3600 : 0) + +m[2] * 60 + +m[3];
}

/** Detect if the title contains a film marker like "2010 极恶非道 Outrage" or "(2008)" */
const FILM_RE =
  /(19|20)\d{2}[.／/・]|[(（](19|20)\d{2}[)）]|日本电影|日本映画|高清完整版|完整版|首发|全集|电影/;

export function passesJpGuard(title: string, filmMode = false): boolean {
  const clean = title.replace(/<[^>]*>/g, ""); // strip <em class="keyword">
  if (DUB_RE.test(clean)) return false;
  if (ENG_ES_SUB_RE.test(clean)) return false;
  // Japanese-script title is a strong JP signal
  if (looksJapanese(clean)) return true;
  // Films with Chinese-only titles are fine if clearly JP-related (e.g. "(2008)", "日本电影")
  if (filmMode && FILM_RE.test(clean)) return true;
  // Otherwise require an explicit raw-Japanese marker (中字 etc. is fine but only if audio is JP)
  return /生肉|原声|日语|日語|日本語|日语原声|日剧|日劇|日影/i.test(clean);
}

interface BiliSearchResult {
  bvid: string;
  title: string;
  author: string;
  duration: string;
  description?: string;
}

export async function searchBilibili(query: string, limit = 10, page = 1): Promise<BiliSearchResult[]> {
  const url = `https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=${encodeURIComponent(query)}&page=${page}`;
  const headers = {
    "User-Agent": UA,
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "ja,en-US;q=0.7,en;q=0.3",
    "Origin": "https://www.bilibili.com",
    "Referer": "https://www.bilibili.com/",
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-site",
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { headers });
      if (res.ok) {
        const j = await res.json();
        if (j.code === 0) {
          const results = (j.data?.result || []) as any[];
          return results
            .filter((r: any) => r.bvid && r.title)
            .slice(0, limit)
            .map((r: any) => ({ bvid: r.bvid, title: r.title, author: r.author, duration: r.duration, description: r.description }));
        }
      }
    } catch {
      // fall through and retry
    }
    await new Promise((r) => setTimeout(r, 800 + attempt * 700));
  }
  return [];
}

export async function searchBilibiliItems(
  query: string,
  opts: { limit?: number; minDur?: number; maxDur?: number; page?: number; filmMode?: boolean } = {},
): Promise<MediaItem[]> {
  const raw = await searchBilibili(query, opts.limit ?? 10, opts.page ?? 1);
  const items: MediaItem[] = [];
  for (const r of raw) {
    if (!passesJpGuard(r.title, opts.filmMode)) continue;
    const dur = parseDur(r.duration);
    if (opts.minDur && dur && dur < opts.minDur) continue;
    if (opts.maxDur && dur && dur > opts.maxDur) continue;
    items.push({
      id: `bili:${r.bvid}`,
      source: "bilibili",
      title: r.title.replace(/<[^>]*>/g, ""),
      channel: r.author,
      url: `https://www.bilibili.com/video/${r.bvid}`,
      duration: dur ?? undefined,
      thumbnail: undefined,
      inputArgs: ["-hide_banner", "-loglevel", "warning", "-referer", "https://www.bilibili.com/"],
    });
  }
  return items;
}

/** Resolve a bilibili BV url into direct DASH video+audio urls (720p prefer) */
export async function resolveBili(videoUrl: string): Promise<{ videoUrl: string; audioUrl: string } | null> {
  const proc = Bun.spawn(
    ["yt-dlp", videoUrl, "-f", "bv*[height<=1080]+ba/bv*+ba/best", "--no-playlist", "--no-warnings", "--get-url"],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, LC_ALL: "C.UTF-8" } },
  );
  const timer = setTimeout(() => proc.kill(), 45_000);
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  clearTimeout(timer);
  const urls = out.split("\n").filter((l) => l.startsWith("http"));
  if (urls.length >= 2) return { videoUrl: urls[0], audioUrl: urls[1] };
  if (urls.length === 1) return { videoUrl: urls[0], audioUrl: urls[0] };
  return null;
}
