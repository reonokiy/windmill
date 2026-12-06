import { withBlob, type BlobStore } from "../lib/blob.ts";

export const APP_ID = "telegram-pds-sync";

export function withStorage<T>(run: (storage: BlobStore) => Promise<T>): Promise<T> {
  return withBlob(APP_ID, run);
}
