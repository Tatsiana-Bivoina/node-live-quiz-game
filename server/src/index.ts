import 'dotenv/config';
import { WebSocketServer, WebSocket } from 'ws';
import type { RawData } from 'ws';
import type { RegData, WSMessage } from './types.js';
import { handleReg, detachRegSocket } from './reg.js';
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

    sendJson(ws, 'error', { message: 'Register first' });
  });

  ws.on('close', () => {
    detachRegSocket(ws);
  });
});
