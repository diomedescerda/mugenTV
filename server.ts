import {
  broadcasterLoop,
  skip,
  seekTo,
  seekRelative,
  getPlaybackStatus,
  preResolveQueue,
  resolveItem,
  hlsDir,
} from "./sources/broadcaster";
import {
  getState,
  getQueueRef,
  handleRequest,
  clearQueue,
  setAutopilot,
  isAutopilot,
  fillQueue,
  preparePrevious,
  jumpToQueueIndex,
  removeFromQueue,
  stats,
} from "./sources/director";
import { refreshLibrary, librarySize } from "./sources/local";
import { CHANNELS } from "./types";
import { statSync } from "fs";
import path from "path";

const PORT = 8080;

console.log("無限テレビ starting...");
await refreshLibrary();
console.log(`library indexed: ${librarySize()} files`);

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Expose-Headers": "*",
};

function fullState() {
  return {
    ...getState(getPlaybackStatus()),
    autopilot: isAutopilot(),
    channels: CHANNELS,
    stats: stats(),
  };
}

Bun.serve({
  port: PORT,
  async fetch(req) {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    const url = new URL(req.url);
    const p = url.pathname;

    if (p === "/api/state" || p === "/api/queue") {
      return Response.json(fullState(), { headers: CORS });
    }

    if (p === "/api/request") {
      const body = await req.json().catch(() => ({}));
      const prompt = String(body.prompt || "").trim();
      if (!prompt) return Response.json({ error: "prompt required" }, { status: 400, headers: CORS });
      console.log(`[request] "${prompt}"`);
      await handleRequest(prompt);
      // Directly resolve queue[0] while current video keeps playing so transition is 0ms!
      const first = getQueueRef()[0];
      if (first) await resolveItem(first);
      preResolveQueue().catch(() => {});
      skip();
      return Response.json({ ok: true, ...fullState() }, { headers: CORS });
    }

    if (p === "/api/skip") {
      skip();
      return Response.json({ ok: true, ...fullState() }, { headers: CORS });
    }

    if (p === "/api/prev") {
      const ok = preparePrevious();
      if (ok) skip();
      return Response.json({ ok, ...fullState() }, { headers: CORS });
    }

    if (p === "/api/seek") {
      const body = await req.json().catch(() => ({}));
      let res;
      if (typeof body.positionSec === "number") {
        res = seekTo(body.positionSec);
      } else if (typeof body.deltaSec === "number") {
        res = seekRelative(body.deltaSec);
      } else {
        return Response.json({ ok: false, error: "positionSec or deltaSec required" }, { status: 400, headers: CORS });
      }
      return Response.json({ ...res, ...fullState() }, { headers: CORS });
    }

    if (p === "/api/jump") {
      const body = await req.json().catch(() => ({}));
      const index = Number(body.index);
      const ok = jumpToQueueIndex(index);
      if (ok) {
        const first = getQueueRef()[0];
        if (first) await resolveItem(first);
        preResolveQueue().catch(() => {});
        skip();
      }
      return Response.json({ ok, ...fullState() }, { headers: CORS });
    }

    if (p === "/api/remove") {
      const body = await req.json().catch(() => ({}));
      const index = Number(body.index);
      const ok = removeFromQueue(index);
      return Response.json({ ok, ...fullState() }, { headers: CORS });
    }

    if (p === "/api/channel") {
      const body = await req.json().catch(() => ({}));
      const id = String(body.id || "");
      const ch = CHANNELS.find((c) => c.id === id);
      if (!ch) return Response.json({ error: "unknown channel" }, { status: 400, headers: CORS });
      console.log(`[channel] ${ch.label} (${ch.id})`);
      if (id === "omakase") {
        clearQueue();
        setAutopilot(true);
        await fillQueue(6);
      } else {
        await handleRequest(ch.prompt);
        setAutopilot(true);
      }
      const first = getQueueRef()[0];
      if (first) await resolveItem(first);
      preResolveQueue().catch(() => {});
      skip();
      return Response.json({ ok: true, channel: ch, ...fullState() }, { headers: CORS });
    }

    if (p === "/api/clear") {
      clearQueue();
      setAutopilot(true);
      await fillQueue(6);
      await preResolveQueue();
      skip();
      return Response.json({ ok: true, ...fullState() }, { headers: CORS });
    }

    // HLS files
    if (p === "/live.m3u8" || p === "/audio.m3u8" || /\.(ts|m3u8)$/.test(p)) {
      const fname =
        p === "/live.m3u8" ? "index.m3u8" : p === "/audio.m3u8" ? "audio.m3u8" : path.basename(p);
      const file = path.join(hlsDir(), fname);
      try {
        statSync(file);
        return new Response(Bun.file(file), {
          headers: {
            ...CORS,
            "Cache-Control": "no-cache, no-store, must-revalidate",
            "Content-Type": p.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : "video/mp2t",
          },
        });
      } catch {
        return new Response("wait for stream...\n", { status: 404, headers: CORS });
      }
    }

    // Web remote UI
    if (p === "/" || p === "/index.html") {
      return new Response(Bun.file(path.resolve(import.meta.dir, "public/index.html")), {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    return new Response("not found", { status: 404 });
  },
});

console.log(`✅ 無限テレビ on http://localhost:${PORT}`);
console.log(`   LAN:  http://192.168.1.106:${PORT}`);
console.log(`   TS:   http://100.72.179.7:${PORT}`);
console.log(`   HLS:  http://localhost:${PORT}/live.m3u8`);

broadcasterLoop().catch((e) => {
  console.error("broadcaster crashed:", e);
  process.exit(1);
});
