import crypto from "node:crypto";
import express from "express";
import Joi from "joi";
import bcrypt from "bcrypt";
import { col, isDuplicateKey } from "../database/db.js";
import { config } from "../config.js";
import { asyncRoute, HttpError, rateLimit, validate } from "../lib/http.js";
import { randomColor, requireAuth, selfUser, sha256, signToken } from "../lib/auth.js";
import { resetEmail, sendMail, verificationEmail } from "../lib/mailer.js";
import { disconnectUser } from "../lib/realtime.js";

const router = express.Router();
const strict = rateLimit({ limit: 10, windowMs: 60_000 });

const email = Joi.string().trim().lowercase().email().max(254).required();
const password = Joi.string().min(8).max(128).required();
const TOKEN_TTL_MS = 30 * 60_000;

const registerSchema = Joi.object({ name: Joi.string().trim().min(2).max(40).required(), email, password });
const loginSchema = Joi.object({ email, password: Joi.string().max(128).required() });

async function issueToken(userId, purpose, secret) {
  // Only the newest token of each purpose stays valid.
  await col.authTokens.updateMany({ userId, purpose, usedAt: null }, { $set: { usedAt: new Date() } });
  await col.authTokens.insertOne({
    userId,
    purpose,
    tokenHash: sha256(secret),
    expiresAt: new Date(Date.now() + TOKEN_TTL_MS),
    usedAt: null,
    createdAt: new Date(),
  });
}

// Finds a valid token and marks it used in one step, so it works only once.
async function consumeToken(purpose, secret) {
  return col.authTokens.findOneAndUpdate(
    { purpose, tokenHash: sha256(secret), usedAt: null, expiresAt: { $gt: new Date() } },
    { $set: { usedAt: new Date() } },
  );
}

async function sendVerification(user) {
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
  await issueToken(user._id, "verify", `${user._id}:${code}`);
  await sendMail({ to: user.email, ...verificationEmail(user.name, code) });
}

router.post(
  "/register",
  strict,
  asyncRoute(async (req, res) => {
    const value = validate(registerSchema, req.body);
    const user = {
      _id: crypto.randomUUID(),
      name: value.name,
      email: value.email,
      passwordHash: await bcrypt.hash(value.password, 12),
      about: "Hey there, I am on Murmur.",
      avatarColor: randomColor(),
      emailVerified: false,
      tokenVersion: 0,
      lastSeenAt: null,
      createdAt: new Date(),
    };
    try {
      await col.users.insertOne(user);
    } catch (err) {
      if (isDuplicateKey(err)) throw new HttpError(409, "An account with this email already exists.");
      throw err;
    }
    await sendVerification(user);
    res.status(201).json({ user: selfUser(user), token: signToken(user) });
  }),
);

router.post(
  "/login",
  strict,
  asyncRoute(async (req, res) => {
    const value = validate(loginSchema, req.body);
    const user = await col.users.findOne({ email: value.email });
    // Same message for unknown email and wrong password, so accounts can't be probed.
    const ok = user && (await bcrypt.compare(value.password, user.passwordHash));
    if (!ok) throw new HttpError(401, "Incorrect email or password.");
    res.json({ user: selfUser(user), token: signToken(user) });
  }),
);

router.get("/me", requireAuth, (req, res) => res.json({ user: selfUser(req.user) }));

router.post(
  "/verify-email",
  requireAuth,
  strict,
  asyncRoute(async (req, res) => {
    const { code } = validate(Joi.object({ code: Joi.string().trim().pattern(/^\d{6}$/).required() }), req.body);
    if (req.user.emailVerified) return res.json({ user: selfUser(req.user) });
    const token = await consumeToken("verify", `${req.user._id}:${code}`);
    if (!token) throw new HttpError(400, "That code is wrong or has expired.");
    await col.users.updateOne({ _id: req.user._id }, { $set: { emailVerified: true } });
    res.json({ user: selfUser({ ...req.user, emailVerified: true }) });
  }),
);

router.post(
  "/resend-verification",
  requireAuth,
  strict,
  asyncRoute(async (req, res) => {
    if (!req.user.emailVerified) await sendVerification(req.user);
    res.json({ ok: true });
  }),
);

router.post(
  "/forgot-password",
  strict,
  asyncRoute(async (req, res) => {
    const value = validate(Joi.object({ email }), req.body);
    const user = await col.users.findOne({ email: value.email });
    if (user) {
      const secret = crypto.randomBytes(32).toString("base64url");
      await issueToken(user._id, "reset", secret);
      const link = `${config.clientUrl}/reset-password?token=${secret}`;
      await sendMail({ to: user.email, ...resetEmail(user.name, link) });
    }
    // Always the same answer, whether or not the email is registered.
    res.json({ ok: true });
  }),
);

router.post(
  "/reset-password",
  strict,
  asyncRoute(async (req, res) => {
    const value = validate(Joi.object({ token: Joi.string().max(200).required(), password }), req.body);
    const token = await consumeToken("reset", value.token);
    if (!token) throw new HttpError(400, "This reset link is invalid or has expired. Request a new one.");
    // Bumping tokenVersion signs the user out everywhere.
    await col.users.updateOne(
      { _id: token.userId },
      { $set: { passwordHash: await bcrypt.hash(value.password, 12) }, $inc: { tokenVersion: 1 } },
    );
    disconnectUser(token.userId);
    res.json({ ok: true });
  }),
);

export default router;
