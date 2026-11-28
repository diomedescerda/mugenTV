import type { MediaItem } from "../types";
import {
  getState, setNowPlaying, popNext, queueLength, fillQueue,
} from "./director";
import { resolveBili } from "./bilibili";
import { resolveUrl } from "./youtube";
import { resolveArchive } from "./archive";
import { pickLocalRandom } from "./local";
import path from "path";
import { mkdirSync, readdirSync, statSync, unlinkSync } from "fs";

// ---------------------------------------------------------------
// Broadcaster: persistent ffmpeg process that plays the queue
// back-to-back into an HLS live stream (zero dead air).
// Two simultaneous outputs from ONE ffmpeg per item:
//   index.m3u8 (video+audio) and audio.m3u8 (audio-only)
// ---------------------------------------------------------------

const HLS_DIR = "/tmp/opencode/ajatt-tv/live";
const SEGMENT_SEC = 4;
const KEEP_SEGMENTS = 90; // ~6 min replay buffer

const UA = "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0";

const VOUT = [
  "-c:v", "libx264",
  "-preset", "veryfast",
  "-tune", "zerolatency",
  "-vf", "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2:color=black,format=yuv420p",
  "-r", "30",
  "-g", "60",
  "-b:v", "2200k",
  "-maxrate", "2600k",
  "-bufsize", "3200k",
];

const AOUT = ["-c:a", "aac", "-b:a", "160k", "-ar", "44100", "-ac", "2"];

const HLS_ARGS = [
  "-f", "hls",
  "-hls_time", String(SEGMENT_SEC),
  "-hls_list_size", String(KEEP_SEGMENTS),
  "-hls_flags", "delete_segments+discont_start+program_date_time",
  "-hls_delete_threshold", "30",
  "-hls_segment_type", "mpegts",
  "-hls_segment_filename", path.join(HLS_DIR, "seg_%09d.ts"),
  path.join(HLS_DIR, "index.m3u8"),
];

const AUDIO_HLS_ARGS = [
  "-vn",
  "-c:a", "aac", "-b:a", "96k", "-ar", "44100", "-ac", "2",
  "-f", "hls",
  "-hls_time", "6",
  "-hls_list_size", "30",
  "-hls_flags", "delete_segments+discont_start",
  "-hls_delete_threshold", "10",
  "-hls_segment_type", "mpegts",
  "-hls_segment_filename", path.join(HLS_DIR, "aud_%09d.ts"),
  path.join(HLS_DIR, "audio.m3u8"),
];

let running = false;
let skipFlag = false;
let currentItem: MediaItem | null = null;

export function hlsDir() {
  return HLS_DIR;
}

export function skip() {
  skipFlag = true;
}

function cleanOldSegments() {
  try {
    const files = readdirSync(HLS_DIR).filter((f) => f.endsWith(".ts"));
    const segs = files.filter((f) => f.startsWith("seg_")).map((f) => path.join(HLS_DIR, f));
    const auds = files.filter((f) => f.startsWith("aud_")).map((f) => path.join(HLS_DIR, f));
    const byAge = (a: string, b: string) => statSync(a).mtimeMs - statSync(b).mtimeMs;
    segs.sort(byAge);
    auds.sort(byAge);
    for (const f of segs.slice(0, Math.max(0, segs.length - KEEP_SEGMENTS - 30))) {
      try { unlinkSync(f); } catch {}
    }
    for (const f of auds.slice(0, Math.max(0, auds.length - 60))) {
      try { unlinkSync(f); } catch {}
    }
  } catch {}
}

async function buildCmd(item: MediaItem): Promise<string[] | null> {
  let url = item.url;
  const inputArgs = [...item.inputArgs];

  if (item.source === "bilibili") {
    const r = await resolveBili(item.url);
    if (!r) return null;
    const referer = ["-user_agent", UA, "-referer", "https://www.bilibili.com/"];
    return [
      "ffmpeg", "-hide_banner", "-loglevel", "warning", "-y",
      ...referer, "-i", r.videoUrl,
      ...referer, "-i", r.audioUrl,
      "-map", "0:v:0", "-map", "1:a:0",
      ...VOUT, ...AOUT, ...HLS_ARGS,
      "-map", "1:a:0", "-vn", "-c:a", "aac", "-b:a", "96k", "-ar", "44100", "-ac", "2",
      ...AUDIO_HLS_ARGS,
    ];
  }

  if (item.source === "youtube" || item.source === "live") {
    const r = await resolveUrl(item.url);
    if (!r?.mediaUrl) return null;
    url = r.mediaUrl;
  }

  if (item.source === "archive" && !existsLocalPath(url)) {
    const direct = await resolveArchive(item.id.replace("archive:", ""));
    if (!direct) return null;
    url = direct;
  }

  const outArgs = item.outputArgs ?? [];
  // two HLS outputs from one input: video+audio -> index.m3u8, audio-only -> audio.m3u8
  return [
    "ffmpeg", "-hide_banner", "-loglevel", "warning", "-y",
    ...inputArgs, "-i", url, ...outArgs,
    // video output: map input v/a explicitly
    "-map", "0:v:0", "-map", "0:a:0?", ...VOUT, ...AOUT, ...HLS_ARGS,
    // audio output: map audio only (optional for silent videos)
    "-map", "0:a:0?", "-vn", "-c:a", "aac", "-b:a", "96k", "-ar", "44100", "-ac", "2",
    ...AUDIO_HLS_ARGS,
  ];
}

function existsLocalPath(p: string) {
  try { statSync(p); return true; } catch { return false; }
}

/** The infinite loop */
export async function broadcasterLoop() {
  if (running) return;
  running = true;
  mkdirSync(HLS_DIR, { recursive: true });

  console.log("[broadcaster] starting infinite loop");
  fillQueue(5).catch(() => {});
  let lastNowTitle = "";

  while (running) {
    if (queueLength() < 4) {
      fillQueue(6).catch(() => {});
    }

    let item = popNext();
    if (!item) {
      const local = pickLocalRandom();
      if (!local) {
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      item = local;
    }

    currentItem = item;
    setNowPlaying(item);
    lastNowTitle = item.title;
    console.log(`[broadcaster] NOW: [${item.source}] ${item.title.slice(0, 70)}`);

    let cmd: string[] | null = null;
    try {
      cmd = await buildCmd(item);
    } catch (e) {
      console.error("[broadcaster] build error:", e);
    }

    if (cmd) {
      try {
        const proc = Bun.spawn(cmd, { stdout: "ignore", stderr: "pipe" });
        // watchdog: if skip requested, kill ffmpeg
        const watcher = (async () => {
          while (!skipFlag && !proc.hasExited) {
            await new Promise((r) => setTimeout(r, 500));
          }
          if (skipFlag) {
            try { proc.kill(); } catch {}
          }
        })();
        const stderrText = await new Response(proc.stderr).text();
        await proc.exited;
        if (skipFlag) {
          console.log("[broadcaster] SKIPPED:", item.title.slice(0, 50));
        } else if (stderrText) {
          console.error(`[broadcaster] ffmpeg stderr (${item.title.slice(0, 40)}):\n` + stderrText.split("\n").slice(-8).join("\n"));
        }
        skipFlag = false;
      } catch (e) {
        console.error("[broadcaster] play error:", e);
      }
    } else {
      console.log("[broadcaster] could not resolve, skipping:", item.title.slice(0, 50));
    }

    currentItem = null;
    setNowPlaying(null);
    skipFlag = false;
    cleanOldSegments();

    // hot-loop guard: never spin without any pause
    await new Promise((r) => setTimeout(r, 250));
  }
  running = false;
}

export function stopBroadcaster() {
  running = false;
  skipFlag = true;
}

export function nowTitle() {
  return currentItem?.title ?? null;
}
