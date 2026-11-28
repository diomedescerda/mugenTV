import type { MediaItem } from "../types";
import { looksJapanese } from "./youtube";

// ---------------------------------------------------------------
// Bilibili source via yt-dlp (bilisearch). Japanese-only audio filter.
// ---------------------------------------------------------------

// Mandarin/Cantonese DUB & audio re-creation markers (content we must REJECT)
const DUB_RE = /国语|中配|普通话|粤语|粤配|配音版|解说|reaction|英语|Eng Dub|英語吹替/i;
// English/Spanish subtitle markers (REJECT — user doesn't want to see these)
const ENG_ES_SUB_RE = /英字|eng sub|engsub|english sub|español|espanol|subtitulado|castellano|latino/i;
// Hard-approved markers (Japanese audio present)
const OK_RE = /生肉|原声|日语|日語|日本語|日本映画|日剧|日劇|生焼け|无字幕|無字幕/i;

function passesJpGuard(title: string): boolean {
  if (DUB_RE.test(title)) return false;      // chinese/english/other DUBS = reject
  if (ENG_ES_SUB_RE.test(title)) return false; // english/spanish subs = reject
  // Chinese subs (中字/熟肉) are ALLOWED — they can't be read by user anyway
  if (OK_RE.test(title)) return true;
  return looksJapanese(title); // Japanese title (or "中字"-style with JP content)
}

async function run(args: string[], timeoutMs = 45_000) {
  const proc = Bun.spawn(["yt-dlp", ...args], {
    stdout: "pipe", stderr: "pipe",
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

export interface BiliOpts {
  /** Search phrase (usually Japanese with Bilibili tags) */
  query: string;
  limit?: number;
  shuffle?: boolean;
  minDur?: number;
  maxDur?: number;
}

export async function searchBilibili(opts: BiliOpts): Promise<MediaItem[]> {
  const limit = opts.limit ?? 8;
  const args: string[] = [
    `bilisearch${limit}:${opts.query}`,
    "--dump-json",
    "--flat-playlist",
    "--no-warnings",
    "--socket-timeout", "15",
  ];
  if (opts.shuffle) args.push("--playlist-random");

  const { out } = await run(args);
  const items: MediaItem[] = [];
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    try {
      const j = JSON.parse(line);
      const id = j.id;
      const title = (j.title || "").replace(/<[^>]*>/g, ""); // strip <em class="keyword"> tags
      if (!id || !title) continue;
      if (!passesJpGuard(title)) continue;

      const dur = typeof j.duration === "number" && j.duration > 0 ? Math.round(j.duration) : undefined;
      if (opts.minDur && dur && dur < opts.minDur) continue;
      if (opts.maxDur && dur && dur > opts.maxDur) continue;

      items.push({
        id: `bili:${id}`,
        source: "bilibili",
        title,
        channel: (j.uploader || "bilibili").toString(),
        url: j.url || `https://www.bilibili.com/video/${id}`,
        duration: dur,
        thumbnail: j.thumbnails?.[0]?.url || j.thumbnail,
        inputArgs: ["-hide_banner", "-loglevel", "warning", "-referer", "https://www.bilibili.com/"],
      });
    } catch {
      /* skip bad line */
    }
  }
  return items;
}

/** Bilibili needs cookies/user-agent at play time sometimes; yt-dlp resolves the URL */
export async function resolveBili(url: string) {
  const res = await run([url, "-f", "best[height<=1080]/best", "--no-warnings", "--get-url"], 30_000);
  const direct = res.out.split("\n").find((l) => l.startsWith("http"));
  return direct || null;
}
