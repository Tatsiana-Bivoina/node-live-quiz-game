import { randomBytes } from 'crypto';
import { WebSocket } from 'ws';
import type { RegData, User } from './types.js';
import { sendJson } from './wsSend.js';

const usersById = new Map<string, User>();
const userIdByName = new Map<string, string>();
const socketUserId = new Map<WebSocket, string>();

function generateUserId(): string {
  return `u_${randomBytes(12).toString('hex')}`;
}

function detachSocketFromUser(ws: WebSocket, userId: string): void {
  socketUserId.delete(ws);
  const user = usersById.get(userId);
  if (user?.ws === ws) {
    user.ws = undefined;
  }
}

export function handleReg(ws: WebSocket, data: RegData): void {
  const name = typeof data.name === 'string' ? data.name.trim() : '';
  const password = typeof data.password === 'string' ? data.password : '';

  if (!name || !password) {
    sendJson(ws, 'reg', {
      name: name || '',
      index: '',
      error: true,
      errorText: 'Name and password are required',
    });
    return;
  }

  const existingId = userIdByName.get(name);
  if (existingId) {
    const user = usersById.get(existingId);
    if (!user || user.password !== password) {
      sendJson(ws, 'reg', {
        name,
        index: '',
        error: true,
        errorText: 'Invalid credentials',
      });
      return;
    }
    if (user.ws && user.ws !== ws) {
      socketUserId.delete(user.ws);
    }
    user.ws = ws;
    socketUserId.set(ws, user.index);
    sendJson(ws, 'reg', {
      name: user.name,
      index: user.index,
      error: false,
      errorText: '',
    });
    return;
  }

  const index = generateUserId();
  const user: User = { name, password, index, ws };
  usersById.set(index, user);
  userIdByName.set(name, index);
  socketUserId.set(ws, index);

  sendJson(ws, 'reg', {
    name,
    index,
    error: false,
    errorText: '',
  });
}

export function getUserIdForSocket(ws: WebSocket): string | undefined {
  return socketUserId.get(ws);
}

export function getUserById(id: string): User | undefined {
  return usersById.get(id);
}

export function detachRegSocket(ws: WebSocket): void {
  const userId = socketUserId.get(ws);
  if (userId) detachSocketFromUser(ws, userId);
}
