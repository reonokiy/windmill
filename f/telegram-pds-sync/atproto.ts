import type { ExternalEmbed } from "./og.ts";
import type { PostRef } from "./state.ts";

export const MAX_POST_GRAPHEMES = 300;
export const MAX_BLUESKY_IMAGE_BYTES = 976_560; // ~953 KiB, safely under Bluesky's 1,000,000-byte limit.
export const MAX_BLUESKY_IMAGES = 4;
export const MAX_TELEGRAM_BOT_VIDEO_BYTES = 20 * 1024 * 1024; // Telegram Bot API getFile 20 MB limit.

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const textEncoder = new TextEncoder();

export function countGraphemes(text: string): number {
  let count = 0;
  for (const _ of graphemeSegmenter.segment(text)) count++;
  return count;
}

function sliceGraphemes(text: string, limit: number): { head: string; rest: string } {
  let count = 0;
  let splitIndex = text.length;
  for (const seg of graphemeSegmenter.segment(text)) {
    if (count === limit) {
      splitIndex = seg.index;
      break;
    }
    count++;
  }
  return { head: text.slice(0, splitIndex), rest: text.slice(splitIndex) };
}

export type TextLinkSpan = {
  /** UTF-16 start offset in the text string (matching Telegram entity offsets). */
  offset: number;
  /** UTF-16 length in the text string. */
  length: number;
  url: string;
};

export type ThreadChunk = {
  text: string;
  links: TextLinkSpan[];
};

/** Splits text into Bluesky-safe chunks (<= maxGraphemes) while preserving UTF-16 text_link spans. */
export function splitIntoThreadChunksWithLinks(
  input: string,
  links: TextLinkSpan[] = [],
  maxGraphemes = MAX_POST_GRAPHEMES,
): ThreadChunk[] {
  const leadingTrim = input.length - input.trimStart().length;
  const normalized = input.trim();
  if (!normalized) return [];

  const shiftedLinks = links
    .map(l => ({ ...l, offset: l.offset - leadingTrim }))
    .filter(l => l.length > 0 && l.offset >= 0 && l.offset + l.length <= normalized.length);

  if (countGraphemes(normalized) <= maxGraphemes) {
    return [{ text: normalized, links: shiftedLinks }];
  }

  const chunks: ThreadChunk[] = [];
  let cursor = 0;

  while (cursor < normalized.length) {
    while (cursor < normalized.length && /\s/.test(normalized[cursor])) cursor++;
    if (cursor >= normalized.length) break;

    const remaining = normalized.slice(cursor);
    let cutLen: number;
    if (countGraphemes(remaining) <= maxGraphemes) {
      cutLen = remaining.length;
    } else {
      const { head } = sliceGraphemes(remaining, maxGraphemes);
      const minBreak = Math.floor(head.length * 0.5);
      let cut = -1;
      for (const sep of ["\n\n", "\n", "。", ". ", "! ", "? ", "！", "？", " "]) {
        const idx = head.lastIndexOf(sep);
        if (idx >= minBreak) {
          cut = idx + sep.length;
          break;
        }
      }
      cutLen = cut > 0 ? cut : head.length;
    }

    const rawSlice = normalized.slice(cursor, cursor + cutLen);
    const chunkText = rawSlice.trimEnd();
    const chunkStart = cursor;
    const chunkEnd = cursor + chunkText.length;

    const chunkLinks: TextLinkSpan[] = [];
    for (const link of shiftedLinks) {
      const overlapStart = Math.max(link.offset, chunkStart);
      const overlapEnd = Math.min(link.offset + link.length, chunkEnd);
      if (overlapEnd > overlapStart) {
        chunkLinks.push({
          offset: overlapStart - chunkStart,
          length: overlapEnd - overlapStart,
          url: link.url,
        });
      }
    }

    if (chunkText) {
      chunks.push({ text: chunkText, links: chunkLinks });
    }
    cursor += cutLen;
  }

  return chunks;
}

/** Convenience wrapper returning only chunk strings. */
export function splitIntoThreadChunks(input: string, maxGraphemes = MAX_POST_GRAPHEMES): string[] {
  return splitIntoThreadChunksWithLinks(input, [], maxGraphemes).map(c => c.text);
}

export type Facet = {
  index: { byteStart: number; byteEnd: number };
  features: Array<
    | { $type: "app.bsky.richtext.facet#link"; uri: string }
    | { $type: "app.bsky.richtext.facet#tag"; tag: string }
  >;
};

function byteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

function overlaps(facets: Facet[], start: number, end: number): boolean {
  return facets.some(f => start < f.index.byteEnd && end > f.index.byteStart);
}

/** Extracts explicit text_link entities, plain URLs, and #hashtags with exact UTF-8 byte offsets. */
export function extractFacets(text: string, explicitLinks: TextLinkSpan[] = []): Facet[] {
  const facets: Facet[] = [];

  for (const link of explicitLinks) {
    if (link.offset < 0 || link.length <= 0 || link.offset + link.length > text.length) continue;
    const byteStart = byteLength(text.slice(0, link.offset));
    const byteEnd = byteStart + byteLength(text.slice(link.offset, link.offset + link.length));
    if (byteEnd > byteStart && !overlaps(facets, byteStart, byteEnd)) {
      facets.push({
        index: { byteStart, byteEnd },
        features: [{ $type: "app.bsky.richtext.facet#link", uri: link.url }],
      });
    }
  }

  const urlRegex = /https?:\/\/[^\s<>"')\]]+/g;
  for (const match of text.matchAll(urlRegex)) {
    const raw = match[0];
    const cleaned = raw.replace(/[.,;:!?。，；：！？]+$/, "");
    if (!cleaned) continue;
    const startChar = match.index ?? 0;
    const byteStart = byteLength(text.slice(0, startChar));
    const byteEnd = byteStart + byteLength(cleaned);
    if (overlaps(facets, byteStart, byteEnd)) continue;
    facets.push({
      index: { byteStart, byteEnd },
      features: [{ $type: "app.bsky.richtext.facet#link", uri: cleaned }],
    });
  }

  const tagRegex = /(?:^|\s)(#([^\s#.,;:!?。，；：！？()[\]{}]+))/g;
  for (const match of text.matchAll(tagRegex)) {
    const full = match[1];
    const tag = match[2];
    if (!full || !tag || tag.length > 64) continue;
    const startChar = (match.index ?? 0) + match[0].indexOf(full);
    const byteStart = byteLength(text.slice(0, startChar));
    const byteEnd = byteStart + byteLength(full);
    if (overlaps(facets, byteStart, byteEnd)) continue;
    facets.push({
      index: { byteStart, byteEnd },
      features: [{ $type: "app.bsky.richtext.facet#tag", tag }],
    });
  }

  facets.sort((a, b) => a.index.byteStart - b.index.byteStart);
  return facets;
}

export type BlobRef = {
  $type: "blob";
  ref: { $link: string };
  mimeType: string;
  size: number;
};

export type UploadedImage = {
  blob: BlobRef;
  alt: string;
  aspectRatio?: { width: number; height: number };
};

export type UploadedVideo = {
  blob: BlobRef;
  alt?: string;
  aspectRatio?: { width: number; height: number };
};

export type ReplyRef = {
  root: { uri: string; cid: string };
  parent: { uri: string; cid: string };
};

export interface PdsClient {
  readonly did: string;
  uploadBlob(bytes: Uint8Array, mimeType: string): Promise<BlobRef>;
  uploadVideo(bytes: Uint8Array, mimeType: string, filename: string): Promise<BlobRef>;
  createPost(input: {
    text: string;
    createdAt: string;
    links?: TextLinkSpan[];
    reply?: ReplyRef;
    images?: UploadedImage[];
    video?: UploadedVideo;
    external?: ExternalEmbed;
  }): Promise<PostRef>;
  deletePost(rkey: string): Promise<void>;
}

export function extractRkey(uri: string): string {
  const parts = uri.split("/");
  const rkey = parts[parts.length - 1];
  if (!rkey) throw new Error(`Invalid AT URI: ${uri}`);
  return rkey;
}

export async function createPdsClient(options: {
  pdsUrl: string;
  identifier: string;
  appPassword: string;
  videoServiceUrl?: string;
  http?: typeof fetch;
}): Promise<PdsClient> {
  const baseUrl = options.pdsUrl.replace(/\/+$/, "");
  const pdsHost = new URL(baseUrl).hostname;
  const videoServiceUrl = (options.videoServiceUrl ?? "https://video.bsky.app").replace(/\/+$/, "");
  const http = options.http ?? fetch;

  const sessionRes = await http(`${baseUrl}/xrpc/com.atproto.server.createSession`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ identifier: options.identifier, password: options.appPassword }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!sessionRes.ok) {
    throw new Error(`PDS createSession failed with HTTP ${sessionRes.status}`);
  }
  const session = (await sessionRes.json()) as { did?: string; accessJwt?: string };
  if (!session.did || !session.accessJwt) {
    throw new Error("PDS createSession returned incomplete session");
  }
  const { did, accessJwt } = session;

  return {
    did,
    async uploadBlob(bytes, mimeType) {
      if (bytes.byteLength > MAX_BLUESKY_IMAGE_BYTES) {
        throw new Error(`Image size ${bytes.byteLength} exceeds Bluesky blob limit ${MAX_BLUESKY_IMAGE_BYTES}`);
      }
      const res = await http(`${baseUrl}/xrpc/com.atproto.repo.uploadBlob`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessJwt}`,
          "Content-Type": mimeType,
        },
        body: new Blob([bytes as BlobPart], { type: mimeType }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`PDS uploadBlob failed with HTTP ${res.status}`);
      const data = (await res.json()) as { blob?: BlobRef };
      if (!data.blob) throw new Error("PDS uploadBlob returned no blob reference");
      return data.blob;
    },

    async uploadVideo(bytes, mimeType, filename) {
      if (bytes.byteLength > MAX_TELEGRAM_BOT_VIDEO_BYTES) {
        throw new Error(`Video size ${bytes.byteLength} exceeds limit`);
      }
      const exp = Math.floor(Date.now() / 1000) + 1800;
      const authUrl = `${baseUrl}/xrpc/com.atproto.server.getServiceAuth?aud=${encodeURIComponent(`did:web:${pdsHost}`)}&lxm=com.atproto.repo.uploadBlob&exp=${exp}`;
      const authRes = await http(authUrl, {
        headers: { Authorization: `Bearer ${accessJwt}` },
        signal: AbortSignal.timeout(15_000),
      });
      if (!authRes.ok) throw new Error(`PDS getServiceAuth failed with HTTP ${authRes.status}`);
      const authData = (await authRes.json()) as { token?: string };
      if (!authData.token) throw new Error("PDS getServiceAuth returned no token");

      const uploadUrl = `${videoServiceUrl}/xrpc/app.bsky.video.uploadVideo?did=${encodeURIComponent(did)}&name=${encodeURIComponent(filename)}`;
      const uploadRes = await http(uploadUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${authData.token}`,
          "Content-Type": mimeType,
        },
        body: new Blob([bytes as BlobPart], { type: mimeType }),
        signal: AbortSignal.timeout(60_000),
      });
      const uploadBody = (await uploadRes.json().catch(() => ({}))) as {
        jobId?: string;
        jobStatus?: { jobId?: string; state?: string; blob?: BlobRef; error?: string };
      };
      if (!uploadRes.ok && uploadRes.status !== 409) {
        throw new Error(`Bluesky uploadVideo failed with HTTP ${uploadRes.status}`);
      }
      if (uploadBody.jobStatus?.blob) return uploadBody.jobStatus.blob;
      const jobId = uploadBody.jobId ?? uploadBody.jobStatus?.jobId;
      if (!jobId) throw new Error("Bluesky uploadVideo returned no jobId");

      // Poll video transcoding job up to ~30 seconds.
      for (let attempt = 0; attempt < 15; attempt++) {
        const statusRes = await http(
          `${videoServiceUrl}/xrpc/app.bsky.video.getJobStatus?jobId=${encodeURIComponent(jobId)}`,
          { signal: AbortSignal.timeout(15_000) },
        );
        if (!statusRes.ok) throw new Error(`Bluesky getJobStatus failed with HTTP ${statusRes.status}`);
        const statusData = (await statusRes.json()) as {
          jobStatus?: { state?: string; blob?: BlobRef; error?: string };
        };
        const st = statusData.jobStatus;
        if (st?.blob) return st.blob;
        if (st?.state === "JOB_STATE_FAILED") {
          throw new Error(`Bluesky video processing failed: ${st.error ?? "unknown"}`);
        }
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
      throw new Error("Timed out waiting for Bluesky video processing");
    },

    async createPost({ text, createdAt, links, reply, images, video, external }) {
      const facets = extractFacets(text, links);
      const record: Record<string, unknown> = {
        $type: "app.bsky.feed.post",
        text,
        createdAt,
      };
      if (facets.length > 0) record.facets = facets;
      if (reply) record.reply = reply;
      if (video) {
        record.embed = {
          $type: "app.bsky.embed.video",
          video: video.blob,
          ...(video.alt ? { alt: video.alt } : {}),
          ...(video.aspectRatio ? { aspectRatio: video.aspectRatio } : {}),
        };
      } else if (images && images.length > 0) {
        record.embed = {
          $type: "app.bsky.embed.images",
          images: images.slice(0, MAX_BLUESKY_IMAGES).map(img => ({
            image: img.blob,
            alt: img.alt,
            ...(img.aspectRatio ? { aspectRatio: img.aspectRatio } : {}),
          })),
        };
      } else if (external) {
        record.embed = {
          $type: "app.bsky.embed.external",
          external: {
            uri: external.uri,
            title: external.title,
            description: external.description,
            ...(external.thumb ? { thumb: external.thumb } : {}),
          },
        };
      }
      const res = await http(`${baseUrl}/xrpc/com.atproto.repo.createRecord`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessJwt}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          repo: did,
          collection: "app.bsky.feed.post",
          record,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`PDS createRecord failed with HTTP ${res.status}`);
      const data = (await res.json()) as { uri?: string; cid?: string };
      if (!data.uri || !data.cid) throw new Error("PDS createRecord returned incomplete reference");
      return { uri: data.uri, cid: data.cid, rkey: extractRkey(data.uri) };
    },

    async deletePost(rkey) {
      const res = await http(`${baseUrl}/xrpc/com.atproto.repo.deleteRecord`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessJwt}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          repo: did,
          collection: "app.bsky.feed.post",
          rkey,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok && res.status !== 404) {
        throw new Error(`PDS deleteRecord failed with HTTP ${res.status}`);
      }
    },
  };
}

export async function publishThread(
  client: PdsClient,
  input: {
    text: string;
    createdAt: string;
    links?: TextLinkSpan[];
    replyTo?: { root: { uri: string; cid: string }; tail: { uri: string; cid: string } };
    images?: UploadedImage[];
    video?: UploadedVideo;
    external?: ExternalEmbed;
  },
): Promise<{
  posts: PostRef[];
  root: { uri: string; cid: string };
  tail: { uri: string; cid: string };
}> {
  const chunks = splitIntoThreadChunksWithLinks(input.text, input.links ?? []);
  const effectiveChunks: ThreadChunk[] = chunks.length > 0 ? chunks : [{ text: "", links: [] }];
  const posts: PostRef[] = [];

  let root = input.replyTo?.root;
  let parent = input.replyTo?.tail;

  for (let i = 0; i < effectiveChunks.length; i++) {
    const reply: ReplyRef | undefined = root && parent ? { root, parent } : undefined;
    const created = await client.createPost({
      text: effectiveChunks[i].text,
      links: effectiveChunks[i].links,
      createdAt: input.createdAt,
      reply,
      images: i === 0 ? input.images : undefined,
      video: i === 0 ? input.video : undefined,
      external: i === 0 ? input.external : undefined,
    });
    posts.push(created);
    if (!root) root = { uri: created.uri, cid: created.cid };
    parent = { uri: created.uri, cid: created.cid };
  }

  return { posts, root: root!, tail: parent! };
}
