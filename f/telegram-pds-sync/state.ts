import { datatable, type DatatableSqlTemplateFunction } from "windmill-client";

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

export interface SyncRepository {
  init(): Promise<void>;
  getOffset(): Promise<number>;
  setOffset(offset: number): Promise<void>;
  findByMessageId(tgMessageId: number): Promise<SyncedPost | undefined>;
  upsertPost(post: SyncedPost): Promise<void>;
  listRecentActive(limit: number): Promise<SyncedPost[]>;
}

type PostRow = {
  tg_message_id: number | string;
  extra_message_ids: number[] | string;
  posts: PostRef[] | string;
  root_uri: string;
  root_cid: string;
  tail_uri: string;
  tail_cid: string;
  text: string;
  photo_file_ids: string[] | string;
  video_file_id: string | null;
  created_at: string | Date;
  deleted: boolean;
};

function parseJsonColumn<T>(value: T | string): T {
  return typeof value === "string" ? (JSON.parse(value) as T) : value;
}

function rowToSyncedPost(row: PostRow): SyncedPost {
  return {
    tgMessageId: Number(row.tg_message_id),
    extraMessageIds: parseJsonColumn<number[]>(row.extra_message_ids),
    posts: parseJsonColumn<PostRef[]>(row.posts),
    root: { uri: row.root_uri, cid: row.root_cid },
    tail: { uri: row.tail_uri, cid: row.tail_cid },
    text: row.text,
    photoFileIds: parseJsonColumn<string[]>(row.photo_file_ids),
    ...(row.video_file_id ? { videoFileId: row.video_file_id } : {}),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    deleted: Boolean(row.deleted),
  };
}

/**
 * Persists sync cursor and per-message mappings in Windmill Data Tables (PostgreSQL).
 * Tables are created automatically on first run and can be inspected directly in Windmill UI.
 */
export function createDatatableRepository(
  channelId: string,
  datatableName = "main",
  sql: DatatableSqlTemplateFunction = datatable(datatableName),
): SyncRepository {
  const channel = channelId.trim();

  return {
    async init() {
      await sql`
        CREATE TABLE IF NOT EXISTS telegram_pds_sync_cursor (
          channel_id TEXT PRIMARY KEY,
          update_offset BIGINT NOT NULL DEFAULT 0,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `.execute();

      await sql`
        CREATE TABLE IF NOT EXISTS telegram_pds_sync_posts (
          channel_id TEXT NOT NULL,
          tg_message_id BIGINT NOT NULL,
          extra_message_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
          posts JSONB NOT NULL,
          root_uri TEXT NOT NULL,
          root_cid TEXT NOT NULL,
          tail_uri TEXT NOT NULL,
          tail_cid TEXT NOT NULL,
          text TEXT NOT NULL,
          photo_file_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
          video_file_id TEXT,
          created_at TIMESTAMPTZ NOT NULL,
          deleted BOOLEAN NOT NULL DEFAULT FALSE,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (channel_id, tg_message_id)
        )
      `.execute();

      await sql`
        CREATE TABLE IF NOT EXISTS telegram_pds_sync_aliases (
          channel_id TEXT NOT NULL,
          alias_message_id BIGINT NOT NULL,
          primary_message_id BIGINT NOT NULL,
          PRIMARY KEY (channel_id, alias_message_id)
        )
      `.execute();
    },

    async getOffset() {
      const row = await sql<{ update_offset: number | string }>`
        SELECT update_offset
        FROM telegram_pds_sync_cursor
        WHERE channel_id = ${channel}
      `.fetchOne();
      return row ? Number(row.update_offset) : 0;
    },

    async setOffset(offset) {
      await sql`
        INSERT INTO telegram_pds_sync_cursor (channel_id, update_offset, updated_at)
        VALUES (${channel}, ${offset}::bigint, NOW())
        ON CONFLICT (channel_id)
        DO UPDATE SET update_offset = GREATEST(telegram_pds_sync_cursor.update_offset, EXCLUDED.update_offset),
                      updated_at = NOW()
      `.execute();
    },

    async findByMessageId(tgMessageId) {
      const direct = await sql<PostRow>`
        SELECT tg_message_id, extra_message_ids, posts, root_uri, root_cid, tail_uri, tail_cid,
               text, photo_file_ids, video_file_id, created_at, deleted
        FROM telegram_pds_sync_posts
        WHERE channel_id = ${channel} AND tg_message_id = ${tgMessageId}::bigint
      `.fetchOne();
      if (direct) return rowToSyncedPost(direct);

      const alias = await sql<{ primary_message_id: number | string }>`
        SELECT primary_message_id
        FROM telegram_pds_sync_aliases
        WHERE channel_id = ${channel} AND alias_message_id = ${tgMessageId}::bigint
      `.fetchOne();
      if (!alias) return undefined;

      const resolved = await sql<PostRow>`
        SELECT tg_message_id, extra_message_ids, posts, root_uri, root_cid, tail_uri, tail_cid,
               text, photo_file_ids, video_file_id, created_at, deleted
        FROM telegram_pds_sync_posts
        WHERE channel_id = ${channel} AND tg_message_id = ${Number(alias.primary_message_id)}::bigint
      `.fetchOne();
      return resolved ? rowToSyncedPost(resolved) : undefined;
    },

    async upsertPost(post) {
      const extraJson = JSON.stringify(post.extraMessageIds);
      const postsJson = JSON.stringify(post.posts);
      const photoJson = JSON.stringify(post.photoFileIds);
      const videoId = post.videoFileId ?? null;
      const deleted = Boolean(post.deleted);

      await sql`
        INSERT INTO telegram_pds_sync_posts (
          channel_id, tg_message_id, extra_message_ids, posts,
          root_uri, root_cid, tail_uri, tail_cid,
          text, photo_file_ids, video_file_id, created_at, deleted, updated_at
        )
        VALUES (
          ${channel}, ${post.tgMessageId}::bigint, ${extraJson}::jsonb, ${postsJson}::jsonb,
          ${post.root.uri}, ${post.root.cid}, ${post.tail.uri}, ${post.tail.cid},
          ${post.text}, ${photoJson}::jsonb, ${videoId}, ${post.createdAt}::timestamptz, ${deleted}, NOW()
        )
        ON CONFLICT (channel_id, tg_message_id)
        DO UPDATE SET
          extra_message_ids = EXCLUDED.extra_message_ids,
          posts = EXCLUDED.posts,
          root_uri = EXCLUDED.root_uri,
          root_cid = EXCLUDED.root_cid,
          tail_uri = EXCLUDED.tail_uri,
          tail_cid = EXCLUDED.tail_cid,
          text = EXCLUDED.text,
          photo_file_ids = EXCLUDED.photo_file_ids,
          video_file_id = EXCLUDED.video_file_id,
          deleted = EXCLUDED.deleted,
          updated_at = NOW()
      `.execute();

      for (const aliasId of post.extraMessageIds) {
        await sql`
          INSERT INTO telegram_pds_sync_aliases (channel_id, alias_message_id, primary_message_id)
          VALUES (${channel}, ${aliasId}::bigint, ${post.tgMessageId}::bigint)
          ON CONFLICT (channel_id, alias_message_id)
          DO UPDATE SET primary_message_id = EXCLUDED.primary_message_id
        `.execute();
      }
    },

    async listRecentActive(limit) {
      const rows = await sql<PostRow>`
        SELECT tg_message_id, extra_message_ids, posts, root_uri, root_cid, tail_uri, tail_cid,
               text, photo_file_ids, video_file_id, created_at, deleted
        FROM telegram_pds_sync_posts
        WHERE channel_id = ${channel} AND deleted = FALSE
        ORDER BY tg_message_id DESC
        LIMIT ${limit}::int
      `.fetch();
      return rows.map(rowToSyncedPost);
    },
  };
}
