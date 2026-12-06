import { getState, setState } from "windmill-client";

export type PostRef = {
  uri: string;
  cid: string;
  rkey: string;
};

export type SyncedPost = {
  /** Primary Telegram message ID (first message in a media group). */
  tgMessageId: number;
  /** Additional Telegram message IDs belonging to the same media group. */
  extraMessageIds: number[];
  /** ATProto posts created for this Telegram message (1 or more for threads). */
  posts: PostRef[];
  /** Thread root ref (either this post's first ref or the ancestor root ref). */
  root: { uri: string; cid: string };
  /** Tail ref of this post's thread (used as parent for subsequent replies). */
  tail: { uri: string; cid: string };
  /** Normalized text content last synced (used to skip no-op edits). */
  text: string;
  /** Photo file_ids last synced (so text-only edits don't re-upload blobs). */
  photoFileIds: string[];
  /** Optional video/animation file_id last synced. */
  videoFileId?: string;
  /** Original Telegram message timestamp (ISO-8601). */
  createdAt: string;
  /** Whether the post has been deleted on Bluesky after a Telegram deletion. */
  deleted?: boolean;
};

export type SyncState = {
  version: 1;
  /** Next Telegram getUpdates offset (last processed update_id + 1). */
  updateOffset: number;
  /** Map from stringified primary tgMessageId to SyncedPost. */
  posts: Record<string, SyncedPost>;
  /** Secondary index: extra media-group message_id -> primary tgMessageId. */
  aliases: Record<string, number>;
};

export interface StateStore {
  load(): Promise<SyncState>;
  save(state: SyncState): Promise<void>;
}

export function emptyState(): SyncState {
  return { version: 1, updateOffset: 0, posts: {}, aliases: {} };
}

export function parseState(raw: unknown): SyncState {
  if (raw == null) return emptyState();
  const state = raw as Partial<SyncState>;
  if (
    state.version !== 1 ||
    typeof state.updateOffset !== "number" ||
    !state.posts ||
    typeof state.posts !== "object" ||
    !state.aliases ||
    typeof state.aliases !== "object"
  ) {
    throw new Error("Invalid telegram-pds-sync state format");
  }
  return state as SyncState;
}

/** Persists sync cursor and message mapping in Windmill's internal PostgreSQL state store. */
export function createWindmillStateStore(channelId: string): StateStore {
  const path = `f/telegram-pds-sync/state_${Buffer.from(channelId.trim()).toString("hex")}`;
  return {
    async load() {
      return parseState(await getState(path));
    },
    async save(state) {
      await setState(state, path);
    },
  };
}

export function resolvePrimaryId(state: SyncState, tgMessageId: number): number | undefined {
  const key = String(tgMessageId);
  if (state.posts[key]) return tgMessageId;
  return state.aliases[key];
}

export function findSyncedPost(state: SyncState, tgMessageId: number): SyncedPost | undefined {
  const primary = resolvePrimaryId(state, tgMessageId);
  return primary === undefined ? undefined : state.posts[String(primary)];
}
