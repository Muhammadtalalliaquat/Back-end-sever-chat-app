// Attachment files, stored in MongoDB with GridFS (bucket "attachments").
//
// The browser uploads through PUT /api/files/:id (signed in), and loads files
// from GET /api/files/:id with a signed, expiring link, because <img> and
// <video> tags can't send a login token.
import crypto from "node:crypto";
import { config } from "../config.js";
import { files } from "../database/db.js";

export const DOWNLOAD_URL_TTL = 6 * 60 * 60; // seconds

const sign = (id, exp) => crypto.createHmac("sha256", config.jwtSecret).update(`file:${id}:${exp}`).digest("base64url");

// Relative link; the browser puts the API address in front of it.
export function signedFileUrl(id) {
  const exp = Math.floor(Date.now() / 1000) + DOWNLOAD_URL_TTL;
  return `/api/files/${id}?exp=${exp}&sig=${sign(id, exp)}`;
}

export function verifyFileUrl(id, { exp, sig }) {
  const e = Number(exp);
  if (!e || e < Date.now() / 1000 || typeof sig !== "string") return false;
  const expected = Buffer.from(sign(id, e));
  const given = Buffer.from(sig);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

// Content-Disposition with a safe ASCII fallback plus the real UTF-8 name.
export function contentDisposition(name, inline) {
  const ascii = name.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_");
  return `${inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

// Deletes a stored file; a file that isn't there is fine.
export async function removeFile(id) {
  try {
    await files.delete(id);
  } catch (err) {
    if (!/FileNotFound|not found/i.test(err?.message || "")) throw err;
  }
}
