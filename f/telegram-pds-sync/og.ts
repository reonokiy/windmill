import { MAX_BLUESKY_IMAGE_BYTES, type BlobRef, type PdsClient } from "./atproto.ts";

export type ExternalEmbed = {
  uri: string;
  title: string;
  description: string;
  thumb?: BlobRef;
};

const MAX_HTML_BYTES = 256 * 1024;

export function isSafePublicUrl(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "::1" ||
    host.startsWith("[") ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^0\./.test(host)
  ) {
    return false;
  }
  return true;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, num) => String.fromCodePoint(Number(num)))
    .replace(/\s+/g, " ")
    .trim();
}

function extractMeta(html: string, names: string[]): string | undefined {
  for (const name of names) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const patterns = [
      new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']*)["'][^>]*>`, "i"),
      new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${escaped}["'][^>]*>`, "i"),
    ];
    for (const re of patterns) {
      const m = html.match(re);
      if (m?.[1]?.trim()) return decodeHtmlEntities(m[1]);
    }
  }
  return undefined;
}

export function parseOpenGraph(html: string, pageUrl: string): {
  title?: string;
  description: string;
  imageUrl?: string;
} {
  const ogTitle = extractMeta(html, ["og:title", "twitter:title"]);
  const titleMatch = html.match(/<title[^>]*>([^<]*)<\/title>/i);
  const title = ogTitle ?? (titleMatch?.[1] ? decodeHtmlEntities(titleMatch[1]) : undefined);
  const description = extractMeta(html, ["og:description", "twitter:description", "description"]) ?? "";
  const rawImage = extractMeta(html, ["og:image", "twitter:image"]);
  let imageUrl: string | undefined;
  if (rawImage) {
    try {
      const resolved = new URL(rawImage, pageUrl).toString();
      if (isSafePublicUrl(resolved)) imageUrl = resolved;
    } catch {
      // Ignore malformed og:image URLs.
    }
  }
  return { title, description, imageUrl };
}

/** Fetches OpenGraph metadata and optional thumbnail for a URL; fails open returning undefined. */
export async function fetchLinkCard(
  url: string,
  pdsClient: PdsClient,
  http: typeof fetch = fetch,
): Promise<ExternalEmbed | undefined> {
  if (!isSafePublicUrl(url)) return undefined;
  try {
    const res = await http(url, {
      headers: { Accept: "text/html,application/xhtml+xml" },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return undefined;
    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    if (contentType && !contentType.includes("text/html") && !contentType.includes("application/xhtml")) {
      return undefined;
    }
    const rawText = await res.text();
    const html = rawText.slice(0, MAX_HTML_BYTES);
    const { title, description, imageUrl } = parseOpenGraph(html, url);
    if (!title) return undefined;

    let thumb: BlobRef | undefined;
    if (imageUrl) {
      try {
        const imgRes = await http(imageUrl, { signal: AbortSignal.timeout(8_000) });
        if (imgRes.ok) {
          const imgMime = (imgRes.headers.get("content-type") ?? "image/jpeg").split(";")[0].trim().toLowerCase();
          if (imgMime.startsWith("image/")) {
            const bytes = new Uint8Array(await imgRes.arrayBuffer());
            if (bytes.byteLength > 0 && bytes.byteLength <= MAX_BLUESKY_IMAGE_BYTES) {
              thumb = await pdsClient.uploadBlob(bytes, imgMime);
            }
          }
        }
      } catch {
        // Thumbnail is optional; proceed with title/description card.
      }
    }

    return {
      uri: url,
      title: title.slice(0, 300),
      description: description.slice(0, 1000),
      ...(thumb ? { thumb } : {}),
    };
  } catch {
    return undefined;
  }
}
