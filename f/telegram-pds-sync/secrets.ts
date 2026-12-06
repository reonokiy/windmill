import { createSecrets, type SecretsOptions } from "../lib/secrets.ts";

/** Only this application boundary knows Windmill variable paths and env var names. */
export function createSyncSecrets(paths: {
  telegramBot?: string;
  telegramChannel?: string;
  pdsIdentifier?: string;
  pdsAppPassword?: string;
} = {}, options: SecretsOptions = {}) {
  return createSecrets({
    telegramBot: {
      windmill: paths.telegramBot ?? "u/reonokiy/telegram_pds_sync_bot_token",
      env: "TELEGRAM_PDS_SYNC_BOT_TOKEN",
    },
    telegramChannel: {
      windmill: paths.telegramChannel ?? "u/reonokiy/telegram_pds_sync_channel_id",
      env: "TELEGRAM_PDS_SYNC_CHANNEL_ID",
    },
    pdsIdentifier: {
      windmill: paths.pdsIdentifier ?? "u/reonokiy/telegram_pds_sync_pds_identifier",
      env: "TELEGRAM_PDS_SYNC_PDS_IDENTIFIER",
    },
    pdsAppPassword: {
      windmill: paths.pdsAppPassword ?? "u/reonokiy/telegram_pds_sync_pds_app_password",
      env: "TELEGRAM_PDS_SYNC_PDS_APP_PASSWORD",
    },
  }, options);
}

export type SyncSecrets = ReturnType<typeof createSyncSecrets>;
