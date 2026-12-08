// File messages end to end: reserve, upload into MongoDB GridFS, send, load
// through the signed link, delete.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { io as connect } from "socket.io-client";
import { dropTestDb, testDbName } from "./testdb.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DB = testDbName();
const PORT = 5000 + Math.floor(Math.random() * 800);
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
async function register(name, email) {
  const r = await api("POST", "/api/auth/register", { name, email, password: "password123" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
}
function putFile(upload, body, token) {
  return fetch(BASE + upload.url, { method: upload.method, headers: { ...upload.headers, Authorization: `Bearer ${token}` }, body });
}
async function upload(token, conversationId, file) {
  const r = await api("POST", `/api/conversations/${conversationId}/attachments`,
    { name: file.name, mime: file.mime, size: file.body.length, width: file.width, height: file.height }, token);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const put = await putFile(r.body.upload, file.body, token);
  assert.equal(put.status, 200, await put.clone().text());
  return r.body.attachmentId;
}

let A, B, C, conv, sa;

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
  let up = false;
  for (let i = 0; i < 200 && !up; i++) {
    try { up = (await fetch(`${BASE}/api/health`)).ok; } catch {}
    if (!up) await new Promise((r) => setTimeout(r, 100));
  }
  if (!up) throw new Error("server did not start:\n" + logs);
  A = await register("Ann File", "ann.files@example.com");
  B = await register("Ben File", "ben.files@example.com");
  C = await register("Cat Outsider", "cat.files@example.com");
  conv = (await api("POST", "/api/conversations/direct", { userId: B.user.id }, A.token)).body.conversation;
  sa = await socketFor(A.token);
});

after(async () => {
  sockets.forEach((s) => s.close());
  server?.kill();
  await dropTestDb(DB);
});

test("an image is stored in MongoDB and arrives as a message with a signed link", async () => {
  const body = Buffer.from("fake-png-bytes");
  const id = await upload(A.token, conv.id, { name: "holiday photo.png", mime: "image/png", body, width: 800, height: 600 });
  const sent = await emit(sa, "message:send", { conversationId: conv.id, body: "Look!", attachmentId: id, clientId: "c1" });
  assert.equal(sent.ok, true, sent.error);
  const att = sent.message.attachment;
  assert.equal(att.kind, "image");
  assert.equal(att.name, "holiday photo.png");
  assert.equal(att.size, body.length);
  assert.equal(att.width, 800);
  assert.equal(sent.message.body, "Look!");

  // The receiver loads it through the signed link, no login header needed.
  const { body: list } = await api("GET", `/api/conversations/${conv.id}/messages`, null, B.token);
  const url = list.messages.at(-1).attachment.url;
  const got = await fetch(BASE + url);
  assert.equal(got.status, 200);
  assert.equal(Buffer.from(await got.arrayBuffer()).toString(), "fake-png-bytes");
  assert.equal(got.headers.get("content-type"), "image/png");
  assert.match(got.headers.get("content-disposition"), /^inline/);
  assert.equal(got.headers.get("x-content-type-options"), "nosniff");

  // Byte ranges work (video and audio seeking).
  const part = await fetch(BASE + url, { headers: { Range: "bytes=5-7" } });
  assert.equal(part.status, 206);
  assert.equal(await part.text(), "png");

  // A tampered or unsigned link is refused.
  assert.equal((await fetch(BASE + url.replace(/sig=[^&]+/, "sig=bad"))).status, 403);
  assert.equal((await fetch(`${BASE}/api/files/${id}`)).status, 403);
});

test("documents download as attachments and can be sent without a caption", async () => {
  const id = await upload(A.token, conv.id, { name: "Report Q4.pdf", mime: "application/pdf", body: Buffer.from("%PDF-1.4") });
  const sent = await emit(sa, "message:send", { conversationId: conv.id, attachmentId: id });
  assert.equal(sent.ok, true, sent.error);
  assert.equal(sent.message.attachment.kind, "file");
  const fresh = await api("GET", `/api/conversations/${conv.id}/attachments/${id}`, null, B.token);
  assert.equal(fresh.status, 200);
  const got = await fetch(BASE + fresh.body.attachment.url);
  assert.match(got.headers.get("content-disposition"), /^attachment; filename="Report Q4.pdf"/);
});

test("unsafe types, oversize files, wrong sizes and outsiders are refused", async () => {
  const svg = await api("POST", `/api/conversations/${conv.id}/attachments`, { name: "x.svg", mime: "image/svg+xml", size: 10 }, A.token);
  assert.equal(svg.status, 415);
  const big = await api("POST", `/api/conversations/${conv.id}/attachments`, { name: "big.zip", mime: "application/zip", size: 26 * 1024 * 1024 }, A.token);
  assert.equal(big.status, 413);
  const outsider = await api("POST", `/api/conversations/${conv.id}/attachments`, { name: "a.png", mime: "image/png", size: 10 }, C.token);
  assert.equal(outsider.status, 404);

  const r = await api("POST", `/api/conversations/${conv.id}/attachments`, { name: "a.png", mime: "image/png", size: 4 }, A.token);
  assert.equal((await putFile(r.body.upload, Buffer.from("too many bytes"), A.token)).status, 400, "size must match the reservation");
  assert.equal((await putFile(r.body.upload, Buffer.from("abcd"), B.token)).status, 404, "only the uploader can upload");

  const id = await upload(A.token, conv.id, { name: "secret.png", mime: "image/png", body: Buffer.from("x") });
  const sent = await emit(sa, "message:send", { conversationId: conv.id, attachmentId: id });
  assert.equal(sent.ok, true);
  const peek = await api("GET", `/api/conversations/${conv.id}/attachments/${id}`, null, C.token);
  assert.equal(peek.status, 404, "non-members can't get a link");
  const again = await emit(sa, "message:send", { conversationId: conv.id, attachmentId: id });
  assert.equal(again.ok, false, "one upload can't be sent twice");
});

test("a message can't claim a file that never finished uploading, or someone else's", async () => {
  const r = await api("POST", `/api/conversations/${conv.id}/attachments`, { name: "a.png", mime: "image/png", size: 5 }, A.token);
  const notUploaded = await emit(sa, "message:send", { conversationId: conv.id, attachmentId: r.body.attachmentId });
  assert.equal(notUploaded.ok, false);
  assert.match(notUploaded.error, /didn't finish uploading/);

  const sb = await socketFor(B.token);
  const stolen = await emit(sb, "message:send", { conversationId: conv.id, attachmentId: r.body.attachmentId });
  assert.equal(stolen.ok, false);

  const empty = await emit(sa, "message:send", { conversationId: conv.id, body: "   " });
  assert.equal(empty.ok, false, "needs text or a file");
});

test("deleting a file message deletes the file", async () => {
  const id = await upload(A.token, conv.id, { name: "notes.txt", mime: "text/plain", body: Buffer.from("hello") });
  const sent = await emit(sa, "message:send", { conversationId: conv.id, attachmentId: id });
  const url = sent.message.attachment.url;
  assert.equal((await fetch(BASE + url)).status, 200);
  const del = await emit(sa, "message:delete", { messageId: sent.message.id });
  assert.equal(del.ok, true);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await fetch(BASE + url)).status, 404);
  const { body } = await api("GET", `/api/conversations/${conv.id}/messages`, null, A.token);
  assert.equal(body.messages.find((m) => m.id === sent.message.id).attachment, null);
});
