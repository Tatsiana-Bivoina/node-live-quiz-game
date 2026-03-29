import 'dotenv/config';
import { WebSocketServer, WebSocket } from 'ws';
import type { RawData } from 'ws';
import type {
  AnswerData,
  CreateGameData,
  JoinGameData,
  RegData,
  StartGameData,
  WSMessage,
} from './types.js';
import { handleReg, detachRegSocket, getUserIdForSocket } from './reg.js';
import {
  handleAnswer,
  handleCreateGame,
  handleGameDisconnect,
  handleJoinGame,
  handleStartGame,
} from './game.js';
import { sendJson } from './wsSend.js';

const PORT = Number.parseInt(process.env.PORT ?? '3000', 10);

function parseMessage(raw: RawData): WSMessage | null {
  try {
    const text = typeof raw === 'string' ? raw : raw.toString();
    const msg = JSON.parse(text) as WSMessage;
    if (!msg || typeof msg.type !== 'string') return null;
    return msg;
  } catch {
    return null;
  }
}

const wss = new WebSocketServer({ port: PORT });

wss.on('listening', () => {
  const host = 'localhost';
  console.log(`WebSocket server listening at ws://${host}:${PORT}`);
});

wss.on('connection', (ws: WebSocket) => {
  ws.on('message', (raw: RawData) => {
    const msg = parseMessage(raw);
    if (!msg) return;

    if (msg.type === 'reg') {
      handleReg(ws, msg.data as RegData);
      return;
    }

    const userId = getUserIdForSocket(ws);
    if (!userId) {
      sendJson(ws, 'error', { message: 'Register first' });
      return;
    }

    if (msg.type === 'create_game') {
      handleCreateGame(ws, userId, msg.data as CreateGameData);
      return;
    }

    if (msg.type === 'join_game') {
      handleJoinGame(ws, userId, msg.data as JoinGameData);
      return;
    }

    if (msg.type === 'start_game') {
      handleStartGame(ws, userId, msg.data as StartGameData);
      return;
    }

    if (msg.type === 'answer') {
      handleAnswer(ws, userId, msg.data as AnswerData);
      return;
    }

    sendJson(ws, 'error', { message: 'Unknown command' });
  });

  ws.on('close', () => {
    const userId = getUserIdForSocket(ws);
    if (userId) handleGameDisconnect(userId, ws);
    detachRegSocket(ws);
  });
});
