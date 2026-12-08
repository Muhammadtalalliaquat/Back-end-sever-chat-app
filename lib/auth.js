import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { config } from "../config.js";
import { col, iso } from "../database/db.js";
import { HttpError } from "./http.js";

export const AVATAR_COLORS = ["#4F46E5", "#0E7490", "#BE185D", "#7C3AED", "#B45309", "#15803D", "#334155", "#9D174D"];
export const randomColor = () => AVATAR_COLORS[crypto.randomInt(AVATAR_COLORS.length)];

export const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");

export function signToken(user) {
  return jwt.sign({ sub: user._id, tv: user.tokenVersion }, config.jwtSecret, { expiresIn: config.jwtExpiresIn });
}

// Resolves a JWT to a user, rejecting tokens revoked by a password change.
export async function userFromToken(token) {
  if (!token) throw new HttpError(401, "Not signed in");
  let payload;
  try {
    payload = jwt.verify(token, config.jwtSecret);
  } catch {
    throw new HttpError(401, "Session expired. Please sign in again.");
  }
  const user = await col.users.findOne({ _id: payload.sub });
  if (!user || user.tokenVersion !== payload.tv) throw new HttpError(401, "Session expired. Please sign in again.");
  return user;
}

export async function requireAuth(req, res, next) {
  try {
    const header = req.headers.authorization || "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : null;
    req.user = await userFromToken(token);
    next();
  } catch (err) {
    next(err);
  }
}

export function publicUser(u) {
  return {
    id: u._id,
    name: u.name,
    about: u.about,
    avatarColor: u.avatarColor,
    lastSeenAt: iso(u.lastSeenAt),
  };
}

export function selfUser(u) {
  return { ...publicUser(u), email: u.email, emailVerified: !!u.emailVerified, createdAt: iso(u.createdAt) };
}
