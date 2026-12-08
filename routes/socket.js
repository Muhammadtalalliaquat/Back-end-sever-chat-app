import Joi from "joi";
import { Server } from "socket.io";
import { corsOrigin } from "../config.js";
import { col, memberKey, nextMessageId } from "../database/db.js";
import { userFromToken } from "../lib/auth.js";
import { HttpError } from "../lib/http.js";
import { removeFile } from "../lib/storage.js";
import {
  contactIds, conversationIdsOf, markAllDelivered, MAX_MESSAGE_LENGTH, requireMember, serializeMessages,
} from "../lib/chat.js";
import {
  addSocket, convRoom, emitToUsers, isOnline, onlineIds, removeSocket, setIo, userRoom,
} from "../lib/realtime.js";

const schemas = {
  send: Joi.object({
    conversationId: Joi.string().guid().required(),
    body: Joi.string().trim().max(MAX_MESSAGE_LENGTH).allow("").default(""),
    attachmentId: Joi.string().guid().allow(null),
    replyToId: Joi.number().integer().positive().allow(null),
    clientId: Joi.string().max(64),
  }).custom((v, helpers) => (v.body || v.attachmentId ? v : helpers.message("Write a message or attach a file."))),
  messageId: Joi.object({ messageId: Joi.number().integer().positive().required() }),
  react: Joi.object({ messageId: Joi.number().integer().positive().required(), emoji: Joi.string().max(16).allow(null).required() }),
  read: Joi.object({ conversationId: Joi.string().guid().required(), messageId: Joi.number().integer().min(0).required() }),
  typing: Joi.object({ conversationId: Joi.string().guid().required(), isTyping: Joi.boolean().required() }),
};

function parse(schema, data) {
  const { error, value } = schema.validate(data ?? {}, { stripUnknown: true });
  if (error) throw new HttpError(400, error.details[0].message.replace(/"/g, ""));
  return value;
}

async function receiptFor(conversationId, userId) {
  const m = await col.members.findOne({ _id: memberKey(conversationId, userId) });
  return { conversationId, userId, lastReadId: m?.lastReadId || 0, lastDeliveredId: m?.lastDeliveredId || 0 };
}

// Ties an uploaded file to a new message. Only the uploader's own, finished,
// unsent upload for this conversation qualifies, and only once.
async function claimUpload(attachmentId, conversationId, userId, messageId) {
  const upload = await col.uploads.findOneAndUpdate(
    { _id: attachmentId, uploaderId: userId, conversationId, stored: true, messageId: null },
    { $set: { messageId } },
    { returnDocument: "after" },
  );
  if (upload) return upload;
  const found = await col.uploads.findOne({ _id: attachmentId });
  if (!found || found.uploaderId !== userId || found.conversationId !== conversationId) throw new HttpError(404, "File not found");
  if (found.messageId) throw new HttpError(409, "This file was already sent.");
  throw new HttpError(400, "The file didn't finish uploading. Try again.");
}

export default function setupSocket(httpServer) {
  const io = new Server(httpServer, { cors: { origin: corsOrigin, credentials: true } });
  setIo(io);

  // Every socket must carry a valid JWT; the user id always comes from it,
  // never from event payloads.
  io.use(async (socket, next) => {
    try {
      socket.data.user = await userFromToken(socket.handshake.auth?.token);
      // Loaded here so the connection handler can join rooms synchronously,
      // before the client can emit anything.
      socket.data.conversationIds = await conversationIdsOf(socket.data.user._id);
      next();
    } catch (err) {
      next(new Error(err.message || "Unauthorized"));
    }
  });

  // Everything in this handler before the final async block runs synchronously,
  // so rooms and listeners exist before the client's first event arrives.
  io.on("connection", (socket) => {
    const meId = socket.data.user._id;
    const sendTimes = [];
    socket.join(userRoom(meId));
    for (const id of socket.data.conversationIds) socket.join(convRoom(id));
    const cameOnline = addSocket(meId);

    // Registers an event whose handler may throw; errors go back through the ack.
    const on = (event, handler) =>
      socket.on(event, async (data, ack) => {
        const reply = typeof ack === "function" ? ack : () => {};
        try {
          reply({ ok: true, ...(await handler(data)) });
        } catch (err) {
          if (!(err instanceof HttpError)) console.error(`[socket ${event}]`, err);
          reply({ ok: false, error: err instanceof HttpError ? err.message : "Something went wrong" });
        }
      });

    on("presence:get", async () => ({ online: onlineIds(await contactIds(meId)) }));

    on("message:send", async (data) => {
      const now = Date.now();
      while (sendTimes.length && sendTimes[0] < now - 5000) sendTimes.shift();
      if (sendTimes.push(now) > 20) throw new HttpError(429, "You're sending messages too fast.");

      const v = parse(schemas.send, data);
      await requireMember(v.conversationId, meId);
      if (v.replyToId) {
        const target = await col.messages.findOne({ _id: v.replyToId, conversationId: v.conversationId }, { projection: { _id: 1 } });
        if (!target) throw new HttpError(400, "The message you replied to no longer exists.");
      }
      const id = await nextMessageId();
      const upload = v.attachmentId ? await claimUpload(v.attachmentId, v.conversationId, meId, id) : null;

      // Saved before anyone is told about it.
      const doc = {
        _id: id,
        conversationId: v.conversationId,
        senderId: meId,
        body: v.body,
        replyToId: v.replyToId || null,
        createdAt: new Date(),
        deletedAt: null,
        reactions: [],
        attachment: upload
          ? { id: upload._id, kind: upload.kind, name: upload.name, mime: upload.mime, size: upload.size, width: upload.width, height: upload.height }
          : null,
      };
      try {
        await col.messages.insertOne(doc);
      } catch (err) {
        if (upload) await col.uploads.updateOne({ _id: upload._id }, { $set: { messageId: null } });
        throw err;
      }
      await col.conversations.updateOne({ _id: v.conversationId }, { $max: { lastMessageId: id } });
      await col.members.updateOne({ _id: memberKey(v.conversationId, meId) }, { $max: { lastReadId: id, lastDeliveredId: id } });

      const [message] = await serializeMessages([doc]);
      io.to(convRoom(v.conversationId)).emit("message:new", { message, clientId: v.clientId });

      // Members who are online receive it right away.
      const others = await col.members.find({ conversationId: v.conversationId, userId: { $ne: meId } }).toArray();
      for (const m of others.filter((o) => isOnline(o.userId))) {
        await col.members.updateOne({ _id: m._id }, { $max: { lastDeliveredId: id } });
        io.to(convRoom(v.conversationId)).emit("receipt", await receiptFor(v.conversationId, m.userId));
      }
      return { message, clientId: v.clientId };
    });

    on("message:delete", async (data) => {
      const { messageId } = parse(schemas.messageId, data);
      const msg = await col.messages.findOne({ _id: messageId });
      if (!msg) throw new HttpError(404, "Message not found");
      await requireMember(msg.conversationId, meId);
      if (msg.senderId !== meId) throw new HttpError(403, "You can only delete your own messages.");
      if (!msg.deletedAt) {
        await col.messages.updateOne(
          { _id: messageId },
          { $set: { body: "", deletedAt: new Date(), reactions: [], attachment: null } },
        );
        // Deleting a message deletes its file too.
        if (msg.attachment) {
          await col.uploads.deleteOne({ _id: msg.attachment.id });
          removeFile(msg.attachment.id).catch((err) => console.error("[file delete]", msg.attachment.id, err.message));
        }
      }
      const [message] = await serializeMessages([await col.messages.findOne({ _id: messageId })]);
      io.to(convRoom(msg.conversationId)).emit("message:updated", { message });
      return {};
    });

    on("message:react", async (data) => {
      const { messageId, emoji } = parse(schemas.react, data);
      const msg = await col.messages.findOne({ _id: messageId });
      if (!msg || msg.deletedAt) throw new HttpError(404, "Message not found");
      await requireMember(msg.conversationId, meId);
      // One reaction per person: drop the old one, then add the new one.
      await col.messages.updateOne({ _id: messageId }, { $pull: { reactions: { userId: meId } } });
      if (emoji) await col.messages.updateOne({ _id: messageId }, { $push: { reactions: { userId: meId, emoji } } });
      const [message] = await serializeMessages([await col.messages.findOne({ _id: messageId })]);
      io.to(convRoom(msg.conversationId)).emit("message:updated", { message });
      return {};
    });

    on("conversation:read", async (data) => {
      const { conversationId, messageId } = parse(schemas.read, data);
      await requireMember(conversationId, meId);
      const conv = await col.conversations.findOne({ _id: conversationId }, { projection: { lastMessageId: 1 } });
      const upTo = Math.min(messageId, conv?.lastMessageId || 0);
      const res = await col.members.updateOne(
        { _id: memberKey(conversationId, meId), lastReadId: { $lt: upTo } },
        { $set: { lastReadId: upTo }, $max: { lastDeliveredId: upTo } },
      );
      if (res.modifiedCount) io.to(convRoom(conversationId)).emit("receipt", await receiptFor(conversationId, meId));
      return {};
    });

    on("typing", async (data) => {
      const { conversationId, isTyping } = parse(schemas.typing, data);
      // Socket rooms reflect membership, so only members can broadcast.
      if (!socket.rooms.has(convRoom(conversationId))) throw new HttpError(404, "Conversation not found");
      socket.to(convRoom(conversationId)).emit("typing", { conversationId, userId: meId, isTyping });
      return {};
    });

    socket.on("disconnect", async () => {
      if (!removeSocket(meId)) return;
      try {
        const lastSeenAt = new Date();
        await col.users.updateOne({ _id: meId }, { $set: { lastSeenAt } });
        emitToUsers(await contactIds(meId), "presence", { userId: meId, online: false, lastSeenAt: lastSeenAt.toISOString() });
      } catch (err) {
        console.error("[socket disconnect]", err);
      }
    });

    (async () => {
      if (cameOnline) emitToUsers(await contactIds(meId), "presence", { userId: meId, online: true });
      // Anything sent while this user was offline is now delivered.
      for (const r of await markAllDelivered(meId)) io.to(convRoom(r.conversationId)).emit("receipt", r);
    })().catch((err) => console.error("[socket connect]", err));
  });

  return io;
}
