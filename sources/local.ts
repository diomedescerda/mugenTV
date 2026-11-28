import { readdir, stat, readFile, writeFile, mkdir } from "fs/promises";
import path from "path";
import type { MediaItem } from "../types";

// ---------------------------------------------------------------
// Local library scanner for 内容/番組 (and any folder it's pointed at)
// Caches ffprobe results in data/local-cache.json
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
    const audioStreams = info.streams.filter((s: any) => s.codec_type === "audio");
    // Pick a Japanese audio track; fall back to the first one
    const jpn =
      audioStreams.find((s: any) => ["jpn", "ja", "jpn ".trim()].includes((s.tags?.language || "").toLowerCase())) ||
      audioStreams.find((s: any) => /japanese|日本語/i.test(s.tags?.title || ""));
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

/** Recursively list video files under the library root */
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
    // Probe in background, a few at a time (probe is what fills duration info)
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
  } finally {
    indexing = false;
  }
}

function prettyTitle(file: string) {
  const base = path.basename(file, path.extname(file));
  return base
    .replace(/^\[(.*?)\]\s*/, "") // drop release group
    .replace(/\[[^\]]*\]/g, "") // drop other bracket tags
    .replace(/\s+/g, " ")
    .trim();
}

/** Return a random local file as a MediaItem (Japanese audio enforced) */
export function pickLocalRandom(): MediaItem | null {
  if (!libraryFiles.length) return null;
  const file = libraryFiles[Math.floor(Math.random() * libraryFiles.length)];
  return localItem(file);
}

export function localItem(file: string): MediaItem {
  const info = cache[file];
  // NOTE: inputArgs split — [before -i] are true input options, [after -i] are output options (maps)
  const inputArgs: string[] = ["-hide_banner", "-loglevel", "warning"];
  const outputArgs: string[] = [];
  if (info?.jpnAudioIdx != null) {
    outputArgs.push("-map", `0:${info.jpnAudioIdx}`);
  } else {
    // Fall back to language metadata selector at play time
    outputArgs.push("-map", "0:a:m:language:jpn");
  }
  outputArgs.push("-sn"); // hard-block subtitles in broadcast
  return {
    id: `local:${file}`,
    source: "local",
    title: prettyTitle(file),
    channel: "ローカル",
    url: file,
    duration: info?.duration ?? undefined,
    inputArgs,
    outputArgs,
  };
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

export function findLocalEpisode(needle: string): MediaItem | null {
  const n = needle.toLowerCase();
  const hits = libraryFiles.filter((f) => path.basename(f).toLowerCase().includes(n));
  if (!hits.length) return null;
  return localItem(hits[0]);
}
