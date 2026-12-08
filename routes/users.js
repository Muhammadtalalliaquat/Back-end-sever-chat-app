import express from "express";
import Joi from "joi";
import bcrypt from "bcrypt";
import { col } from "../database/db.js";
import { asyncRoute, HttpError, validate } from "../lib/http.js";
import { publicUser, selfUser, signToken } from "../lib/auth.js";
import { contactIds } from "../lib/chat.js";
import { disconnectUser, emitToUsers, isOnline } from "../lib/realtime.js";

const router = express.Router();

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// People you can start a chat with.
router.get(
  "/",
  asyncRoute(async (req, res) => {
    const search = String(req.query.search || "").trim().slice(0, 60);
    const match = { _id: { $ne: req.user._id } };
    if (search) {
      const re = new RegExp(escapeRegex(search), "i");
      match.$or = [{ name: re }, { email: re }];
    }
    const users = await col.users
      .find(match)
      .collation({ locale: "en", strength: 2 })
      .sort({ name: 1 })
      .limit(50)
      .toArray();
    res.json({ users: users.map((u) => ({ ...publicUser(u), online: isOnline(u._id) })) });
  }),
);

router.patch(
  "/me",
  asyncRoute(async (req, res) => {
    const value = validate(
      Joi.object({ name: Joi.string().trim().min(2).max(40), about: Joi.string().trim().max(140).allow("") }).min(1),
      req.body,
    );
    await col.users.updateOne({ _id: req.user._id }, { $set: value });
    const next = { ...req.user, ...value };
    emitToUsers(await contactIds(req.user._id), "user:updated", publicUser(next));
    res.json({ user: selfUser(next) });
  }),
);

router.post(
  "/me/password",
  asyncRoute(async (req, res) => {
    const value = validate(
      Joi.object({ currentPassword: Joi.string().max(128).required(), newPassword: Joi.string().min(8).max(128).required() }),
      req.body,
    );
    if (!(await bcrypt.compare(value.currentPassword, req.user.passwordHash))) throw new HttpError(400, "Current password is incorrect.");
    const user = await col.users.findOneAndUpdate(
      { _id: req.user._id },
      { $set: { passwordHash: await bcrypt.hash(value.newPassword, 12) }, $inc: { tokenVersion: 1 } },
      { returnDocument: "after" },
    );
    disconnectUser(req.user._id);
    res.json({ user: selfUser(user), token: signToken(user) });
  }),
);

export default router;
