import { readdir, stat, readFile, writeFile, mkdir } from "fs/promises";
import path from "path";
import type { MediaItem } from "../types";

// ---------------------------------------------------------------
// Local library scanner for 内容/番組
// Caches ffprobe results in data/local-cache.json and locks onto
// the Japanese audio track (never English/Spanish dubs or subs).
// ---------------------------------------------------------------

const LIB_ROOT = "/home/kenma/personal/AJATT/内容/番組";
const CACHE_FILE = path.resolve(import.meta.dir, "../data/local-cache.json");
const VIDEO_EXT = new Set([".mkv", ".mp4", ".avi", ".webm", ".mov", ".ts", ".flv", ".m4v", ".wmv"]);

interface CacheShape {
  [file: string]: { jpnAudioIdx: number | null; duration: number | null; mtime: number };
}

let cache: CacheShape = {};
let cacheDirty = false;

async function loadCache() {
  try {
    cache = JSON.parse(await readFile(CACHE_FILE, "utf8"));
  } catch {
    cache = {};
  }
}

function saveCacheSoon() {
  cacheDirty = true;
}

setInterval(async () => {
  if (!cacheDirty) return;
  cacheDirty = false;
  await mkdir(path.dirname(CACHE_FILE), { recursive: true });
  await writeFile(CACHE_FILE, JSON.stringify(cache, null, 2));
}, 10_000).unref?.();

async function probe(file: string) {
  const st = await stat(file);
  const cached = cache[file];
  if (cached && cached.mtime === st.mtimeMs) return cached;

  const out = Bun.spawnSync([
    "ffprobe", "-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", file,
  ]);
  let jpnAudioIdx: number | null = null;
  let duration: number | null = null;
  try {
    const info = JSON.parse(out.stdout.toString());
    const audioStreams = (info.streams || []).filter((s: any) => s.codec_type === "audio");
    // 1. Explicit Japanese language tag or title
    const jpn =
      audioStreams.find((s: any) => ["jpn", "ja"].includes((s.tags?.language || "").trim().toLowerCase())) ||
      audioStreams.find((s: any) => /japanese|日本語|jpn/i.test(s.tags?.title || "")) ||
      // 2. Any audio track that is NOT tagged English/Spanish
      audioStreams.find(
        (s: any) =>
          !/^(eng|en|spa|es)$/i.test((s.tags?.language || "").trim()) &&
          !/english|español|spanish|dub/i.test(s.tags?.title || ""),
      ) ||
      audioStreams[0];
    if (jpn) jpnAudioIdx = jpn.index;
    duration = info.format?.duration ? Math.round(parseFloat(info.format.duration)) : null;
  } catch {
    /* probe failed; treat as plain file */
  }
  const entry = { jpnAudioIdx, duration, mtime: st.mtimeMs };
  cache[file] = entry;
  saveCacheSoon();
  return entry;
}

async function walk(dir: string, out: string[] = []): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await walk(full, out);
    else if (VIDEO_EXT.has(path.extname(e.name).toLowerCase())) out.push(full);
  }
  return out;
}

let libraryFiles: string[] = [];
let indexing = false;

export async function refreshLibrary() {
  if (indexing) return;
  indexing = true;
  try {
    await loadCache();
    libraryFiles = await walk(LIB_ROOT);
    libraryFiles.sort();
    const TODO = libraryFiles.filter((f) => !cache[f]);
    const worker = async () => {
      while (TODO.length) {
        const f = TODO.shift()!;
        try {
          await probe(f);
        } catch {}
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    if (cacheDirty) {
      cacheDirty = false;
      await mkdir(path.dirname(CACHE_FILE), { recursive: true });
      await writeFile(CACHE_FILE, JSON.stringify(cache, null, 2));
    }
  } finally {
    indexing = false;
  }
}

function prettyTitle(file: string) {
  const base = path.basename(file, path.extname(file));
  return base
    .replace(/^\[(.*?)\]\s*/, "")
    .replace(/\[[^\]]*\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function localItem(file: string): MediaItem {
  const info = cache[file];
  const audioMap = info?.jpnAudioIdx != null ? `0:${info.jpnAudioIdx}` : "0:a:m:language:jpn?";
  return {
    id: `local:${file}`,
    source: "local",
    title: prettyTitle(file),
    channel: "ローカル番組",
    url: file,
    duration: info?.duration ?? undefined,
    inputArgs: ["-hide_banner", "-loglevel", "warning"],
    audioMap,
    resolved: {
      videoUrl: file,
      resolvedAt: Date.now(),
    },
  };
}

export function pickLocalRandom(): MediaItem | null {
  if (!libraryFiles.length) return null;
  const file = libraryFiles[Math.floor(Math.random() * libraryFiles.length)];
  return localItem(file);
}

export function pickLocalRandomFrom(filter: (f: string) => boolean): MediaItem | null {
  const pool = libraryFiles.filter(filter);
  if (!pool.length) return null;
  return localItem(pool[Math.floor(Math.random() * pool.length)]);
}

export function libraryList() {
  return libraryFiles;
}

export function librarySize() {
  return libraryFiles.length;
}

const SHOW_ALIASES: { re: RegExp; match: RegExp }[] = [
  { re: /yuu?\s*yuu?|hakusho|幽遊白書|幽游白书|yyh/i, match: /Yuu Yuu Hakusho/i },
  { re: /ippo|hajime|はじめの一歩|第一神拳/i, match: /Hajime no Ippo/i },
  { re: /lain|serial experiments|レイン|玲音/i, match: /Serial Experiments Lain/i },
];

/**
 * Find local episode(s) matching a natural language query like:
 * "hajime no ippo 15", "play yu yu hakusho", "lain e06"
 */
export function findLocalEpisodes(prompt: string, count = 5): MediaItem[] {
  if (!libraryFiles.length) return [];
  let pool: string[] = [];

  for (const alias of SHOW_ALIASES) {
    if (alias.re.test(prompt)) {
      pool = libraryFiles.filter((f) => alias.match.test(f));
      break;
    }
  }

  if (!pool.length) {
    // Check if any token in prompt matches a filename
    const tokens = prompt
      .toLowerCase()
      .split(/[^a-z0-9\u3040-\u9fff]+/)
      .filter((t) => t.length >= 3 && !["play", "watch", "the", "from", "episode", "anime", "local"].includes(t));
    for (const tok of tokens) {
      const hits = libraryFiles.filter((f) => path.basename(f).toLowerCase().includes(tok));
      if (hits.length) {
        pool = hits;
        break;
      }
    }
  }

  if (!pool.length) return [];

  // Check if user asked for a specific episode number (e.g. "ippo 24" or "episode 7")
  const epMatch = prompt.match(/(?:ep(?:isode)?|e|#|\s)(\d{1,3})\b/i);
  let startIdx = 0;
  if (epMatch) {
    const epNum = parseInt(epMatch[1], 10);
    const padded2 = String(epNum).padStart(2, "0");
    const padded3 = String(epNum).padStart(3, "0");
    const foundIdx = pool.findIndex((f) => {
      const b = path.basename(f);
      return (
        new RegExp(`(?:-\\s*|E)(?:${padded3}|${padded2}|${epNum})\\b`, "i").test(b)
      );
    });
    if (foundIdx >= 0) startIdx = foundIdx;
  } else {
    // Pick a random starting episode if no specific episode number was requested
    startIdx = Math.floor(Math.random() * Math.max(1, pool.length - count));
  }

  return pool.slice(startIdx, startIdx + count).map(localItem);
}

export function findLocalEpisode(needle: string): MediaItem | null {
  return findLocalEpisodes(needle, 1)[0] ?? null;
}
