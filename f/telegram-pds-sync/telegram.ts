import { MAX_BLUESKY_IMAGE_BYTES, MAX_TELEGRAM_BOT_VIDEO_BYTES } from "./atproto.ts";

export type TelegramPhotoSize = {
  file_id: string;
  width: number;
  height: number;
  file_size?: number;
};

export type TelegramVideo = {
  file_id: string;
  width: number;
  height: number;
  duration?: number;
  mime_type?: string;
  file_name?: string;
  file_size?: number;
};

export type TelegramDocument = {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
};

export type TelegramMessageEntity = {
  type: string;
  offset: number;
  length: number;
  url?: string;
};

export type TelegramForwardOrigin =
  | {
      type: "channel";
      date: number;
      chat: { id: number; title?: string; username?: string };
      message_id: number;
      author_signature?: string;
    }
  | {
      type: "chat";
      date: number;
      sender_chat: { id: number; title?: string; username?: string };
      author_signature?: string;
    }
  | {
      type: "user";
      date: number;
      sender_user: { id: number; first_name: string; last_name?: string; username?: string };
    }
  | {
      type: "hidden_user";
      date: number;
      sender_user_name: string;
    };

export type TelegramMessage = {
  message_id: number;
  date: number;
  edit_date?: number;
  chat: { id: number; username?: string; type: string };
  text?: string;
  caption?: string;
  entities?: TelegramMessageEntity[];
  caption_entities?: TelegramMessageEntity[];
  media_group_id?: string;
  photo?: TelegramPhotoSize[];
  video?: TelegramVideo;
  animation?: TelegramVideo;
  document?: TelegramDocument;
  reply_to_message?: { message_id: number; chat?: { id: number } };
  forward_origin?: TelegramForwardOrigin;
};

export type TelegramUpdate = {
  update_id: number;
  channel_post?: TelegramMessage;
  edited_channel_post?: TelegramMessage;
};

export function validateBotToken(botToken: string): void {
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(botToken)) {
    throw new Error("Missing or invalid Telegram bot token");
  }
}

/** Picks the highest-resolution PhotoSize that fits within Bluesky's 1 MB blob limit. */
export function selectBestPhoto(photos?: TelegramPhotoSize[]): TelegramPhotoSize | undefined {
  if (!photos || photos.length === 0) return undefined;
  const sorted = [...photos].sort((a, b) => (b.width * b.height) - (a.width * a.height));
  const fitting = sorted.find(p => typeof p.file_size === "number" && p.file_size <= MAX_BLUESKY_IMAGE_BYTES);
  if (fitting) return fitting;
  return sorted[sorted.length - 1];
}

/** Selects a downloadable video or GIF animation within Telegram Bot API's 20 MB limit. */
export function selectVideo(msg: TelegramMessage): TelegramVideo | undefined {
  const candidate = msg.video ?? msg.animation;
  if (!candidate) return undefined;
  if (typeof candidate.file_size === "number" && candidate.file_size > MAX_TELEGRAM_BOT_VIDEO_BYTES) {
    return undefined;
  }
  return candidate;
}

/** Selects an image sent as an uncompressed document if it fits within Bluesky's 1 MB blob limit. */
export function selectImageDocument(doc?: TelegramDocument): TelegramPhotoSize | undefined {
  if (!doc || !doc.mime_type?.toLowerCase().startsWith("image/")) return undefined;
  if (typeof doc.file_size === "number" && doc.file_size > MAX_BLUESKY_IMAGE_BYTES) return undefined;
  return { file_id: doc.file_id, width: 0, height: 0, file_size: doc.file_size };
}

export async function fetchChannelUpdates(
  botToken: string,
  offset: number,
  http: typeof fetch = fetch,
): Promise<TelegramUpdate[]> {
  validateBotToken(botToken);
  const res = await http(`https://api.telegram.org/bot${botToken}/getUpdates`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      offset,
      limit: 100,
      timeout: 0,
      allowed_updates: ["channel_post", "edited_channel_post"],
    }),
    signal: AbortSignal.timeout(15_000),
    redirect: "error",
  });
  if (!res.ok) throw new Error(`Telegram getUpdates HTTP ${res.status}`);
  const data = (await res.json()) as { ok?: boolean; result?: TelegramUpdate[] };
  if (data.ok !== true || !Array.isArray(data.result)) {
    throw new Error("Telegram getUpdates returned invalid payload");
  }
  return data.result;
}

function guessMimeType(filePath: string, fallback = "image/jpeg"): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".mp4") || lower.endsWith(".m4v")) return "video/mp4";
  if (lower.endsWith(".mov")) return "video/quicktime";
  if (lower.endsWith(".webm")) return "video/webm";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  return fallback;
}

export async function downloadTelegramFile(
  botToken: string,
  fileId: string,
  http: typeof fetch = fetch,
  fallbackMime = "image/jpeg",
): Promise<{ bytes: Uint8Array; mimeType: string; filename: string }> {
  validateBotToken(botToken);
  const metaRes = await http(`https://api.telegram.org/bot${botToken}/getFile`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ file_id: fileId }),
    signal: AbortSignal.timeout(15_000),
    redirect: "error",
  });
  if (!metaRes.ok) throw new Error(`Telegram getFile HTTP ${metaRes.status}`);
  const meta = (await metaRes.json()) as { ok?: boolean; result?: { file_path?: string } };
  const filePath = meta.result?.file_path;
  if (meta.ok !== true || !filePath) {
    throw new Error("Telegram getFile returned no file_path");
  }
  const fileRes = await http(`https://api.telegram.org/file/bot${botToken}/${filePath}`, {
    signal: AbortSignal.timeout(30_000),
    redirect: "error",
  });
  if (!fileRes.ok) throw new Error(`Telegram file download HTTP ${fileRes.status}`);
  const bytes = new Uint8Array(await fileRes.arrayBuffer());
  const filename = filePath.split("/").pop() || "upload.bin";
  return { bytes, mimeType: guessMimeType(filePath, fallbackMime), filename };
}

/**
 * For public channels with a @username, checking t.me/<username>/<id>?embed=1 detects deleted posts.
 * Returns true only when Telegram explicitly renders the "Post not found" error widget.
 */
export async function isPublicChannelPostDeleted(
  channelUsername: string,
  messageId: number,
  http: typeof fetch = fetch,
): Promise<boolean> {
  const cleanUsername = channelUsername.replace(/^@/, "").trim();
  if (!cleanUsername) return false;
  try {
    const res = await http(`https://t.me/${encodeURIComponent(cleanUsername)}/${messageId}?embed=1`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return false;
    const html = await res.text();
    return html.includes("tgme_widget_message_error") && /Post not found/i.test(html);
  } catch {
    return false;
  }
}

/**
 * For private channels, Telegram Bot API does not push delete events.
 * Calling setMessageReaction with an empty reaction list makes no visible change
 * on existing messages, and returns HTTP 400 "message to react not found" when deleted.
 */
export async function isPrivateChannelPostDeleted(
  botToken: string,
  channelId: string,
  messageId: number,
  http: typeof fetch = fetch,
): Promise<boolean> {
  validateBotToken(botToken);
  try {
    const res = await http(`https://api.telegram.org/bot${botToken}/setMessageReaction`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: channelId,
        message_id: messageId,
        reaction: [],
      }),
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
    });
    if (res.ok) return false;
    if (res.status !== 400) return false;
    const data = (await res.json().catch(() => ({}))) as { description?: string };
    const desc = (data.description ?? "").toLowerCase();
    return desc.includes("message to react not found") || desc.includes("message_id_invalid");
  } catch {
    return false;
  }
}
