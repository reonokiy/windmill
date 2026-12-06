import { describe, expect, test } from "bun:test";
import type { BlobStore } from "../f/lib/blob.ts";
import {
  countGraphemes,
  extractFacets,
  splitIntoThreadChunks,
  type BlobRef,
  type PdsClient,
  type ReplyRef,
  type UploadedImage,
} from "../f/telegram-pds-sync/atproto.ts";
import { syncTelegramToPds } from "../f/telegram-pds-sync/sync.ts";
import { loadState } from "../f/telegram-pds-sync/state.ts";
import { selectBestPhoto, type TelegramUpdate } from "../f/telegram-pds-sync/telegram.ts";

function createMemoryBlobStore(): BlobStore {
  const map = new Map<string, Uint8Array>();
  const notFound = (path: string) => Object.assign(new Error(`NoSuchKey: ${path}`), { code: "NoSuchKey" });
  return {
    prefix: "apps/telegram-pds-sync/",
    key: (path: string) => `apps/telegram-pds-sync/${path}`,
    async write(path, data) {
      const bytes = typeof data === "string"
        ? new TextEncoder().encode(data)
        : data instanceof Uint8Array
          ? data
          : new Uint8Array(data);
      map.set(path, bytes);
      return bytes.byteLength;
    },
    async writeText(path, text) {
      const bytes = new TextEncoder().encode(text);
      map.set(path, bytes);
      return bytes.byteLength;
    },
    async writeJson(path, value) {
      const bytes = new TextEncoder().encode(JSON.stringify(value));
      map.set(path, bytes);
      return bytes.byteLength;
    },
    async readBytes(path) {
      const bytes = map.get(path);
      if (!bytes) throw notFound(path);
      return bytes;
    },
    async readText(path) {
      const bytes = map.get(path);
      if (!bytes) throw notFound(path);
      return new TextDecoder().decode(bytes);
    },
    async readJson<T>(path: string) {
      const bytes = map.get(path);
      if (!bytes) throw notFound(path);
      return JSON.parse(new TextDecoder().decode(bytes)) as T;
    },
    async delete(path) {
      map.delete(path);
    },
  };
}

function createMockPds() {
  let seq = 0;
  const created: Array<{ rkey: string; text: string; reply?: ReplyRef; images?: UploadedImage[] }> = [];
  const deleted: string[] = [];
  const blobs: Uint8Array[] = [];

  const client: PdsClient = {
    did: "did:plc:testuser",
    async uploadBlob(bytes, mimeType): Promise<BlobRef> {
      blobs.push(bytes);
      return {
        $type: "blob",
        ref: { $link: `bafk-blob-${blobs.length}` },
        mimeType,
        size: bytes.byteLength,
      };
    },
    async createPost({ text, reply, images }) {
      seq++;
      const rkey = `rkey-${seq}`;
      created.push({ rkey, text, reply, images });
      return {
        uri: `at://did:plc:testuser/app.bsky.feed.post/${rkey}`,
        cid: `cid-${seq}`,
        rkey,
      };
    },
    async deletePost(rkey) {
      deleted.push(rkey);
    },
  };
  return { client, created, deleted, blobs };
}

function createMockFetch(routes: {
  updates: TelegramUpdate[];
  files?: Record<string, { path: string; bytes: Uint8Array }>;
  deletedPublicIds?: Set<number>;
}): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/getUpdates")) {
      return new Response(JSON.stringify({ ok: true, result: routes.updates }), { status: 200 });
    }
    if (url.endsWith("/getFile")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { file_id: string };
      const file = routes.files?.[body.file_id];
      if (!file) return new Response("not found", { status: 404 });
      return new Response(JSON.stringify({ ok: true, result: { file_path: file.path } }), { status: 200 });
    }
    if (url.includes("/file/bot")) {
      const entry = Object.values(routes.files ?? {}).find(f => url.endsWith(`/${f.path}`));
      if (!entry) return new Response("not found", { status: 404 });
      return new Response(new Blob([entry.bytes as BlobPart]), { status: 200 });
    }
    const embedMatch = url.match(/https:\/\/t\.me\/[^/]+\/(\d+)\?embed=1/);
    if (embedMatch) {
      const id = Number(embedMatch[1]);
      if (routes.deletedPublicIds?.has(id)) {
        return new Response('<div class="tgme_widget_message_error">Post not found</div>', { status: 200 });
      }
      return new Response('<div class="tgme_widget_message_text">ok</div>', { status: 200 });
    }
    return new Response("unexpected url", { status: 500 });
  }) as unknown as typeof fetch;
}

describe("atproto helpers", () => {
  test("splits long text into <=300 grapheme chunks", () => {
    const longText = "这是一段很长的测试文字。".repeat(40);
    const chunks = splitIntoThreadChunks(longText, 300);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(countGraphemes(chunk)).toBeLessThanOrEqual(300);
    }
  });

  test("extracts URL and hashtag facets with UTF-8 byte offsets", () => {
    const text = "看看 https://pds.nokiy.net/xrpc/_health 很棒 #atproto";
    const facets = extractFacets(text);
    expect(facets.length).toBe(2);
    const bytes = new TextEncoder().encode(text);
    const linkSlice = new TextDecoder().decode(bytes.slice(facets[0].index.byteStart, facets[0].index.byteEnd));
    const tagSlice = new TextDecoder().decode(bytes.slice(facets[1].index.byteStart, facets[1].index.byteEnd));
    expect(linkSlice).toBe("https://pds.nokiy.net/xrpc/_health");
    expect(tagSlice).toBe("#atproto");
  });

  test("selectBestPhoto prefers highest resolution under 1MB limit", () => {
    const chosen = selectBestPhoto([
      { file_id: "small", width: 320, height: 240, file_size: 20_000 },
      { file_id: "medium", width: 1280, height: 960, file_size: 400_000 },
      { file_id: "huge", width: 4000, height: 3000, file_size: 3_500_000 },
    ]);
    expect(chosen?.file_id).toBe("medium");
  });
});

describe("telegram-pds-sync", () => {
  const botToken = "123456:ABCdefGHIjklMNOpqrSTUvwxYZ";
  const channelId = "-1001234567890";

  test("syncs new post, media group, and reply threading", async () => {
    const storage = createMemoryBlobStore();
    const pds = createMockPds();
    const imgBytes = new Uint8Array([1, 2, 3, 4]);

    const updates: TelegramUpdate[] = [
      {
        update_id: 10,
        channel_post: {
          message_id: 101,
          date: 1700000000,
          chat: { id: -1001234567890, type: "channel", username: "mychan" },
          caption: "First album post #hello",
          media_group_id: "grp-1",
          photo: [{ file_id: "f1", width: 800, height: 600, file_size: 1000 }],
        },
      },
      {
        update_id: 11,
        channel_post: {
          message_id: 102,
          date: 1700000001,
          chat: { id: -1001234567890, type: "channel", username: "mychan" },
          media_group_id: "grp-1",
          photo: [{ file_id: "f2", width: 800, height: 600, file_size: 1000 }],
        },
      },
      {
        update_id: 12,
        channel_post: {
          message_id: 103,
          date: 1700000010,
          chat: { id: -1001234567890, type: "channel", username: "mychan" },
          text: "Reply to the album",
          reply_to_message: { message_id: 102 },
        },
      },
    ];

    const summary = await syncTelegramToPds(
      { editMode: "replace", checkDeletedRecentCount: 0 },
      {
        storage,
        pdsClient: pds.client,
        botToken,
        channelId,
        http: createMockFetch({
          updates,
          files: {
            f1: { path: "photos/1.jpg", bytes: imgBytes },
            f2: { path: "photos/2.jpg", bytes: imgBytes },
          },
        }),
      },
    );

    expect(summary).toEqual({ updatesFetched: 3, created: 2, edited: 0, deleted: 0, skipped: 0 });
    expect(pds.created.length).toBe(2);
    expect(pds.created[0].images?.length).toBe(2);
    expect(pds.created[1].reply?.root.uri).toBe("at://did:plc:testuser/app.bsky.feed.post/rkey-1");
    expect(pds.created[1].reply?.parent.uri).toBe("at://did:plc:testuser/app.bsky.feed.post/rkey-1");

    const state = await loadState(storage);
    expect(state.updateOffset).toBe(13);
    expect(state.aliases["102"]).toBe(101);
  });

  test("syncs edits in replace mode and detects public channel deletions", async () => {
    const storage = createMemoryBlobStore();
    const pds = createMockPds();

    // First run: publish message 201.
    await syncTelegramToPds(
      { editMode: "replace", channelUsername: "mychan", checkDeletedRecentCount: 5 },
      {
        storage,
        pdsClient: pds.client,
        botToken,
        channelId,
        http: createMockFetch({
          updates: [
            {
              update_id: 20,
              channel_post: {
                message_id: 201,
                date: 1700000100,
                chat: { id: -1001234567890, type: "channel", username: "mychan" },
                text: "Original text",
              },
            },
          ],
        }),
      },
    );
    expect(pds.created.length).toBe(1);

    // Second run: edit message 201.
    const editSummary = await syncTelegramToPds(
      { editMode: "replace", channelUsername: "mychan", checkDeletedRecentCount: 5 },
      {
        storage,
        pdsClient: pds.client,
        botToken,
        channelId,
        http: createMockFetch({
          updates: [
            {
              update_id: 21,
              edited_channel_post: {
                message_id: 201,
                date: 1700000100,
                edit_date: 1700000200,
                chat: { id: -1001234567890, type: "channel", username: "mychan" },
                text: "Edited text",
              },
            },
          ],
        }),
      },
    );
    expect(editSummary.edited).toBe(1);
    expect(pds.deleted).toEqual(["rkey-1"]);
    expect(pds.created[1].text).toBe("Edited text");

    // Third run: message 201 deleted on public channel.
    const delSummary = await syncTelegramToPds(
      { editMode: "replace", channelUsername: "mychan", checkDeletedRecentCount: 5 },
      {
        storage,
        pdsClient: pds.client,
        botToken,
        channelId,
        http: createMockFetch({
          updates: [],
          deletedPublicIds: new Set([201]),
        }),
      },
    );
    expect(delSummary.deleted).toBe(1);
    expect(pds.deleted).toEqual(["rkey-1", "rkey-2"]);
    const state = await loadState(storage);
    expect(state.posts["201"].deleted).toBe(true);
  });

  test("prepends forward attribution with original link in attribute mode and skips in skip mode", async () => {
    const storage = createMemoryBlobStore();
    const pds = createMockPds();

    const updates: TelegramUpdate[] = [
      {
        update_id: 30,
        channel_post: {
          message_id: 301,
          date: 1700000300,
          chat: { id: -1001234567890, type: "channel", username: "mychan" },
          text: "Forwarded body",
          forward_origin: {
            type: "channel",
            date: 1700000250,
            chat: { id: -1009999999, title: "Source Channel", username: "sourcechan" },
            message_id: 88,
          },
        },
      },
      {
        update_id: 31,
        channel_post: {
          message_id: 302,
          date: 1700000310,
          chat: { id: -1001234567890, type: "channel", username: "mychan" },
          text: "From hidden user",
          forward_origin: {
            type: "hidden_user",
            date: 1700000260,
            sender_user_name: "Alice",
          },
        },
      },
    ];

    const attrSummary = await syncTelegramToPds(
      { forwardMode: "attribute", checkDeletedRecentCount: 0 },
      { storage, pdsClient: pds.client, botToken, channelId, http: createMockFetch({ updates }) },
    );
    expect(attrSummary.created).toBe(2);
    expect(pds.created[0].text).toBe("转发自 Source Channel\nhttps://t.me/sourcechan/88\n\nForwarded body");
    expect(pds.created[1].text).toBe("转发自 Alice\n\nFrom hidden user");

    const skipStorage = createMemoryBlobStore();
    const skipPds = createMockPds();
    const skipSummary = await syncTelegramToPds(
      { forwardMode: "skip", checkDeletedRecentCount: 0 },
      { storage: skipStorage, pdsClient: skipPds.client, botToken, channelId, http: createMockFetch({ updates }) },
    );
    expect(skipSummary.created).toBe(0);
    expect(skipPds.created.length).toBe(0);
  });
});
