// Which files can be shared, and how they're shown.
export const MAX_FILE_SIZE = 25 * 1024 * 1024; // 25 MB

// mime type -> kind. SVG and HTML are left out on purpose: they can carry scripts.
export const ALLOWED_TYPES = {
  "image/jpeg": "image",
  "image/png": "image",
  "image/webp": "image",
  "image/gif": "image",
  "video/mp4": "video",
  "video/webm": "video",
  "video/quicktime": "video",
  "audio/mpeg": "audio",
  "audio/mp4": "audio",
  "audio/x-m4a": "audio",
  "audio/ogg": "audio",
  "audio/webm": "audio",
  "audio/wav": "audio",
  "application/pdf": "file",
  "text/plain": "file",
  "text/csv": "file",
  "application/zip": "file",
  "application/x-zip-compressed": "file",
  "application/msword": "file",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "file",
  "application/vnd.ms-excel": "file",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "file",
  "application/vnd.ms-powerpoint": "file",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "file",
};

export const kindOf = (mime) => ALLOWED_TYPES[mime];

// Images, video and audio open in the browser; everything else downloads.
export const isInline = (kind) => kind !== "file";

export function cleanFileName(name) {
  const cleaned = name.replace(/[\u0000-\u001f\u007f/\\]/g, "_").trim().slice(0, 180);
  return cleaned || "file";
}
