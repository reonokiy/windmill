# Telegram PDS Sync

Polls a Telegram channel via the official Bot API (`getUpdates`) and mirrors
posts, channel replies, edits, and (for public channels) deletions to a
self-hosted AT Protocol PDS (`https://pds.nokiy.net`).

## Features

- **New posts & media**: Mirrors text, up to 4 photos (including image
  documents under 1 MB, automatically selecting the highest Telegram `PhotoSize`
  within Bluesky's blob limit), and videos/GIFs up to 20 MB via Bluesky's
  `video.bsky.app` service-auth upload pipeline (`app.bsky.embed.video`).
- **Long-post threading & rich links**: Automatically splits posts longer than
  300 graphemes into chained Bluesky thread replies, preserving Telegram
  `text_link` entities, plain URLs, and `#hashtag` facets with exact UTF-8 byte
  offsets.
- **Link preview cards**: For link-only posts without images/video, fetches
  OpenGraph title, description, and thumbnail (`app.bsky.embed.external`,
  configurable via `enableLinkCards`).
- **Reply sync**: Replies to earlier channel posts are threaded under the
  original Bluesky post's `root` and `tail`.
- **Forward attribution (`forwardMode`)**:
  - `attribute` (default): Prepends `转发自 <channel/author>` and the original
    `https://t.me/<username>/<message_id>` link when forwarded from a public
    channel.
  - `raw`: Posts forwarded content without a source prefix.
  - `skip`: Skips forwarded messages.
- **Edit sync (`editMode`)**:
  - `replace` (default): Deletes the previous Bluesky post(s) and reposts the
    updated content (ATProto `app.bsky.feed.post` records are immutable).
  - `reply`: Keeps the original post and appends a `更正：` reply.
  - `ignore`: Ignores edits.
- **Delete sync (public & private channels)**: Telegram's Bot API does not push
  channel delete events. Each run probes the most recent
  `checkDeletedRecentCount` synced posts:
  - Public channels (`channelUsername` set, or `telegramChannel` starting with
    `@`): probes `t.me/<username>/<id>?embed=1`.
  - Private channels (`channelUsername` empty): probes with a no-op
    `setMessageReaction(reaction: [])`, treating `message to react not found` as
    deleted without altering existing messages.
- **State persistence**: Stored per-row in Windmill Data Tables (`datatable()`,
  default `"main"` PostgreSQL database) across three auto-created tables:
  `telegram_pds_sync_cursor`, `telegram_pds_sync_posts`, and
  `telegram_pds_sync_aliases`, inspectable directly in the Windmill Data Tables UI.

## Windmill Setup

1. Create a Telegram bot via `@BotFather` and add it as an administrator of your
   channel (only read access is needed).
2. In `bsky.app` → **Settings → Privacy and security → App passwords**, create a
   dedicated App Password for this sync job.
3. Create the following 4 secret variables in Windmill:
   - `u/reonokiy/telegram_pds_sync_bot_token` (env: `TELEGRAM_PDS_SYNC_BOT_TOKEN`)
   - `u/reonokiy/telegram_pds_sync_channel_id` (env: `TELEGRAM_PDS_SYNC_CHANNEL_ID`, numeric `-100...` ID or `@channel_username`)
   - `u/reonokiy/telegram_pds_sync_pds_identifier` (env: `TELEGRAM_PDS_SYNC_PDS_IDENTIFIER`, e.g. `nokiy.net`)
   - `u/reonokiy/telegram_pds_sync_pds_app_password` (env: `TELEGRAM_PDS_SYNC_PDS_APP_PASSWORD`)
4. If your channel is public and you want automatic delete sync, set
   `channelUsername` in `every-minute.schedule.yaml` (or use `@username` as
   `telegram_pds_sync_channel_id`), then enable the schedule.
