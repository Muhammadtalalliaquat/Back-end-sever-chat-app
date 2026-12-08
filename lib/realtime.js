// Shared handle to the Socket.IO server so REST routes can push events.
let io = null;
const online = new Map(); // userId -> number of open sockets

export const setIo = (server) => (io = server);
export const getIo = () => io;

export const userRoom = (userId) => `user:${userId}`;
export const convRoom = (conversationId) => `conv:${conversationId}`;

export const isOnline = (userId) => (online.get(userId) || 0) > 0;
export const onlineIds = (ids) => ids.filter(isOnline);

export function addSocket(userId) {
  const n = (online.get(userId) || 0) + 1;
  online.set(userId, n);
  return n === 1; // true when the user just came online
}

export function removeSocket(userId) {
  const n = (online.get(userId) || 1) - 1;
  if (n <= 0) online.delete(userId);
  else online.set(userId, n);
  return n <= 0; // true when the user just went offline
}

export function emitToUsers(userIds, event, payload) {
  if (!io || !userIds.length) return;
  io.to(userIds.map(userRoom)).emit(event, payload);
}

// Puts every open socket of these users into the conversation room.
export function joinConversation(userIds, conversationId) {
  if (!io) return;
  for (const id of userIds) io.in(userRoom(id)).socketsJoin(convRoom(conversationId));
}

export function leaveConversation(userIds, conversationId) {
  if (!io) return;
  for (const id of userIds) io.in(userRoom(id)).socketsLeave(convRoom(conversationId));
}

export function disconnectUser(userId) {
  if (io) io.in(userRoom(userId)).disconnectSockets(true);
}
