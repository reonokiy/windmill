import {
  createPdsClient,
  extractFacets,
  MAX_BLUESKY_IMAGE_BYTES,
  MAX_BLUESKY_IMAGES,
  publishThread,
  type PdsClient,
  type TextLinkSpan,
  type UploadedImage,
  type UploadedVideo,
} from "./atproto.ts";
import { fetchLinkCard, type ExternalEmbed } from "./og.ts";
import { createSyncSecrets } from "./secrets.ts";
import {
  findSyncedPost,
  loadState,
  saveState,
  type SyncedPost,
  type SyncState,
} from "./state.ts";
import { withStorage } from "./storage.ts";
import {
  downloadTelegramFile,
  fetchChannelUpdates,
  isPrivateChannelPostDeleted,
  isPublicChannelPostDeleted,
  selectBestPhoto,
  selectImageDocument,
  selectVideo,
  type TelegramForwardOrigin,
  type TelegramMessage,
  type TelegramPhotoSize,
  type TelegramUpdate,
  type TelegramVideo,
} from "./telegram.ts";
import type { BlobStore } from "../lib/blob.ts";

export type EditMode = "replace" | "reply" | "ignore";
export type ForwardMode = "attribute" | "raw" | "skip";

export type SyncOptions = {
  /** Base URL of your AT Protocol PDS (e.g. https://pds.nokiy.net). */
  pdsUrl?: string;
  /**
   * How to sync Telegram edited_channel_post events:
   * - "replace": delete previous Bluesky post(s) and repost updated text (default)
   * - "reply": keep original Bluesky post and post a correction reply under it
   * - "ignore": ignore edits
   */
  editMode?: EditMode;
  /**
   * How to handle forwarded messages in the Telegram channel:
   * - "attribute": prepend original author/channel and t.me link when available (default)
   * - "raw": post text/media without attribution prefix
   * - "skip": ignore forwarded messages
   */
  forwardMode?: ForwardMode;
  /**
   * Optional public Telegram channel @username (without or with @).
   * When set, delete detection uses t.me/<username>/<id>?embed=1.
   * When empty (private channels), delete detection uses Telegram setMessageReaction(reaction: []).
   */
  channelUsername?: string;
  /** How many most-recent synced posts to probe for deletion per run (0 disables delete sync). */
  checkDeletedRecentCount?: number;
  /** Fetch OpenGraph link preview cards for link-only posts without images/video (default true). */
  enableLinkCards?: boolean;
};

export type SyncSummary = {
  updatesFetched: number;
  created: number;
  edited: number;
  deleted: number;
  skipped: number;
};

export type SyncDeps = {
  storage: BlobStore;
  pdsClient: PdsClient;
  botToken: string;
  channelId: string;
  http?: typeof fetch;
};

function matchesChannel(msg: TelegramMessage, channelId: string): boolean {
  const target = channelId.trim();
  if (String(msg.chat.id) === target) return true;
  if (msg.chat.username && `@${msg.chat.username}`.toLowerCase() === target.toLowerCase()) return true;
  return false;
}

export function formatForwardHeader(origin: TelegramForwardOrigin): string {
  switch (origin.type) {
    case "channel": {
      const label = origin.chat.title?.trim() || (origin.chat.username ? `@${origin.chat.username}` : "频道");
      const link = origin.chat.username ? `\nhttps://t.me/${origin.chat.username}/${origin.message_id}` : "";
      return `转发自 ${label}${link}`;
    }
    case "chat": {
      const label = origin.sender_chat.title?.trim() || (origin.sender_chat.username ? `@${origin.sender_chat.username}` : "群组");
      return `转发自 ${label}`;
    }
    case "user": {
      const name = [origin.sender_user.first_name, origin.sender_user.last_name].filter(Boolean).join(" ").trim();
      const label = name || (origin.sender_user.username ? `@${origin.sender_user.username}` : "用户");
      return `转发自 ${label}`;
    }
    case "hidden_user":
      return `转发自 ${origin.sender_user_name.trim() || "用户"}`;
  }
}

export function extractTextAndLinks(
  msg: TelegramMessage,
  forwardMode: ForwardMode,
): { text: string; links: TextLinkSpan[] } {
  const rawBody = msg.text ?? msg.caption ?? "";
  const leadingTrim = rawBody.length - rawBody.trimStart().length;
  const body = rawBody.trim();

  const rawEntities = msg.text !== undefined ? (msg.entities ?? []) : (msg.caption_entities ?? []);
  const bodyLinks: TextLinkSpan[] = rawEntities
    .filter(e => e.type === "text_link" && typeof e.url === "string" && e.url.trim().length > 0)
    .map(e => ({
      offset: e.offset - leadingTrim,
      length: e.length,
      url: e.url!.trim(),
    }))
    .filter(l => l.offset >= 0 && l.length > 0 && l.offset + l.length <= body.length);

  if (forwardMode !== "attribute" || !msg.forward_origin) {
    return { text: body, links: bodyLinks };
  }

  const header = formatForwardHeader(msg.forward_origin);
  if (!body) return { text: header, links: [] };

  const prefix = `${header}\n\n`;
  return {
    text: `${prefix}${body}`,
    links: bodyLinks.map(l => ({ ...l, offset: l.offset + prefix.length })),
  };
}

function firstLinkUrl(text: string, links: TextLinkSpan[]): string | undefined {
  const facets = extractFacets(text, links);
  for (const facet of facets) {
    for (const feat of facet.features) {
      if (feat.$type === "app.bsky.richtext.facet#link") {
        return feat.uri;
      }
    }
  }
  return undefined;
}

type PendingGroup = {
  primary: TelegramMessage;
  extraIds: number[];
  text: string;
  links: TextLinkSpan[];
  photos: TelegramPhotoSize[];
  video?: TelegramVideo;
};

function collectNewPosts(updates: TelegramUpdate[], channelId: string, forwardMode: ForwardMode): PendingGroup[] {
  const groups: PendingGroup[] = [];
  const byMediaGroup = new Map<string, PendingGroup>();

  for (const update of updates) {
    const msg = update.channel_post;
    if (!msg || !matchesChannel(msg, channelId)) continue;
    if (forwardMode === "skip" && msg.forward_origin) continue;
    const { text, links } = extractTextAndLinks(msg, forwardMode);
    const photo = selectBestPhoto(msg.photo) ?? selectImageDocument(msg.document);
    const video = selectVideo(msg);

    if (msg.media_group_id) {
      const existing = byMediaGroup.get(msg.media_group_id);
      if (existing) {
        existing.extraIds.push(msg.message_id);
        if (!existing.text && text) {
          existing.text = text;
          existing.links = links;
        }
        if (photo && existing.photos.length < MAX_BLUESKY_IMAGES) existing.photos.push(photo);
        if (!existing.video && video) existing.video = video;
        continue;
      }
      const created: PendingGroup = {
        primary: msg,
        extraIds: [],
        text,
        links,
        photos: photo ? [photo] : [],
        video,
      };
      byMediaGroup.set(msg.media_group_id, created);
      groups.push(created);
    } else {
      groups.push({
        primary: msg,
        extraIds: [],
        text,
        links,
        photos: photo ? [photo] : [],
        video,
      });
    }
  }
  return groups;
}

async function uploadPhotos(
  botToken: string,
  photos: TelegramPhotoSize[],
  pdsClient: PdsClient,
  http: typeof fetch,
): Promise<UploadedImage[]> {
  const uploaded: UploadedImage[] = [];
  for (const photo of photos.slice(0, MAX_BLUESKY_IMAGES)) {
    const file = await downloadTelegramFile(botToken, photo.file_id, http);
    if (file.bytes.byteLength > MAX_BLUESKY_IMAGE_BYTES) continue;
    const blob = await pdsClient.uploadBlob(file.bytes, file.mimeType);
    uploaded.push({
      blob,
      alt: "",
      aspectRatio: photo.width > 0 && photo.height > 0
        ? { width: photo.width, height: photo.height }
        : undefined,
    });
  }
  return uploaded;
}

async function uploadPhotosByFileIds(
  botToken: string,
  fileIds: string[],
  pdsClient: PdsClient,
  http: typeof fetch,
): Promise<UploadedImage[]> {
  const uploaded: UploadedImage[] = [];
  for (const fileId of fileIds.slice(0, MAX_BLUESKY_IMAGES)) {
    const file = await downloadTelegramFile(botToken, fileId, http);
    if (file.bytes.byteLength > MAX_BLUESKY_IMAGE_BYTES) continue;
    const blob = await pdsClient.uploadBlob(file.bytes, file.mimeType);
    uploaded.push({ blob, alt: "" });
  }
  return uploaded;
}

async function uploadTelegramVideo(
  botToken: string,
  video: TelegramVideo,
  pdsClient: PdsClient,
  http: typeof fetch,
): Promise<UploadedVideo | undefined> {
  try {
    const file = await downloadTelegramFile(botToken, video.file_id, http, video.mime_type ?? "video/mp4");
    const mimeType = video.mime_type || file.mimeType;
    const filename = video.file_name || file.filename;
    const blob = await pdsClient.uploadVideo(file.bytes, mimeType, filename);
    return {
      blob,
      aspectRatio: video.width > 0 && video.height > 0
        ? { width: video.width, height: video.height }
        : undefined,
    };
  } catch {
    // Fail open if video upload/transcode fails so text posts still publish.
    return undefined;
  }
}

async function maybeBuildLinkCard(
  text: string,
  links: TextLinkSpan[],
  hasMedia: boolean,
  enableLinkCards: boolean,
  pdsClient: PdsClient,
  http: typeof fetch,
): Promise<ExternalEmbed | undefined> {
  if (!enableLinkCards || hasMedia) return undefined;
  const url = firstLinkUrl(text, links);
  if (!url) return undefined;
  return fetchLinkCard(url, pdsClient, http);
}

function resolveReplyTarget(state: SyncState, msg: TelegramMessage) {
  const replyId = msg.reply_to_message?.message_id;
  if (!replyId) return undefined;
  const parent = findSyncedPost(state, replyId);
  if (!parent || parent.deleted) return undefined;
  return { root: parent.root, tail: parent.tail };
}

export async function syncTelegramToPds(
  options: SyncOptions,
  deps: SyncDeps,
): Promise<SyncSummary> {
  const http = deps.http ?? fetch;
  const editMode: EditMode = options.editMode ?? "replace";
  const forwardMode: ForwardMode = options.forwardMode ?? "attribute";
  const checkDeletedRecentCount = options.checkDeletedRecentCount ?? 20;
  const enableLinkCards = options.enableLinkCards ?? true;

  const state = await loadState(deps.storage);
  const updates = await fetchChannelUpdates(deps.botToken, state.updateOffset, http);

  const summary: SyncSummary = {
    updatesFetched: updates.length,
    created: 0,
    edited: 0,
    deleted: 0,
    skipped: 0,
  };

  let stateDirty = false;
  if (updates.length > 0) {
    const maxUpdateId = Math.max(...updates.map(u => u.update_id));
    if (maxUpdateId + 1 > state.updateOffset) {
      state.updateOffset = maxUpdateId + 1;
      stateDirty = true;
    }
  }

  // 1. Process new channel_post messages (media groups, videos, links, replies).
  const newPosts = collectNewPosts(updates, deps.channelId, forwardMode);
  for (const group of newPosts) {
    const msgId = group.primary.message_id;
    if (findSyncedPost(state, msgId)) {
      summary.skipped++;
      continue;
    }
    if (!group.text && group.photos.length === 0 && !group.video) {
      summary.skipped++;
      continue;
    }

    const uploadedVideo = group.video
      ? await uploadTelegramVideo(deps.botToken, group.video, deps.pdsClient, http)
      : undefined;
    const images = uploadedVideo
      ? []
      : await uploadPhotos(deps.botToken, group.photos, deps.pdsClient, http);

    if (!group.text && images.length === 0 && !uploadedVideo) {
      summary.skipped++;
      continue;
    }

    const external = await maybeBuildLinkCard(
      group.text,
      group.links,
      images.length > 0 || Boolean(uploadedVideo),
      enableLinkCards,
      deps.pdsClient,
      http,
    );

    const createdAt = new Date(group.primary.date * 1000).toISOString();
    const replyTo = resolveReplyTarget(state, group.primary);
    const published = await publishThread(deps.pdsClient, {
      text: group.text,
      links: group.links,
      createdAt,
      replyTo,
      images,
      video: uploadedVideo,
      external,
    });

    const synced: SyncedPost = {
      tgMessageId: msgId,
      extraMessageIds: group.extraIds,
      posts: published.posts,
      root: published.root,
      tail: published.tail,
      text: group.text,
      photoFileIds: group.photos.map(p => p.file_id),
      ...(group.video ? { videoFileId: group.video.file_id } : {}),
      createdAt,
    };
    state.posts[String(msgId)] = synced;
    for (const extraId of group.extraIds) {
      state.aliases[String(extraId)] = msgId;
    }
    stateDirty = true;
    summary.created++;
  }

  // 2. Process edited_channel_post events.
  for (const update of updates) {
    const edited = update.edited_channel_post;
    if (!edited || !matchesChannel(edited, deps.channelId)) continue;
    if (editMode === "ignore") {
      summary.skipped++;
      continue;
    }
    const existing = findSyncedPost(state, edited.message_id);
    if (!existing || existing.deleted) {
      summary.skipped++;
      continue;
    }
    const { text: newText, links: newLinks } = extractTextAndLinks(edited, forwardMode);
    const editedPhoto = selectBestPhoto(edited.photo) ?? selectImageDocument(edited.document);
    const newPhotoIds = editedPhoto
      ? [editedPhoto.file_id, ...existing.photoFileIds.slice(1)]
      : existing.photoFileIds;
    const editedVideo = selectVideo(edited);
    const newVideoId = editedVideo?.file_id ?? existing.videoFileId;

    if (
      newText === existing.text &&
      newPhotoIds.join(",") === existing.photoFileIds.join(",") &&
      newVideoId === existing.videoFileId
    ) {
      summary.skipped++;
      continue;
    }

    if (editMode === "reply") {
      const shiftedLinks = newLinks.map(l => ({ ...l, offset: l.offset + "更正：\n".length }));
      const correction = await publishThread(deps.pdsClient, {
        text: `更正：\n${newText}`,
        links: shiftedLinks,
        createdAt: new Date((edited.edit_date ?? edited.date) * 1000).toISOString(),
        replyTo: { root: existing.root, tail: existing.tail },
      });
      existing.posts.push(...correction.posts);
      existing.tail = correction.tail;
      existing.text = newText;
      stateDirty = true;
      summary.edited++;
    } else {
      for (const ref of existing.posts) {
        await deps.pdsClient.deletePost(ref.rkey);
      }
      const uploadedVideo = editedVideo
        ? await uploadTelegramVideo(deps.botToken, editedVideo, deps.pdsClient, http)
        : existing.videoFileId
          ? await uploadTelegramVideo(
              deps.botToken,
              { file_id: existing.videoFileId, width: 0, height: 0 },
              deps.pdsClient,
              http,
            )
          : undefined;
      const images = uploadedVideo
        ? []
        : await uploadPhotosByFileIds(deps.botToken, newPhotoIds, deps.pdsClient, http);
      const external = await maybeBuildLinkCard(
        newText,
        newLinks,
        images.length > 0 || Boolean(uploadedVideo),
        enableLinkCards,
        deps.pdsClient,
        http,
      );
      const replyTo = resolveReplyTarget(state, edited);
      const published = await publishThread(deps.pdsClient, {
        text: newText,
        links: newLinks,
        createdAt: new Date((edited.edit_date ?? edited.date) * 1000).toISOString(),
        replyTo,
        images,
        video: uploadedVideo,
        external,
      });
      existing.posts = published.posts;
      existing.root = published.root;
      existing.tail = published.tail;
      existing.text = newText;
      existing.photoFileIds = newPhotoIds;
      if (newVideoId) existing.videoFileId = newVideoId;
      stateDirty = true;
      summary.edited++;
    }
  }

  // 3. Delete sync for both public channels (t.me embed) and private channels (setMessageReaction probe).
  const channelUsername = options.channelUsername?.trim() ||
    (deps.channelId.trim().startsWith("@") ? deps.channelId.trim() : "");
  if (checkDeletedRecentCount > 0) {
    const recentActive = Object.values(state.posts)
      .filter(p => !p.deleted)
      .sort((a, b) => b.tgMessageId - a.tgMessageId)
      .slice(0, checkDeletedRecentCount);

    for (const post of recentActive) {
      const deleted = channelUsername
        ? await isPublicChannelPostDeleted(channelUsername, post.tgMessageId, http)
        : await isPrivateChannelPostDeleted(deps.botToken, deps.channelId, post.tgMessageId, http);
      if (!deleted) continue;
      for (const ref of post.posts) {
        await deps.pdsClient.deletePost(ref.rkey);
      }
      post.deleted = true;
      stateDirty = true;
      summary.deleted++;
    }
  }

  if (stateDirty) {
    await saveState(deps.storage, state);
  }
  return summary;
}

export async function main(
  pdsUrl = "https://pds.nokiy.net",
  editMode: EditMode = "replace",
  forwardMode: ForwardMode = "attribute",
  channelUsername = "",
  checkDeletedRecentCount = 20,
  enableLinkCards = true,
): Promise<SyncSummary> {
  const secrets = createSyncSecrets();
  const [botToken, channelId, pdsIdentifier, pdsAppPassword] = await Promise.all([
    secrets.get("telegramBot"),
    secrets.get("telegramChannel"),
    secrets.get("pdsIdentifier"),
    secrets.get("pdsAppPassword"),
  ]);

  const pdsClient = await createPdsClient({
    pdsUrl,
    identifier: pdsIdentifier,
    appPassword: pdsAppPassword,
  });

  return withStorage(storage =>
    syncTelegramToPds(
      { pdsUrl, editMode, forwardMode, channelUsername, checkDeletedRecentCount, enableLinkCards },
      { storage, pdsClient, botToken, channelId },
    ),
  );
}
