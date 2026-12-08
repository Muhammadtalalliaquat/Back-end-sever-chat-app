import { col } from "../database/db.js";
import { removeFile } from "./storage.js";

const STALE_AFTER_MS = 60 * 60 * 1000;

// Uploads reserved but never sent (tab closed mid-upload, send failed...)
// are removed after an hour.
export async function removeUnsentUploads() {
  const stale = await col.uploads
    .find({ messageId: null, createdAt: { $lt: new Date(Date.now() - STALE_AFTER_MS) } })
    .limit(500)
    .toArray();
  for (const upload of stale) {
    try {
      await removeFile(upload._id);
      await col.uploads.deleteOne({ _id: upload._id, messageId: null });
    } catch (err) {
      console.error("[cleanup]", upload._id, err.message);
    }
  }
}

export function scheduleCleanup() {
  const run = () => removeUnsentUploads().catch((err) => console.error("[cleanup]", err));
  run();
  setInterval(run, STALE_AFTER_MS / 2).unref();
}
