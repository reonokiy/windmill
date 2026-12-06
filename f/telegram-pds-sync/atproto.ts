import type { PostRef } from "./state.ts";

export const MAX_POST_GRAPHEMES = 300;
export const MAX_BLUESKY_IMAGE_BYTES = 976_560; // ~953 KiB, safely under Bluesky's 1,000,000-byte limit.
export const MAX_BLUESKY_IMAGES = 4;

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

/** Splits text into Bluesky-safe chunks (<= maxGraphemes) preferring paragraph/line/word boundaries. */
export function splitIntoThreadChunks(input: string, maxGraphemes = MAX_POST_GRAPHEMES): string[] {
  const normalized = input.trim();
  if (!normalized) return [];
  if (countGraphemes(normalized) <= maxGraphemes) return [normalized];

  const chunks: string[] = [];
  let remaining = normalized;
  while (remaining.length > 0) {
    if (countGraphemes(remaining) <= maxGraphemes) {
      chunks.push(remaining);
      break;
    }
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
    if (cut <= 0) cut = head.length;
    chunks.push(remaining.slice(0, cut).trimEnd());
    remaining = remaining.slice(cut).trimStart();
  }
  return chunks.filter(Boolean);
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

/** Extracts URL and #hashtag facets with exact UTF-8 byte offsets required by ATProto. */
export function extractFacets(text: string): Facet[] {
  const facets: Facet[] = [];

  const urlRegex = /https?:\/\/[^\s<>"')\]]+/g;
  for (const match of text.matchAll(urlRegex)) {
    const raw = match[0];
    const cleaned = raw.replace(/[.,;:!?。，；：！？]+$/, "");
    if (!cleaned) continue;
    const startChar = match.index ?? 0;
    const byteStart = byteLength(text.slice(0, startChar));
    const byteEnd = byteStart + byteLength(cleaned);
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
    // Avoid overlapping a URL fragment (#anchor).
    if (facets.some(f => byteStart >= f.index.byteStart && byteStart < f.index.byteEnd)) continue;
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

export type ReplyRef = {
  root: { uri: string; cid: string };
  parent: { uri: string; cid: string };
};

export interface PdsClient {
  readonly did: string;
  uploadBlob(bytes: Uint8Array, mimeType: string): Promise<BlobRef>;
  createPost(input: {
    text: string;
    createdAt: string;
    reply?: ReplyRef;
    images?: UploadedImage[];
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
  http?: typeof fetch;
}): Promise<PdsClient> {
  const baseUrl = options.pdsUrl.replace(/\/+$/, "");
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

    async createPost({ text, createdAt, reply, images }) {
      const facets = extractFacets(text);
      const record: Record<string, unknown> = {
        $type: "app.bsky.feed.post",
        text,
        createdAt,
      };
      if (facets.length > 0) record.facets = facets;
      if (reply) record.reply = reply;
      if (images && images.length > 0) {
        record.embed = {
          $type: "app.bsky.embed.images",
          images: images.slice(0, MAX_BLUESKY_IMAGES).map(img => ({
            image: img.blob,
            alt: img.alt,
            ...(img.aspectRatio ? { aspectRatio: img.aspectRatio } : {}),
          })),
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
    replyTo?: { root: { uri: string; cid: string }; tail: { uri: string; cid: string } };
    images?: UploadedImage[];
  },
): Promise<{
  posts: PostRef[];
  root: { uri: string; cid: string };
  tail: { uri: string; cid: string };
}> {
  const chunks = splitIntoThreadChunks(input.text);
  const effectiveChunks = chunks.length > 0 ? chunks : [""];
  const posts: PostRef[] = [];

  let root = input.replyTo?.root;
  let parent = input.replyTo?.tail;

  for (let i = 0; i < effectiveChunks.length; i++) {
    const reply: ReplyRef | undefined = root && parent ? { root, parent } : undefined;
    const created = await client.createPost({
      text: effectiveChunks[i],
      createdAt: input.createdAt,
      reply,
      images: i === 0 ? input.images : undefined,
    });
    posts.push(created);
    if (!root) root = { uri: created.uri, cid: created.cid };
    parent = { uri: created.uri, cid: created.cid };
  }

  return { posts, root: root!, tail: parent! };
}
