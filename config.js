import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

// Resolve .env and relative paths from this folder, so the server can be
// started from any working directory.
const ROOT = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(ROOT, ".env") });

const required = (name) => {
  const value = process.env[name]?.trim();
  if (!value) {
    console.error(`Missing required environment variable ${name}. Add it to .env.`);
    process.exit(1);
  }
  return value;
};

const clientUrls = (process.env.CLIENT_URL || "http://localhost:3000")
  .split(",")
  .map((u) => u.trim().replace(/\/+$/, ""))
  .filter(Boolean);

export const config = {
  port: Number(process.env.PORT?.trim()) || 4000,
  // MongoDB (e.g. a free Atlas cluster) holds all data, files included.
  mongoUri: required("MONGODB_URI"),
  mongoDb: process.env.MONGODB_DB?.trim() || "murmur",
  jwtSecret: required("AUTH_SECRET"),
  jwtExpiresIn: "7d",
  clientUrls,
  // First client URL is the one used in emailed links.
  clientUrl: clientUrls[0],
  mail: {
    user: process.env.SENDER_EMAIL?.trim() || "",
    pass: process.env.SENDER_PASSWORD?.trim() || "",
  },
  isProd: process.env.NODE_ENV === "production",
};

const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\]):\d+$/;

// CORS origin check shared by Express and Socket.IO. CLIENT_URL origins are
// always allowed; outside production any localhost port is too, because
// `next dev` moves to 3001, 3002... when 3000 is busy.
export function corsOrigin(origin, callback) {
  const ok =
    !origin ||
    config.clientUrls.includes(origin) ||
    (!config.isProd && LOCAL_ORIGIN.test(origin));
  callback(null, ok);
}
