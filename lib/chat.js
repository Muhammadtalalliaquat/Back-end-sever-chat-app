import { col, iso, memberKey } from "../database/db.js";
import { publicUser } from "./auth.js";
import { HttpError } from "./http.js";
import { signedFileUrl } from "./storage.js";

export const MAX_MESSAGE_LENGTH = 4000;

export async function requireMember(conversationId, userId) {
  const m = await col.members.findOne({ _id: memberKey(conversationId, userId) });
  if (!m) throw new HttpError(404, "Conversation not found");
  return m;
}

export async function memberIds(conversationId) {
  return col.members.distinct("userId", { conversationId });
}

export async function conversationIdsOf(userId) {
  return col.members.distinct("conversationId", { userId });
}

// Every user who shares at least one conversation with userId (for presence).
export async function contactIds(userId) {
  const convIds = await conversationIdsOf(userId);
  if (!convIds.length) return [];
  return col.members.distinct("userId", { conversationId: { $in: convIds }, userId: { $ne: userId } });
}

export function serializeAttachment(a) {
  return {
    id: a.id,
    kind: a.kind,
    name: a.name,
    mime: a.mime,
    size: a.size,
    width: a.width ?? null,
    height: a.height ?? null,
    // Signed, expiring link; the client asks for a fresh one when it runs out.
    url: signedFileUrl(a.id),
  };
}

export async function serializeMessages(docs) {
  if (!docs.length) return [];
  const replyIds = [...new Set(docs.map((d) => d.replyToId).filter(Boolean))];
  const replies = replyIds.length ? await col.messages.find({ _id: { $in: replyIds } }).toArray() : [];
  const replyMap = new Map(replies.map((r) => [r._id, r]));
  return docs.map((d) => {
    const reply = d.replyToId ? replyMap.get(d.replyToId) : null;
    const deleted = !!d.deletedAt;
    return {
      id: d._id,
      conversationId: d.conversationId,
      senderId: d.senderId,
      body: deleted ? "" : d.body,
      createdAt: iso(d.createdAt),
      deletedAt: iso(d.deletedAt),
      attachment: !deleted && d.attachment ? serializeAttachment(d.attachment) : null,
      replyTo: reply
        ? {
            id: reply._id,
            senderId: reply.senderId,
            body: reply.deletedAt ? "" : reply.body.slice(0, 200),
            deleted: !!reply.deletedAt,
            attachment: !reply.deletedAt && reply.attachment ? { kind: reply.attachment.kind, name: reply.attachment.name } : null,
          }
        : null,
      reactions: deleted ? [] : (d.reactions || []).map((r) => ({ userId: r.userId, emoji: r.emoji })),
    };
  });
}

export async function getMessages(conversationId, { before, limit = 50 } = {}) {
  const docs = await col.messages
    .find({ conversationId, ...(before ? { _id: { $lt: before } } : {}) })
    .sort({ _id: -1 })
    .limit(limit)
    .toArray();
  return serializeMessages(docs.reverse());
}

export async function conversationSummary(conversationId, userId) {
  const conv = await col.conversations.findOne({ _id: conversationId });
  if (!conv) throw new HttpError(404, "Conversation not found");
  const memberships = await col.members.find({ conversationId }).toArray();
  const me = memberships.find((m) => m.userId === userId);
  if (!me) throw new HttpError(404, "Conversation not found");
  const users = await col.users.find({ _id: { $in: memberships.map((m) => m.userId) } }).toArray();
  const userMap = new Map(users.map((u) => [u._id, u]));

  const [last] = await col.messages.find({ conversationId }).sort({ _id: -1 }).limit(1).toArray();
  const unreadCount = await col.messages.countDocuments({
    conversationId, _id: { $gt: me.lastReadId }, senderId: { $ne: userId }, deletedAt: null,
  });
  const [lastMessage] = last ? await serializeMessages([last]) : [null];

  const members = memberships
    .filter((m) => userMap.has(m.userId))
    .map((m) => ({
      ...publicUser(userMap.get(m.userId)),
      role: m.role,
      lastReadId: m.lastReadId,
      lastDeliveredId: m.lastDeliveredId,
    }))
    .sort((a, b) => a.role.localeCompare(b.role) || a.name.localeCompare(b.name, "en", { sensitivity: "base" }));

  return {
    id: conv._id,
    type: conv.type,
    name: conv.name ?? null,
    description: conv.description ?? null,
    avatarColor: conv.avatarColor ?? null,
    createdAt: iso(conv.createdAt),
    createdBy: conv.createdBy,
    muted: !!me.muted,
    pinned: !!me.pinned,
    myRole: me.role,
    unreadCount,
    lastMessage,
    members,
  };
}

export async function listConversations(userId) {
  const convIds = await conversationIdsOf(userId);
  const convs = await col.conversations
    .find({ _id: { $in: convIds } }, { projection: { _id: 1 } })
    .sort({ lastMessageId: -1, createdAt: -1 })
    .toArray();
  return Promise.all(convs.map((c) => conversationSummary(c._id, userId)));
}

// Marks everything in the user's conversations as delivered to them.
// Returns the receipts that changed, for broadcasting.
export async function markAllDelivered(userId) {
  const memberships = await col.members.find({ userId }).toArray();
  if (!memberships.length) return [];
  const convs = await col.conversations
    .find({ _id: { $in: memberships.map((m) => m.conversationId) } }, { projection: { lastMessageId: 1 } })
    .toArray();
  const latest = new Map(convs.map((c) => [c._id, c.lastMessageId || 0]));
  const changed = [];
  for (const m of memberships) {
    const max = latest.get(m.conversationId) || 0;
    if (m.lastDeliveredId >= max) continue;
    const res = await col.members.updateOne({ _id: m._id, lastDeliveredId: { $lt: max } }, { $set: { lastDeliveredId: max } });
    if (res.modifiedCount) changed.push({ conversationId: m.conversationId, userId, lastDeliveredId: max, lastReadId: m.lastReadId });
  }
  return changed;
}

export function newMember(conversationId, userId, role = "member") {
  return {
    _id: memberKey(conversationId, userId),
    conversationId,
    userId,
    role,
    lastReadId: 0,
    lastDeliveredId: 0,
    muted: false,
    pinned: false,
    joinedAt: new Date(),
  };
}
