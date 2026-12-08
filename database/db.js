// MongoDB connection, collections and indexes.
//
// Collections (all ids are strings except message ids, which are numbers so
// read receipts can compare them):
//   users          { _id, name, email, passwordHash, about, avatarColor, emailVerified, tokenVersion, lastSeenAt, createdAt }
//   authTokens     { userId, purpose: 'verify'|'reset', tokenHash, expiresAt, usedAt }
//   conversations  { _id, type: 'direct'|'group', name, description, avatarColor, directKey, createdBy, createdAt, lastMessageId }
//   members        { _id: "<conversationId>:<userId>", conversationId, userId, role, lastReadId, lastDeliveredId, muted, pinned, joinedAt }
//   messages       { _id: <number>, conversationId, senderId, body, replyToId, createdAt, deletedAt, reactions: [{userId, emoji}], attachment }
//   uploads        { _id, conversationId, uploaderId, name, mime, kind, size, width, height, stored, messageId, createdAt }
//   counters       { _id: "messages", seq }
//   attachments.files / attachments.chunks — GridFS, the file contents themselves
import { GridFSBucket, MongoClient } from "mongodb";
import { config } from "../config.js";

export let client;
export let db;
export let files; // GridFS bucket
export const col = {};

export async function connectDB() {
  client = new MongoClient(config.mongoUri, { serverSelectionTimeoutMS: 10_000 });
  await client.connect();
  db = client.db(config.mongoDb);
  for (const name of ["users", "authTokens", "conversations", "members", "messages", "uploads", "counters"]) {
    col[name] = db.collection(name);
  }
  files = new GridFSBucket(db, { bucketName: "attachments" });

  await Promise.all([
    col.users.createIndex({ email: 1 }, { unique: true }),
    col.users.createIndex({ name: 1 }, { collation: { locale: "en", strength: 2 } }),
    col.authTokens.createIndex({ purpose: 1, tokenHash: 1 }),
    // Old tokens delete themselves a day after expiring.
    col.authTokens.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 24 * 60 * 60 }),
    col.conversations.createIndex({ directKey: 1 }, { unique: true, partialFilterExpression: { directKey: { $type: "string" } } }),
    col.members.createIndex({ userId: 1 }),
    col.members.createIndex({ conversationId: 1, role: 1 }),
    col.messages.createIndex({ conversationId: 1, _id: -1 }),
    col.messages.createIndex({ "attachment.id": 1 }, { sparse: true }),
    col.uploads.createIndex({ messageId: 1, createdAt: 1 }),
  ]);
  console.log(`MongoDB ready (database "${config.mongoDb}")`);
  return db;
}

// Increasing message ids, shared by all conversations.
export async function nextMessageId() {
  const doc = await col.counters.findOneAndUpdate(
    { _id: "messages" },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: "after" },
  );
  return doc.seq;
}

export const memberKey = (conversationId, userId) => `${conversationId}:${userId}`;
export const iso = (d) => (d ? new Date(d).toISOString() : null);
export const isDuplicateKey = (err) => err?.code === 11000;
