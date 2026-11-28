import type { MediaItem } from "../types";

// ---------------------------------------------------------------
// archive.org source (retro japanese cinema collections)
// ---------------------------------------------------------------

const UA = "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0";

export async function searchArchive(query: string, limit = 6): Promise<MediaItem[]> {
  const params = new URLSearchParams({
    q: query,
    flx: "1",
    rows: String(limit),
    output: "json",
    "sort[]": "-downloads",
  });
  const url = `https://archive.org/advancedsearch.php?${params.toString()}`;
  try {
    const res = await fetch(url, { headers: { "User-Agent": UA } });
    if (!res.ok) return [];
    const j = await res.json();
    const docs = j.response?.docs || [];
    return docs.map((d: any) => {
      const id = d.identifier as string;
      return {
        id: `archive:${id}`,
        source: "archive" as const,
        title: (d.title || id).toString(),
        channel: "Internet Archive",
        url: `https://archive.org/details/${id}`,
        duration: undefined,
        thumbnail: `https://archive.org/services/img/${id}`,
        inputArgs: ["-hide_banner", "-loglevel", "warning"],
      };
    });
  } catch {
    return [];
  }
}

/** Resolve an archive.org identifier to its best media file URL */
export async function resolveArchive(identifier: string): Promise<string | null> {
  try {
    const res = await fetch(`https://archive.org/metadata/${identifier}`, { headers: { "User-Agent": UA } });
    if (!res.ok) return null;
    const j = await res.json();
    const files: any[] = j.files || [];
    const media = files.filter((f) => /\.(mp4|mkv|ogv|webm|avi)$/i.test(f.name || ""));
    // prefer h.264 mp4
    const pick =
      media.find((f) => f.format?.includes("h.264") || f.format?.includes("MPEG4")) ||
      media.find((f) => /512kb/.test(f.name)) ||
      media[0];
    if (!pick) return null;
    return `https://archive.org/download/${identifier}/${encodeURIComponent(pick.name)}`;
  } catch {
    return null;
  }
}

/** Turn archive items into fully-resolvable local file items (we resolve at play time) */
export async function searchArchivePlayable(query: string, limit = 6): Promise<MediaItem[]> {
  const items = await searchArchive(query, limit);
  // resolve all urls up-front so playback is instant & verified
  const resolved: MediaItem[] = [];
  for (const it of items.slice(0, limit)) {
    const direct = await resolveArchive(it.id.replace("archive:", ""));
    if (direct) resolved.push({ ...it, url: direct });
  }
  return resolved;
}
