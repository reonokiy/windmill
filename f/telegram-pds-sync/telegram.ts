import { MAX_BLUESKY_IMAGE_BYTES } from "./atproto.ts";

export type TelegramPhotoSize = {
  file_id: string;
  width: number;
  height: number;
  file_size?: number;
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
  media_group_id?: string;
  photo?: TelegramPhotoSize[];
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
  // Fall back to the smallest variant if file_size metadata is absent or all variants exceed limit.
  return sorted[sorted.length - 1];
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

function guessMimeType(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  return "image/jpeg";
}

export async function downloadTelegramFile(
  botToken: string,
  fileId: string,
  http: typeof fetch = fetch,
): Promise<{ bytes: Uint8Array; mimeType: string }> {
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
  return { bytes, mimeType: guessMimeType(filePath) };
}

/**
 * Telegram Bot API does not emit delete events for channels.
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
