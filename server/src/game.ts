import { randomBytes, randomInt } from 'crypto';
import { WebSocket } from 'ws';
import type { CreateGameData, Game, JoinGameData, Player, Question } from './types.js';
import { getUserById } from './reg.js';
import { sendJson } from './wsSend.js';

const games = new Map<string, Game>();
const codeToGameId = new Map<string, string>();
const userActiveGameId = new Map<string, string>();

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;

function generateGameId(): string {
  return `game_${randomBytes(8).toString('hex')}`;
}

function generateRoomCode(): string {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]!;
  }
  return code;
}

function allocateUniqueRoomCode(): string {
  for (;;) {
    const code = generateRoomCode();
    if (!codeToGameId.has(code)) return code;
  }
}

function validateQuestion(q: Question): string | null {
  if (typeof q.text !== 'string' || !q.text.trim()) return 'Invalid question text';
  if (!Array.isArray(q.options) || q.options.length !== 4) {
    return 'Each question must have exactly 4 options';
  }
  if (q.options.some((o) => typeof o !== 'string')) return 'Options must be strings';
  if (typeof q.correctIndex !== 'number' || q.correctIndex < 0 || q.correctIndex > 3) {
    return 'correctIndex must be 0–3';
  }
  if (typeof q.timeLimitSec !== 'number' || q.timeLimitSec <= 0) {
    return 'timeLimitSec must be positive';
  }
  return null;
}

function publicPlayersList(game: Game): { name: string; index: string; score: number }[] {
  return game.players.map((p) => ({
    name: p.name,
    index: p.index,
    score: p.score,
  }));
}

function broadcastUpdatePlayers(game: Game): void {
  broadcastToGame(game, 'update_players', publicPlayersList(game));
}

function broadcastToGame(game: Game, type: string, data: unknown): void {
  const seen = new Set<WebSocket>();
  for (const p of game.players) {
    if (p.ws && !seen.has(p.ws)) {
      seen.add(p.ws);
      sendJson(p.ws, type, data);
    }
  }
}

function deleteGame(game: Game): void {
  codeToGameId.delete(game.code);
  games.delete(game.id);
  for (const p of game.players) {
    userActiveGameId.delete(p.index);
  }
}

export function handleCreateGame(ws: WebSocket, userId: string, data: CreateGameData): void {
  if (!data.questions || !Array.isArray(data.questions) || data.questions.length === 0) {
    sendJson(ws, 'error', { message: 'At least one question is required' });
    return;
  }

  for (const q of data.questions) {
    const err = validateQuestion(q);
    if (err) {
      sendJson(ws, 'error', { message: err });
      return;
    }
  }

  if (userActiveGameId.has(userId)) {
    sendJson(ws, 'error', { message: 'You are already in a game' });
    return;
  }

  const user = getUserById(userId);
  if (!user) {
    sendJson(ws, 'error', { message: 'Unknown user' });
    return;
  }

  const gameId = generateGameId();
  const code = allocateUniqueRoomCode();

  const hostPlayer: Player = {
    name: user.name,
    index: userId,
    score: 0,
    ws,
  };

  const game: Game = {
    id: gameId,
    code,
    hostId: userId,
    questions: data.questions.map((q) => ({
      text: q.text,
      options: [...q.options],
      correctIndex: q.correctIndex,
      timeLimitSec: q.timeLimitSec,
    })),
    players: [hostPlayer],
    currentQuestion: -1,
    status: 'waiting',
    playerAnswers: new Map(),
  };

  games.set(gameId, game);
  codeToGameId.set(code, gameId);
  userActiveGameId.set(userId, gameId);

  sendJson(ws, 'game_created', { gameId, code });
  broadcastUpdatePlayers(game);
}

export function handleJoinGame(ws: WebSocket, userId: string, data: JoinGameData): void {
  const raw = typeof data.code === 'string' ? data.code.trim().toUpperCase() : '';
  if (raw.length !== CODE_LENGTH) {
    sendJson(ws, 'error', { message: 'Room code must be 6 characters' });
    return;
  }

  if (userActiveGameId.has(userId)) {
    sendJson(ws, 'error', { message: 'You are already in a game' });
    return;
  }

  const mappedId = codeToGameId.get(raw);
  const game = mappedId ? games.get(mappedId) : undefined;
  if (!game || game.status !== 'waiting') {
    sendJson(ws, 'error', { message: 'Game not found or already started' });
    return;
  }

  if (game.players.some((p) => p.index === userId)) {
    sendJson(ws, 'error', { message: 'You are already in this game' });
    return;
  }

  const user = getUserById(userId);
  if (!user) {
    sendJson(ws, 'error', { message: 'Unknown user' });
    return;
  }

  const player: Player = {
    name: user.name,
    index: userId,
    score: 0,
    ws,
  };
  game.players.push(player);
  userActiveGameId.set(userId, game.id);

  sendJson(ws, 'game_joined', { gameId: game.id });

  broadcastToGame(game, 'player_joined', {
    playerName: user.name,
    playerCount: game.players.length,
  });
  broadcastUpdatePlayers(game);
}

export function handleGameDisconnect(userId: string, ws: WebSocket): void {
  const gameId = userActiveGameId.get(userId);
  if (!gameId) return;

  const game = games.get(gameId);
  if (!game) {
    userActiveGameId.delete(userId);
    return;
  }

  const hostPlayer = game.players.find((p) => p.index === game.hostId);
  if (game.status === 'waiting' && hostPlayer?.ws === ws) {
    for (const p of game.players) {
      if (p.ws && p.ws !== ws) {
        sendJson(p.ws, 'error', { message: 'Host left the lobby' });
      }
    }
    deleteGame(game);
    return;
  }

  if (game.status === 'waiting') {
    const idx = game.players.findIndex((p) => p.index === userId && p.ws === ws);
    if (idx !== -1) {
      game.players.splice(idx, 1);
      userActiveGameId.delete(userId);
      broadcastUpdatePlayers(game);
    }
  }
}
