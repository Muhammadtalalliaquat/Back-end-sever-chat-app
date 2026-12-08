// End-to-end tests: starts the real server on a spare port with a throwaway
// database, then drives it over HTTP and Socket.IO. Run with `npm test`.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { io as connect } from "socket.io-client";
import { dropTestDb, testDbName } from "./testdb.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DB = testDbName();
const PORT = 4100 + Math.floor(Math.random() * 800);
const BASE = `http://localhost:${PORT}`;
let server;
let logs = "";
const sockets = [];

async function api(method, url, body, token) {
  const res = await fetch(BASE + url, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

function socketFor(token) {
  return new Promise((resolve, reject) => {
    const s = connect(BASE, { auth: { token }, transports: ["websocket"], reconnection: false, forceNew: true });
    sockets.push(s);
    s.once("connect", () => resolve(s));
    s.once("connect_error", reject);
  });
}

const emit = (s, event, data) => new Promise((resolve) => s.emit(event, data, resolve));
const waitFor = (s, event, pred = () => true, ms = 2000) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => { s.off(event, h); reject(new Error(`timed out waiting for ${event}`)); }, ms);
    const h = (p) => { if (pred(p)) { clearTimeout(t); s.off(event, h); resolve(p); } };
    s.on(event, h);
  });
const never = (s, event, pred = () => true, ms = 400) =>
  new Promise((resolve, reject) => {
    const h = (p) => { if (pred(p)) reject(new Error(`unexpected ${event}`)); };
    s.on(event, h);
    setTimeout(() => { s.off(event, h); resolve(); }, ms);
  });

async function register(name, email, password = "password123") {
  const r = await api("POST", "/api/auth/register", { name, email, password });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
}

before(async () => {
  server = spawn(process.execPath, ["index.js"], {
    cwd: root,
    env: {
      ...process.env, PORT: String(PORT), MONGODB_DB: DB, AUTH_SECRET: "test-secret",
      CLIENT_URL: "http://localhost:3000", SENDER_EMAIL: "", SENDER_PASSWORD: "", NODE_ENV: "test",
    },
  });
  server.stdout.on("data", (d) => (logs += d));
  server.stderr.on("data", (d) => (logs += d));
  for (let i = 0; i < 200; i++) {
    try { if ((await fetch(`${BASE}/api/health`)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not start:\n" + logs);
});

after(async () => {
  sockets.forEach((s) => s.close());
  server?.kill();
  await dropTestDb(DB);
});

let A, B, C, direct;

test("register and login validate input and never leak password hashes", async () => {
  A = await register("Alice Test", "alice@example.com");
  B = await register("Bob Test", "bob@example.com");
  C = await register("Carol Test", "carol@example.com");
  assert.equal(A.user.passwordHash, undefined);
  assert.equal(A.user.emailVerified, false);
  assert.equal((await api("POST", "/api/auth/register", { name: "Dup", email: "ALICE@example.com", password: "password123" })).status, 409);
  assert.equal((await api("POST", "/api/auth/register", { name: "Short", email: "s@example.com", password: "123" })).status, 400);
  assert.equal((await api("POST", "/api/auth/login", { email: "alice@example.com", password: "wrong-pass" })).status, 401);
  assert.equal((await api("POST", "/api/auth/login", { email: "nobody@example.com", password: "password123" })).status, 401);
  const ok = await api("POST", "/api/auth/login", { email: "alice@example.com", password: "password123" });
  assert.equal(ok.status, 200);
  assert.ok(ok.body.token);
});

test("email verification uses the emailed 6-digit code", async () => {
  assert.equal((await api("POST", "/api/auth/verify-email", { code: "000000" }, A.token)).status, 400);
  const code = [...logs.matchAll(/to=alice@example.com[\s\S]*?code is (\d{6})/g)].pop()[1];
  const r = await api("POST", "/api/auth/verify-email", { code }, A.token);
  assert.equal(r.status, 200);
  assert.equal(r.body.user.emailVerified, true);
});

test("password reset: same answer for unknown emails, token works once, old sessions revoked", async () => {
  const unknown = await api("POST", "/api/auth/forgot-password", { email: "ghost@example.com" });
  const known = await api("POST", "/api/auth/forgot-password", { email: "carol@example.com" });
  assert.deepEqual(unknown, known);
  assert.equal(known.body.token, undefined);
  const token = [...logs.matchAll(/reset-password\?token=([\w-]+)/g)].pop()[1];
  assert.equal((await api("POST", "/api/auth/reset-password", { token, password: "newpassword1" })).status, 200);
  assert.equal((await api("POST", "/api/auth/reset-password", { token, password: "another-pass1" })).status, 400);
  assert.equal((await api("GET", "/api/auth/me", null, C.token)).status, 401);
  const login = await api("POST", "/api/auth/login", { email: "carol@example.com", password: "newpassword1" });
  assert.equal(login.status, 200);
  C = login.body;
});

test("sockets without a valid token are refused", async () => {
  await assert.rejects(socketFor(undefined));
  await assert.rejects(socketFor("not-a-jwt"));
});

test("direct messages reach only members, with delivered and seen receipts", async () => {
  const r = await api("POST", "/api/conversations/direct", { userId: B.user.id }, A.token);
  assert.equal(r.status, 200);
  direct = r.body.conversation;
  const again = await api("POST", "/api/conversations/direct", { userId: A.user.id }, B.token);
  assert.equal(again.body.conversation.id, direct.id, "same chat from both sides");

  const [sa, sb, sc] = await Promise.all([socketFor(A.token), socketFor(B.token), socketFor(C.token)]);
  const bGets = waitFor(sb, "message:new");
  const delivered = waitFor(sa, "receipt", (p) => p.userId === B.user.id && p.lastDeliveredId > 0);
  const cSilent = never(sc, "message:new");
  const ack = await emit(sa, "message:send", { conversationId: direct.id, body: "  hello bob  ", clientId: "c1" });
  assert.equal(ack.ok, true);
  assert.equal(ack.message.body, "hello bob");
  assert.equal(ack.message.senderId, A.user.id);
  assert.equal((await bGets).message.id, ack.message.id);
  assert.equal((await delivered).lastDeliveredId, ack.message.id);
  await cSilent;

  const seen = waitFor(sa, "receipt", (p) => p.userId === B.user.id && p.lastReadId === ack.message.id);
  assert.equal((await emit(sb, "conversation:read", { conversationId: direct.id, messageId: ack.message.id })).ok, true);
  await seen;

  // Outsiders can't read, send, or type into the chat.
  assert.equal((await api("GET", `/api/conversations/${direct.id}/messages`, null, C.token)).status, 404);
  assert.equal((await emit(sc, "message:send", { conversationId: direct.id, body: "sneaky" })).ok, false);
  assert.equal((await emit(sc, "typing", { conversationId: direct.id, isTyping: true })).ok, false);
  assert.equal((await emit(sa, "message:send", { conversationId: direct.id, body: "   " })).ok, false);

  const history = await api("GET", `/api/conversations/${direct.id}/messages`, null, B.token);
  assert.deepEqual(history.body.messages.map((m) => m.body), ["hello bob"]);
});

test("replies, reactions, typing and delete", async () => {
  const [sa, sb] = await Promise.all([socketFor(A.token), socketFor(B.token)]);
  const first = await emit(sa, "message:send", { conversationId: direct.id, body: "question?" });
  const reply = await emit(sb, "message:send", { conversationId: direct.id, body: "answer", replyToId: first.message.id });
  assert.equal(reply.message.replyTo.body, "question?");

  const typing = waitFor(sb, "typing", (p) => p.userId === A.user.id && p.isTyping);
  await emit(sa, "typing", { conversationId: direct.id, isTyping: true });
  await typing;

  const reacted = waitFor(sa, "message:updated", (p) => p.message.reactions.length === 1);
  assert.equal((await emit(sb, "message:react", { messageId: first.message.id, emoji: "👍" })).ok, true);
  assert.deepEqual((await reacted).message.reactions, [{ userId: B.user.id, emoji: "👍" }]);

  assert.equal((await emit(sb, "message:delete", { messageId: first.message.id })).ok, false, "can't delete others' messages");
  const deleted = waitFor(sb, "message:updated", (p) => p.message.id === first.message.id && p.message.deletedAt);
  assert.equal((await emit(sa, "message:delete", { messageId: first.message.id })).ok, true);
  const d = await deleted;
  assert.equal(d.message.body, "");

  // Replying marks everything before it read for Bob; Alice still has Bob's answer unread.
  const unread = async (who) =>
    (await api("GET", "/api/conversations", null, who.token)).body.conversations.find((c) => c.id === direct.id).unreadCount;
  assert.equal(await unread(B), 0);
  assert.equal(await unread(A), 1);
});

test("groups: creation reaches members live, admins only can add, leaving hands over admin", async () => {
  const sc = await socketFor(C.token);
  const upsert = waitFor(sc, "conversation:upsert", (c) => c.type === "group");
  const r = await api("POST", "/api/conversations/group", { name: "Weekend", memberIds: [B.user.id, C.user.id] }, A.token);
  assert.equal(r.status, 201);
  const group = r.body.conversation;
  assert.equal(group.members.length, 3);
  assert.equal((await upsert).id, group.id);

  // Carol's socket joined the room live, so she receives group messages.
  const sa = await socketFor(A.token);
  const got = waitFor(sc, "message:new", (p) => p.message.conversationId === group.id);
  await emit(sa, "message:send", { conversationId: group.id, body: "hi all" });
  await got;

  assert.equal((await api("POST", `/api/conversations/${group.id}/members`, { userIds: [A.user.id] }, B.token)).status, 403);
  assert.equal((await api("DELETE", `/api/conversations/${group.id}/members/${A.user.id}`, null, A.token)).status, 200);
  const after = await api("GET", `/api/conversations/${group.id}`, null, B.token);
  assert.equal(after.body.conversation.members.length, 2);
  assert.ok(after.body.conversation.members.some((m) => m.role === "admin"));
  assert.equal((await api("GET", `/api/conversations/${group.id}`, null, A.token)).status, 404);
});

test("presence goes offline when the last tab closes", async () => {
  const sb = await socketFor(B.token);
  const sa = await socketFor(A.token);
  const online = await emit(sb, "presence:get");
  assert.ok(online.online.includes(A.user.id));
  for (const s of sockets.filter((s) => s.auth.token === A.token)) s.close();
  const p = await waitFor(sb, "presence", (x) => x.userId === A.user.id && !x.online);
  assert.ok(p.lastSeenAt);
  void sa;
});
