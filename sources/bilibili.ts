import type { MediaItem } from "../types";
import { looksJapanese } from "./youtube";

// ---------------------------------------------------------------
// Bilibili source. Search via native API, stream resolution via
// yt-dlp with 720p H.264 preference and Japanese-only audio guard.
// ---------------------------------------------------------------

const UA = "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0";

// Mandarin/Cantonese/English dub, reaction & commentary markers (REJECT)
const DUB_RE =
  /国配|国语|中配|普通话|粤语|粤配|配音|解说|英语配音|Eng Dub|英語吹替|吹き替え|解读|影评|考据|盘点|吐槽|reaction|リアクション|反応|bootleg/i;
// English/Spanish subtitle markers (REJECT)
const ENG_ES_SUB_RE = /英字|英文字幕|eng ?sub|engsub|español|espanol|subtitulado|castellano|latino/i;

function parseDur(d: string): number | null {
  const m = d.trim().match(/^(?:(\d+):)?(\d+):(\d+)$/);
  if (!m) return null;
  return (m[1] ? +m[1] * 3600 : 0) + +m[2] * 60 + +m[3];
}

const FILM_RE =
  /(19|20)\d{2}[.／/・\s]|[(（【\[](19|20)\d{2}[)）】\]]|日本电影|日本映画|高清完整版|完整版|首发|全集|电影|邦画|日影/;

export function passesJpGuard(title: string, filmMode = false): boolean {
  const clean = title.replace(/<[^>]*>/g, "");
  if (DUB_RE.test(clean)) return false;
  if (ENG_ES_SUB_RE.test(clean)) return false;
  if (looksJapanese(clean)) return true;
  if (filmMode && FILM_RE.test(clean)) return true;
  return /生肉|原声|日语|日語|日本語|日语原声|日剧|日劇|日影|日本综艺|日综/i.test(clean);
}

interface BiliSearchResult {
  bvid: string;
  title: string;
  author: string;
  duration: string;
  pic?: string;
  description?: string;
}

export async function searchBilibili(query: string, limit = 12, page = 1): Promise<BiliSearchResult[]> {
  const url = `https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=${encodeURIComponent(query)}&page=${page}`;
  const headers = {
    "User-Agent": UA,
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "ja,en-US;q=0.7,en;q=0.3",
    Origin: "https://www.bilibili.com",
    Referer: "https://www.bilibili.com/",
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
            .map((r: any) => ({
              bvid: r.bvid,
              title: r.title,
              author: r.author,
              duration: r.duration,
              pic: r.pic ? (r.pic.startsWith("//") ? "https:" + r.pic : r.pic) : undefined,
              description: r.description,
            }));
        }
      }
    } catch {
      // fall through and retry
    }
    await new Promise((r) => setTimeout(r, 600 + attempt * 600));
  }
  return [];
}

export async function searchBilibiliItems(
  query: string,
  opts: { limit?: number; minDur?: number; maxDur?: number; page?: number; filmMode?: boolean } = {},
): Promise<MediaItem[]> {
  const raw = await searchBilibili(query, opts.limit ?? 12, opts.page ?? 1);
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
      thumbnail: r.pic,
      inputArgs: ["-hide_banner", "-loglevel", "warning"],
    });
  }
  return items;
}

/** Resolve a Bilibili BV URL into direct DASH video+audio URLs (720p H.264 preferred) + exact part duration */
export async function resolveBili(videoUrl: string): Promise<{ videoUrl: string; audioUrl: string; duration?: number } | null> {
  const proc = Bun.spawn(
    [
      "yt-dlp",
      videoUrl,
      "-f", "bv*[height<=720][vcodec^=avc]+ba/bv*[height<=720]+ba/bv*+ba/best",
      "--no-playlist",
      "--playlist-items", "1",
      "--no-warnings",
      "--socket-timeout", "12",
      "--get-url",
      "--print", "%(duration)s",
    ],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, LC_ALL: "C.UTF-8" } },
  );
  const timer = setTimeout(() => {
    try { proc.kill(); } catch {}
  }, 30_000);
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  clearTimeout(timer);
  const lines = out.split("\n").map((l) => l.trim()).filter(Boolean);
  const urls = lines.filter((l) => l.startsWith("http"));
  const durLine = lines.find((l) => /^\d+(\.\d+)?$/.test(l));
  const duration = durLine ? Math.round(parseFloat(durLine)) : undefined;
  if (urls.length >= 2) return { videoUrl: urls[0], audioUrl: urls[1], duration };
  if (urls.length === 1) return { videoUrl: urls[0], audioUrl: urls[0], duration };
  return null;
}
