import crypto from "node:crypto";
import express from "express";
import Joi from "joi";
import { col, isDuplicateKey, memberKey } from "../database/db.js";
import { asyncRoute, HttpError, rateLimit, validate } from "../lib/http.js";
import { randomColor } from "../lib/auth.js";
import {
  conversationSummary, getMessages, listConversations, memberIds, newMember, requireMember, serializeAttachment,
} from "../lib/chat.js";
import { cleanFileName, kindOf, MAX_FILE_SIZE } from "../lib/files.js";
import { emitToUsers, joinConversation, leaveConversation } from "../lib/realtime.js";

const router = express.Router();
const id = Joi.string().guid({ version: "uuidv4" });
const uploadLimit = rateLimit({ limit: 30, windowMs: 60_000 });

async function announce(conversationId, userIds) {
  joinConversation(userIds, conversationId);
  for (const uid of userIds) emitToUsers([uid], "conversation:upsert", await conversationSummary(conversationId, uid));
}

router.get(
  "/",
  asyncRoute(async (req, res) => res.json({ conversations: await listConversations(req.user._id) })),
);

// Opens (or creates) the one-to-one chat with another user.
router.post(
  "/direct",
  asyncRoute(async (req, res) => {
    const me = req.user._id;
    const { userId } = validate(Joi.object({ userId: id.required() }), req.body);
    if (userId === me) throw new HttpError(400, "You can't start a chat with yourself.");
    if (!(await col.users.findOne({ _id: userId }, { projection: { _id: 1 } }))) throw new HttpError(404, "User not found");

    const directKey = [me, userId].sort().join(":");
    let conv = await col.conversations.findOne({ directKey });
    if (!conv) {
      const fresh = { _id: crypto.randomUUID(), type: "direct", directKey, createdBy: me, createdAt: new Date(), lastMessageId: 0 };
      try {
        // The unique directKey index makes a double-click race safe.
        await col.conversations.insertOne(fresh);
        await col.members.insertMany([newMember(fresh._id, me), newMember(fresh._id, userId)]);
        await announce(fresh._id, [me, userId]);
      } catch (err) {
        if (!isDuplicateKey(err)) throw err;
      }
      conv = await col.conversations.findOne({ directKey });
    }
    res.json({ conversation: await conversationSummary(conv._id, me) });
  }),
);

router.post(
  "/group",
  asyncRoute(async (req, res) => {
    const me = req.user._id;
    const value = validate(
      Joi.object({
        name: Joi.string().trim().min(1).max(60).required(),
        description: Joi.string().trim().max(300).allow(""),
        memberIds: Joi.array().items(id).min(1).max(255).unique().required(),
      }),
      req.body,
    );
    const ids = value.memberIds.filter((m) => m !== me);
    const found = ids.length ? await col.users.countDocuments({ _id: { $in: ids } }) : 0;
    if (!ids.length || found !== ids.length) throw new HttpError(400, "Pick at least one valid member.");

    const cid = crypto.randomUUID();
    await col.conversations.insertOne({
      _id: cid, type: "group", name: value.name, description: value.description || "",
      avatarColor: randomColor(), createdBy: me, createdAt: new Date(), lastMessageId: 0,
    });
    await col.members.insertMany([newMember(cid, me, "admin"), ...ids.map((uid) => newMember(cid, uid))]);
    await announce(cid, [me, ...ids]);
    res.status(201).json({ conversation: await conversationSummary(cid, me) });
  }),
);

router.get(
  "/:id",
  asyncRoute(async (req, res) => {
    await requireMember(req.params.id, req.user._id);
    res.json({ conversation: await conversationSummary(req.params.id, req.user._id) });
  }),
);

router.get(
  "/:id/messages",
  asyncRoute(async (req, res) => {
    await requireMember(req.params.id, req.user._id);
    const before = Number(req.query.before) || undefined;
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    res.json({ messages: await getMessages(req.params.id, { before, limit }) });
  }),
);

// Per-user preferences: mute and pin.
router.patch(
  "/:id/me",
  asyncRoute(async (req, res) => {
    await requireMember(req.params.id, req.user._id);
    const value = validate(Joi.object({ muted: Joi.boolean(), pinned: Joi.boolean() }).min(1), req.body);
    await col.members.updateOne({ _id: memberKey(req.params.id, req.user._id) }, { $set: value });
    const summary = await conversationSummary(req.params.id, req.user._id);
    emitToUsers([req.user._id], "conversation:upsert", summary);
    res.json({ conversation: summary });
  }),
);

router.post(
  "/:id/members",
  asyncRoute(async (req, res) => {
    const me = await requireMember(req.params.id, req.user._id);
    const conv = await col.conversations.findOne({ _id: req.params.id });
    if (conv.type !== "group" || me.role !== "admin") throw new HttpError(403, "Only group admins can add members.");
    const { userIds } = validate(Joi.object({ userIds: Joi.array().items(id).min(1).max(50).unique().required() }), req.body);
    const existing = new Set(await memberIds(req.params.id));
    const real = await col.users.distinct("_id", { _id: { $in: userIds.filter((u) => !existing.has(u)) } });
    if (real.length) {
      await col.members.insertMany(real.map((uid) => newMember(req.params.id, uid)), { ordered: false }).catch((err) => {
        if (!isDuplicateKey(err) && !err?.writeErrors?.every?.((e) => e.code === 11000)) throw err;
      });
    }
    await announce(req.params.id, [...existing, ...real]);
    res.json({ conversation: await conversationSummary(req.params.id, req.user._id) });
  }),
);

// Leave a group (or remove someone, if you are an admin).
router.delete(
  "/:id/members/:userId",
  asyncRoute(async (req, res) => {
    const me = await requireMember(req.params.id, req.user._id);
    const conv = await col.conversations.findOne({ _id: req.params.id });
    if (conv.type !== "group") throw new HttpError(400, "You can only leave groups.");
    const target = req.params.userId;
    if (target !== req.user._id && me.role !== "admin") throw new HttpError(403, "Only group admins can remove members.");
    await requireMember(req.params.id, target);
    await col.members.deleteOne({ _id: memberKey(req.params.id, target) });

    const remaining = await memberIds(req.params.id);
    if (!remaining.length) {
      await col.conversations.deleteOne({ _id: req.params.id });
    } else if (!(await col.members.findOne({ conversationId: req.params.id, role: "admin" }))) {
      // Never leave a group without an admin.
      await col.members.updateOne({ _id: memberKey(req.params.id, remaining[0]) }, { $set: { role: "admin" } });
    }
    leaveConversation([target], req.params.id);
    emitToUsers([target], "conversation:removed", { conversationId: req.params.id });
    if (remaining.length) await announce(req.params.id, remaining);
    res.json({ ok: true });
  }),
);

// ---------- attachments ----------

const fileSchema = Joi.object({
  name: Joi.string().trim().min(1).max(255).required(),
  mime: Joi.string().max(120).required(),
  size: Joi.number().integer().min(1).required(),
  width: Joi.number().integer().min(1).max(20000),
  height: Joi.number().integer().min(1).max(20000),
});

// Step 1 of sending a file: reserve it. Step 2: PUT the bytes to the returned
// upload URL. Step 3: `message:send` with the attachment id.
router.post(
  "/:id/attachments",
  uploadLimit,
  asyncRoute(async (req, res) => {
    await requireMember(req.params.id, req.user._id);
    const v = validate(fileSchema, req.body);
    const kind = kindOf(v.mime);
    if (!kind) throw new HttpError(415, "This file type can't be shared.");
    if (v.size > MAX_FILE_SIZE) throw new HttpError(413, `Files can be up to ${MAX_FILE_SIZE / 1024 / 1024} MB.`);

    const visual = kind === "image" || kind === "video";
    const upload = {
      _id: crypto.randomUUID(),
      conversationId: req.params.id,
      uploaderId: req.user._id,
      name: cleanFileName(v.name),
      mime: v.mime,
      kind,
      size: v.size,
      width: visual ? v.width ?? null : null,
      height: visual ? v.height ?? null : null,
      stored: false,
      messageId: null,
      createdAt: new Date(),
    };
    await col.uploads.insertOne(upload);
    res.status(201).json({
      attachmentId: upload._id,
      upload: { url: `/api/files/${upload._id}`, method: "PUT", headers: { "Content-Type": v.mime } },
    });
  }),
);

// A fresh download link, for when the one sent with the message has expired.
router.get(
  "/:id/attachments/:attachmentId",
  asyncRoute(async (req, res) => {
    await requireMember(req.params.id, req.user._id);
    const msg = await col.messages.findOne({
      conversationId: req.params.id, "attachment.id": req.params.attachmentId, deletedAt: null,
    });
    if (!msg) throw new HttpError(404, "File not found");
    res.json({ attachment: serializeAttachment(msg.attachment) });
  }),
);

export default router;
