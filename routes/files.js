// Upload and download of attachment bytes, stored in MongoDB GridFS.
import express from "express";
import { col, files } from "../database/db.js";
import { requireAuth } from "../lib/auth.js";
import { asyncRoute, HttpError } from "../lib/http.js";
import { isInline } from "../lib/files.js";
import { contentDisposition, removeFile, verifyFileUrl } from "../lib/storage.js";

const router = express.Router();

// Step 2 of sending a file: the browser PUTs the raw bytes here.
router.put(
  "/:id",
  requireAuth,
  asyncRoute(async (req, res) => {
    const upload = await col.uploads.findOne({ _id: req.params.id });
    if (!upload || upload.uploaderId !== req.user._id) throw new HttpError(404, "Upload not found");
    if (upload.messageId) throw new HttpError(409, "This file was already sent.");
    if (Number(req.headers["content-length"]) !== upload.size) {
      throw new HttpError(400, "The file size doesn't match what was announced.");
    }

    // A retried upload replaces the earlier attempt.
    await removeFile(upload._id);
    await col.uploads.updateOne({ _id: upload._id }, { $set: { stored: false } });

    let received = 0;
    const sink = files.openUploadStreamWithId(upload._id, upload.name, {
      metadata: { conversationId: upload.conversationId, uploaderId: upload.uploaderId, mime: upload.mime },
    });
    await new Promise((resolve, reject) => {
      req.on("data", (chunk) => {
        received += chunk.length;
        // Never store more than was reserved.
        if (received > upload.size) {
          req.unpipe(sink);
          sink.abort().catch(() => {});
          reject(new HttpError(413, "The file is bigger than announced."));
        }
      });
      req.on("aborted", () => reject(new HttpError(400, "Upload interrupted.")));
      sink.on("error", reject);
      sink.on("finish", resolve);
      req.pipe(sink);
    });
    if (received !== upload.size) {
      await removeFile(upload._id);
      throw new HttpError(400, "Upload interrupted.");
    }
    await col.uploads.updateOne({ _id: upload._id }, { $set: { stored: true } });
    res.json({ ok: true });
  }),
);

// Loads a sent file through a signed link (works in <img>, <video> and downloads).
// Supports byte ranges so videos and audio can seek.
router.get(
  "/:id",
  asyncRoute(async (req, res) => {
    if (!verifyFileUrl(req.params.id, req.query)) throw new HttpError(403, "This link has expired. Reopen the chat to get a new one.");
    const upload = await col.uploads.findOne({ _id: req.params.id, messageId: { $ne: null } });
    if (!upload) throw new HttpError(404, "File not found");

    const total = upload.size;
    let start = 0;
    let end = total - 1;
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
    if (range && (range[1] || range[2])) {
      start = range[1] ? Number(range[1]) : Math.max(0, total - Number(range[2]));
      end = range[1] && range[2] ? Math.min(Number(range[2]), total - 1) : total - 1;
      if (start > end || start >= total) {
        res.set("Content-Range", `bytes */${total}`);
        return res.status(416).end();
      }
      res.status(206).set("Content-Range", `bytes ${start}-${end}/${total}`);
    }
    res.set({
      "Content-Type": upload.mime,
      "Content-Length": String(end - start + 1),
      "Content-Disposition": contentDisposition(upload.name, isInline(upload.kind)),
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cross-Origin-Resource-Policy": "cross-origin",
    });
    const stream = files.openDownloadStream(upload._id, { start, end: end + 1 });
    stream.on("error", (err) => {
      console.error("[file download]", upload._id, err.message);
      if (!res.headersSent) res.status(404).json({ error: "File not found" });
      else res.destroy();
    });
    stream.pipe(res);
  }),
);

export default router;
