import type { MediaItem, PlaybackStatus, ResolvedStream } from "../types";
import {
  setNowPlaying,
  popNext,
  queueLength,
  fillQueue,
  getQueueRef,
} from "./director";
import { resolveBili } from "./bilibili";
import { resolveUrl } from "./youtube";
import { resolveArchive } from "./archive";
import { pickLocalRandom } from "./local";
import path from "path";
import {
  mkdirSync,
  readdirSync,
  statSync,
  unlinkSync,
  readFileSync,
  writeFileSync,
} from "fs";

// ---------------------------------------------------------------
// Broadcaster: persistent real-time (-re) ffmpeg HLS engine
// Supports:
//  - Instant seeking / fast-forwarding (-ss) within current item
//  - Background pre-resolution of upcoming queue items
//  - Monotonic HLS MEDIA-SEQUENCE with discontinuity trimming
//  - Dual outputs: /live.m3u8 (720p H.264+AAC) & /audio.m3u8 (AAC)
// ---------------------------------------------------------------

const HLS_DIR = "/tmp/opencode/ajatt-tv/live";
const SEGMENT_SEC = 2;
const KEEP_SEGMENTS = 8; // 16s live window for fast response
const RESOLVE_TTL_MS = 15 * 60 * 1000; // 15 minutes

const UA = "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0";

const VOUT = [
  "-c:v", "libx264",
  "-preset", "veryfast",
  "-tune", "zerolatency",
  "-vf", "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2:color=black,format=yuv420p",
  "-r", "30",
  "-g", "60",
  "-keyint_min", "60",
  "-sc_threshold", "0",
  "-b:v", "2200k",
  "-maxrate", "2600k",
  "-bufsize", "3200k",
];

const AOUT = ["-c:a", "aac", "-b:a", "160k", "-ar", "44100", "-ac", "2"];

let running = false;
let activeProc: Bun.Subprocess | null = null;
let skipFlag = false;
let pendingSeekSec: number | null = null;
let currentItem: MediaItem | null = null;
let currentStartOffsetSec = 0;
let currentStartedAt = Date.now();
let runCounter = Math.floor(Date.now() / 1000) % 100000;
let preResolving = false;

export function hlsDir() {
  return HLS_DIR;
}

export function getPlaybackStatus(): PlaybackStatus {
  const isLive = !!currentItem?.isLive;
  const elapsed = currentItem ? Math.max(0, (Date.now() - currentStartedAt) / 1000) : 0;
  const positionSec = isLive ? 0 : Math.floor(currentStartOffsetSec + elapsed);
  const durationSec = currentItem?.duration ?? null;
  return {
    positionSec: durationSec ? Math.min(positionSec, durationSec) : positionSec,
    durationSec,
    startOffsetSec: currentStartOffsetSec,
    startedAt: currentStartedAt,
    canSeek: !!currentItem && !isLive,
    isLive,
    runId: runCounter,
  };
}

/** Skip to the next item in the queue */
export function skip() {
  pendingSeekSec = null;
  skipFlag = true;
  try {
    activeProc?.kill(9);
  } catch {}
}

/** Seek to an absolute timestamp (in seconds) within the currently playing video */
export function seekTo(targetSec: number): { ok: boolean; positionSec?: number; skipped?: boolean; error?: string } {
  if (!currentItem) return { ok: false, error: "Nothing playing" };
  if (currentItem.isLive) return { ok: false, error: "Cannot seek a live TV broadcast" };

  const pending = Math.max(0, Math.floor(targetSec));
  if (currentItem.duration && pending >= currentItem.duration - 4) {
    // Seeking to or past the end advances to the next video
    skip();
    return { ok: true, skipped: true };
  }

  pendingSeekSec = pending;
  currentStartOffsetSec = pending;
  currentStartedAt = Date.now();
  skipFlag = true;
  try {
    activeProc?.kill(9);
  } catch {}
  return { ok: true, positionSec: pending };
}

/** Seek relative to current playback position (e.g. +30, +90, +300, -15) */
export function seekRelative(deltaSec: number) {
  const status = getPlaybackStatus();
  return seekTo(status.positionSec + deltaSec);
}

/**
 * Trim index.m3u8 / audio.m3u8 down to the last `keepCount` segments while
 * incrementing #EXT-X-MEDIA-SEQUENCE by the number of dropped segments.
 * Also removes any stray #EXT-X-ENDLIST so players never disconnect.
 */
function trimHlsPlaylist(m3u8Path: string, keepCount = 2) {
  try {
    const raw = readFileSync(m3u8Path, "utf8");
    const lines = raw.split("\n").filter((l) => l.trim() !== "" && l.trim() !== "#EXT-X-ENDLIST");

    let mediaSeq = 0;
    let discontSeq = 0;
    let hasDiscontSeq = false;
    const headerLines: string[] = [];

    // Parse segments: each segment consists of optional metadata tags (#EXT-X-DISCONTINUITY, #EXT-X-PROGRAM-DATE-TIME) + #EXTINF + filename
    interface SegBlock {
      hadDiscont: boolean;
      lines: string[];
    }
    const blocks: SegBlock[] = [];
    let curLines: string[] = [];
    let curDiscont = false;
    let inSegments = false;

    for (const line of lines) {
      if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
        mediaSeq = parseInt(line.split(":")[1], 10) || 0;
        continue;
      }
      if (line.startsWith("#EXT-X-DISCONTINUITY-SEQUENCE:")) {
        hasDiscontSeq = true;
        discontSeq = parseInt(line.split(":")[1], 10) || 0;
        continue;
      }
      if (
        !inSegments &&
        (line.startsWith("#EXTM3U") ||
          line.startsWith("#EXT-X-VERSION") ||
          line.startsWith("#EXT-X-TARGETDURATION") ||
          line.startsWith("#EXT-X-INDEPENDENT-SEGMENTS"))
      ) {
        headerLines.push(line);
        continue;
      }

      inSegments = true;
      if (line.startsWith("#EXT-X-DISCONTINUITY")) {
        curDiscont = true;
        curLines.push(line);
      } else if (line.startsWith("#")) {
        curLines.push(line);
      } else {
        curLines.push(line);
        blocks.push({ hadDiscont: curDiscont, lines: curLines });
        curLines = [];
        curDiscont = false;
      }
    }

    const dropCount = Math.max(0, blocks.length - keepCount);
    const dropped = blocks.slice(0, dropCount);
    const kept = blocks.slice(dropCount);
    mediaSeq += dropCount;
    for (const d of dropped) {
      if (d.hadDiscont) discontSeq++;
    }

    const out: string[] = [
      ...headerLines,
      `#EXT-X-MEDIA-SEQUENCE:${mediaSeq}`,
    ];
    if (hasDiscontSeq || discontSeq > 0) {
      out.push(`#EXT-X-DISCONTINUITY-SEQUENCE:${discontSeq}`);
    }
    for (const b of kept) {
      out.push(...b.lines);
    }
    writeFileSync(m3u8Path, out.join("\n") + "\n");
  } catch {}
}

function cleanOldSegments() {
  try {
    const m3u8Content =
      (tryRead(path.join(HLS_DIR, "index.m3u8")) || "") +
      "\n" +
      (tryRead(path.join(HLS_DIR, "audio.m3u8")) || "");
    const activeFiles = new Set(
      m3u8Content
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.endsWith(".ts")),
    );

    const nowMs = Date.now();
    const files = readdirSync(HLS_DIR).filter((f) => f.endsWith(".ts"));
    for (const f of files) {
      if (activeFiles.has(f)) continue;
      const full = path.join(HLS_DIR, f);
      try {
        if (nowMs - statSync(full).mtimeMs > 25_000) {
          unlinkSync(full);
        }
      } catch {}
    }
  } catch {}
}

function tryRead(p: string): string | null {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

function isResolvedFresh(res?: ResolvedStream): res is ResolvedStream {
  if (!res?.videoUrl) return false;
  return Date.now() - res.resolvedAt < RESOLVE_TTL_MS;
}

/** Resolve direct media URLs for an item and cache on item.resolved */
export async function resolveItem(item: MediaItem): Promise<ResolvedStream | null> {
  if (item.source === "local") {
    try {
      statSync(item.url);
      item.resolved = { videoUrl: item.url, resolvedAt: Date.now() };
      return item.resolved;
    } catch {
      return null;
    }
  }

  if (isResolvedFresh(item.resolved)) {
    return item.resolved;
  }

  if (item.source === "bilibili") {
    const r = await resolveBili(item.url);
    if (!r) return null;
    if (r.duration && r.duration > 0) item.duration = r.duration;
    item.resolved = { videoUrl: r.videoUrl, audioUrl: r.audioUrl, resolvedAt: Date.now() };
    return item.resolved;
  }

  if (item.source === "youtube" || item.source === "live") {
    const r = await resolveUrl(item.url);
    if (!r?.videoUrl) return null;
    item.resolved = { videoUrl: r.videoUrl, audioUrl: r.audioUrl, resolvedAt: Date.now() };
    if (r.isLive) item.isLive = true;
    return item.resolved;
  }

  if (item.source === "archive") {
    const direct = item.url.startsWith("http") && /\.(mp4|mkv|webm|ogv)$/i.test(item.url)
      ? item.url
      : await resolveArchive(item.id.replace("archive:", ""));
    if (!direct) return null;
    item.resolved = { videoUrl: direct, resolvedAt: Date.now() };
    return item.resolved;
  }

  return null;
}

/** Pre-resolve the first 2 items in the queue in the background so transitions are instant */
export async function preResolveQueue() {
  if (preResolving) return;
  preResolving = true;
  try {
    const q = getQueueRef();
    for (let i = 0; i < Math.min(2, q.length); i++) {
      const it = q[i];
      if (!it || isResolvedFresh(it.resolved)) continue;
      const res = await resolveItem(it);
      if (!res) {
        // Unresolvable video — remove it from queue before it ever stalls playback!
        const idx = q.indexOf(it);
        if (idx >= 0) {
          console.log(`[pre-resolver] dropping unresolvable queue item: ${it.title.slice(0, 50)}`);
          q.splice(idx, 1);
          i--;
        }
      }
    }
  } catch {
  } finally {
    preResolving = false;
  }
}

function buildHlsArgs(runId: number) {
  return [
    "-f", "hls",
    "-hls_time", String(SEGMENT_SEC),
    "-hls_list_size", String(KEEP_SEGMENTS),
    "-hls_flags", "delete_segments+append_list+discont_start+omit_endlist+independent_segments+program_date_time",
    "-hls_delete_threshold", "6",
    "-hls_segment_type", "mpegts",
    "-hls_segment_filename", path.join(HLS_DIR, `seg_${runId}_%05d.ts`),
    path.join(HLS_DIR, "index.m3u8"),
  ];
}

function buildAudioHlsArgs(runId: number) {
  return [
    "-vn", "-sn",
    "-c:a", "aac", "-b:a", "96k", "-ar", "44100", "-ac", "2",
    "-f", "hls",
    "-hls_time", "4",
    "-hls_list_size", "8",
    "-hls_flags", "delete_segments+append_list+discont_start+omit_endlist",
    "-hls_delete_threshold", "6",
    "-hls_segment_type", "mpegts",
    "-hls_segment_filename", path.join(HLS_DIR, `aud_${runId}_%05d.ts`),
    path.join(HLS_DIR, "audio.m3u8"),
  ];
}

async function buildCmd(item: MediaItem, offsetSec: number, runId: number): Promise<string[] | null> {
  const res = await resolveItem(item);
  if (!res) return null;

  const seekArgs = offsetSec > 0 && !item.isLive ? ["-ss", String(offsetSec)] : [];
  const reconnectArgs =
    item.source !== "local"
      ? ["-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5"]
      : [];
  const hlsArgs = buildHlsArgs(runId);
  const audioHlsArgs = buildAudioHlsArgs(runId);

  // Dual-input stream (Bilibili DASH or YouTube 720p DASH video+audio)
  if (res.audioUrl && res.audioUrl !== res.videoUrl) {
    const headers =
      item.source === "bilibili"
        ? ["-user_agent", UA, "-referer", "https://www.bilibili.com/"]
        : ["-user_agent", UA];
    return [
      "ffmpeg", "-hide_banner", "-loglevel", "warning", "-y",
      "-re", ...seekArgs, ...reconnectArgs, ...headers, "-i", res.videoUrl,
      "-re", ...seekArgs, ...reconnectArgs, ...headers, "-i", res.audioUrl,
      // Output 0: Video + Audio -> index.m3u8
      "-map", "0:v:0", "-map", "1:a:0", "-sn",
      ...VOUT, ...AOUT, ...hlsArgs,
      // Output 1: Audio-only -> audio.m3u8
      "-map", "1:a:0", ...audioHlsArgs,
    ];
  }

  // Single-input stream (Local MKV, Live HLS manifest, or muxed MP4)
  const audioMap = item.audioMap || "0:a:0?";
  return [
    "ffmpeg", "-hide_banner", "-loglevel", "warning", "-y",
    "-re", ...seekArgs, ...reconnectArgs, "-i", res.videoUrl,
    // Output 0: Video + Japanese Audio -> index.m3u8
    "-map", "0:v:0", "-map", audioMap, "-sn",
    ...VOUT, ...AOUT, ...hlsArgs,
    // Output 1: Japanese Audio-only -> audio.m3u8
    "-map", audioMap, ...audioHlsArgs,
  ];
}

/** The infinite broadcast loop */
export async function broadcasterLoop() {
  if (running) return;
  running = true;
  mkdirSync(HLS_DIR, { recursive: true });

  console.log("[broadcaster] starting infinite loop");
  fillQueue(5).catch(() => {});

  // Background pre-resolver interval
  setInterval(() => {
    if (queueLength() < 4) fillQueue(6).catch(() => {});
    preResolveQueue().catch(() => {});
    cleanOldSegments();
  }, 5000).unref?.();

  let seekNextItem: MediaItem | null = null;

  while (running) {
    if (queueLength() < 4 && !seekNextItem) {
      fillQueue(6).catch(() => {});
    }

    let item: MediaItem | null = null;
    let isSeekingSameItem = false;

    if (seekNextItem) {
      item = seekNextItem;
      seekNextItem = null;
      isSeekingSameItem = true;
    } else {
      item = popNext();
      if (!item) {
        const local = pickLocalRandom();
        if (!local) {
          await new Promise((r) => setTimeout(r, 1000));
          continue;
        }
        item = local;
      }
      item.startOffsetSec = 0;
    }

    const offsetSec = item.startOffsetSec ?? 0;
    currentItem = item;
    currentStartOffsetSec = offsetSec;
    currentStartedAt = Date.now();
    setNowPlaying(item, !isSeekingSameItem);

    runCounter++;
    const cmd = await buildCmd(item, currentStartOffsetSec, runCounter);

    if (!cmd) {
      console.log("[broadcaster] could not resolve, skipping:", item.title.slice(0, 50));
      currentItem = null;
      await new Promise((r) => setTimeout(r, 200));
      continue;
    }

    // Reset startedAt to actual ffmpeg launch time (and pick up any seek requested during resolve)
    const launchOffsetSec = pendingSeekSec !== null ? pendingSeekSec : currentStartOffsetSec;
    pendingSeekSec = null;
    currentStartOffsetSec = launchOffsetSec;
    currentStartedAt = Date.now();

    console.log(
      `[broadcaster] NOW: [${item.source}] ${item.title.slice(0, 65)}${launchOffsetSec > 0 ? ` (@ ${launchOffsetSec}s)` : ""}`,
    );

    // Trigger pre-resolution of upcoming queue items while this item plays
    preResolveQueue().catch(() => {});

    try {
      skipFlag = false;
      pendingSeekSec = null;

      // Trim playlists to last 2 segments so transitions/seeks show up within ~2s
      trimHlsPlaylist(path.join(HLS_DIR, "index.m3u8"), 2);
      trimHlsPlaylist(path.join(HLS_DIR, "audio.m3u8"), 2);

      const proc = Bun.spawn(cmd, { stdout: "ignore", stderr: "pipe" });
      activeProc = proc;

      const stderrText = await new Response(proc.stderr).text();
      await proc.exited;
      activeProc = null;

      // Guarantee #EXT-X-ENDLIST is stripped if ffmpeg wrote one on exit
      trimHlsPlaylist(path.join(HLS_DIR, "index.m3u8"), KEEP_SEGMENTS);
      trimHlsPlaylist(path.join(HLS_DIR, "audio.m3u8"), KEEP_SEGMENTS);

      if (pendingSeekSec !== null && currentItem) {
        // User requested a seek/fast-forward inside the current item!
        const nextSeek = pendingSeekSec;
        pendingSeekSec = null;
        skipFlag = false;
        console.log(`[broadcaster] SEEK -> ${nextSeek}s in ${currentItem.title.slice(0, 45)}`);
        currentItem.startOffsetSec = nextSeek;
        seekNextItem = currentItem;
        continue;
      }

      if (skipFlag) {
        console.log("[broadcaster] SKIPPED:", item.title.slice(0, 50));
      } else if (stderrText) {
        const errTail = stderrText.split("\n").filter(Boolean).slice(-5).join("\n");
        if (errTail) {
          console.error(`[broadcaster] ffmpeg note (${item.title.slice(0, 35)}):\n${errTail}`);
        }
      }
    } catch (e) {
      console.error("[broadcaster] play error:", e);
    }

    currentItem = null;
    skipFlag = false;
    cleanOldSegments();

    await new Promise((r) => setTimeout(r, 150));
  }
  running = false;
}

export function stopBroadcaster() {
  running = false;
  skip();
}
