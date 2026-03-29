import { randomBytes, randomInt } from 'crypto';
import { WebSocket } from 'ws';
import type {
  AnswerData,
  CreateGameData,
  Game,
  JoinGameData,
  Player,
  Question,
  StartGameData,
} from './types.js';
import { getUserById } from './reg.js';
import { sendJson } from './wsSend.js';

const games = new Map<string, Game>();
const codeToGameId = new Map<string, string>();
const userActiveGameId = new Map<string, string>();

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;
const BASE_POINTS = 1000;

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

function allNonHostPlayersAnswered(game: Game): boolean {
  if (!game.collectingAnswers) return false;
  const nonHosts = game.players.filter((p) => p.index !== game.hostId);
  if (nonHosts.length === 0) return false;
  for (const p of nonHosts) {
    if (!game.playerAnswers.has(p.index)) return false;
  }
  return true;
}

function competitionRanks(players: Player[]): { name: string; score: number; rank: number }[] {
  const sorted = [...players].sort((a, b) => b.score - a.score);
  const out: { name: string; score: number; rank: number }[] = [];
  let rank = 1;
  for (let i = 0; i < sorted.length; i++) {
    const p = sorted[i]!;
    if (i > 0 && p.score < sorted[i - 1]!.score) {
      rank = i + 1;
    }
    out.push({ name: p.name, score: p.score, rank });
  }
  return out;
}

function endQuestionRound(game: Game): void {
  if (!game.collectingAnswers || game.status !== 'in_progress') return;

  game.collectingAnswers = false;
  if (game.questionTimer) {
    clearTimeout(game.questionTimer);
    game.questionTimer = undefined;
  }

  const qIdx = game.currentQuestion;
  const q = game.questions[qIdx];
  if (!q) return;

  const start = game.questionStartTime ?? Date.now();
  const correctIdx = Number(q.correctIndex);

  const playerResults = game.players.map((p) => {
    if (p.index === game.hostId) {
      return {
        name: p.name,
        answered: false,
        correct: false,
        pointsEarned: 0,
        totalScore: p.score,
      };
    }

    const rec = game.playerAnswers.get(p.index);
    if (!rec) {
      return {
        name: p.name,
        answered: false,
        correct: false,
        pointsEarned: 0,
        totalScore: p.score,
      };
    }

    const chosen = Number(rec.answerIndex);
    const correct = chosen === correctIdx;
    let pointsEarned = 0;
    if (correct) {
      const limitSec = Number(q.timeLimitSec);
      const elapsedSec = (rec.timestamp - start) / 1000;
      const timeRemainingSec = Math.max(0, limitSec - elapsedSec);
      const raw = BASE_POINTS * (timeRemainingSec / Math.max(limitSec, 1e-6));
      pointsEarned = Math.min(BASE_POINTS, Math.round(raw));
    }
    p.score += pointsEarned;
    return {
      name: p.name,
      answered: true,
      correct,
      pointsEarned,
      totalScore: p.score,
    };
  });

  broadcastToGame(game, 'question_result', {
    questionIndex: qIdx,
    correctIndex: correctIdx,
    playerResults,
  });

  const isLast = qIdx >= game.questions.length - 1;
  if (isLast) {
    game.status = 'finished';
    broadcastToGame(game, 'game_finished', {
      scoreboard: competitionRanks(game.players),
    });
    deleteGame(game);
  } else {
    game.currentQuestion = qIdx + 1;
    beginQuestionRound(game, game.currentQuestion);
  }
}

function questionPayload(game: Game, questionIndex: number) {
  const q = game.questions[questionIndex];
  if (!q) return null;
  return {
    questionNumber: questionIndex + 1,
    totalQuestions: game.questions.length,
    text: q.text,
    options: [...q.options],
    timeLimitSec: q.timeLimitSec,
  };
}

function broadcastQuestion(game: Game, questionIndex: number): void {
  const payload = questionPayload(game, questionIndex);
  if (payload) broadcastToGame(game, 'question', payload);
}

function beginQuestionRound(game: Game, questionIndex: number): void {
  if (game.questionTimer) clearTimeout(game.questionTimer);
  game.collectingAnswers = true;
  game.playerAnswers = new Map();
  game.questionStartTime = Date.now();
  broadcastQuestion(game, questionIndex);

  const q = game.questions[questionIndex];
  if (!q || game.status !== 'in_progress') return;

  const ms = Math.max(1, q.timeLimitSec) * 1000;
  game.questionTimer = setTimeout(() => {
    endQuestionRound(game);
  }, ms);
}

function deleteGame(game: Game): void {
  if (game.questionTimer) clearTimeout(game.questionTimer);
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

export function handleStartGame(ws: WebSocket, userId: string, data: StartGameData): void {
  const gameId = typeof data.gameId === 'string' ? data.gameId : '';
  const game = gameId ? games.get(gameId) : undefined;
  if (!game) {
    sendJson(ws, 'error', { message: 'Game not found' });
    return;
  }
  if (game.hostId !== userId) {
    sendJson(ws, 'error', { message: 'Only the host can start the game' });
    return;
  }
  if (game.status !== 'waiting') {
    sendJson(ws, 'error', { message: 'Game has already started' });
    return;
  }
  if (game.players.length < 1) {
    sendJson(ws, 'error', { message: 'Not enough players' });
    return;
  }
  if (game.questions.length === 0) {
    sendJson(ws, 'error', { message: 'No questions in this game' });
    return;
  }

  game.status = 'in_progress';
  game.currentQuestion = 0;
  beginQuestionRound(game, 0);
}

export function handleAnswer(ws: WebSocket, userId: string, data: AnswerData): void {
  const gameId = typeof data.gameId === 'string' ? data.gameId : '';
  const game = gameId ? games.get(gameId) : undefined;
  if (!game || game.status !== 'in_progress') {
    sendJson(ws, 'error', { message: 'Game is not active' });
    return;
  }
  if (!game.collectingAnswers) {
    sendJson(ws, 'error', { message: 'No question is being answered' });
    return;
  }
  if (userId === game.hostId) {
    sendJson(ws, 'error', { message: 'Host cannot submit answers' });
    return;
  }

  const player = game.players.find((p) => p.index === userId);
  if (!player) {
    sendJson(ws, 'error', { message: 'You are not in this game' });
    return;
  }

  const qIdx = game.currentQuestion;
  const qSent = Number(data.questionIndex);
  if (!Number.isFinite(qSent) || Math.floor(qSent) !== qSent || qSent !== qIdx) {
    sendJson(ws, 'error', { message: 'Invalid question' });
    return;
  }
  const aIdx = Number(data.answerIndex);
  if (!Number.isFinite(aIdx) || Math.floor(aIdx) !== aIdx || aIdx < 0 || aIdx > 3) {
    sendJson(ws, 'error', { message: 'Invalid answer' });
    return;
  }

  if (game.playerAnswers.has(userId)) {
    sendJson(ws, 'error', { message: 'Already answered' });
    return;
  }

  game.playerAnswers.set(userId, {
    answerIndex: aIdx,
    timestamp: Date.now(),
  });

  sendJson(ws, 'answer_accepted', { questionIndex: qIdx });

  if (allNonHostPlayersAnswered(game)) {
    endQuestionRound(game);
  }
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
    return;
  }

  if (game.status === 'in_progress') {
    if (hostPlayer?.ws === ws) {
      for (const p of game.players) {
        if (p.ws && p.ws !== ws) {
          sendJson(p.ws, 'error', { message: 'Host disconnected; game ended' });
        }
      }
      deleteGame(game);
      return;
    }
    const idx = game.players.findIndex((p) => p.index === userId && p.ws === ws);
    if (idx !== -1) {
      game.playerAnswers.delete(userId);
      game.players.splice(idx, 1);
      userActiveGameId.delete(userId);
      broadcastUpdatePlayers(game);
      if (game.collectingAnswers && allNonHostPlayersAnswered(game)) {
        endQuestionRound(game);
      }
    }
    return;
  }

  if (game.status === 'finished') {
    const idx = game.players.findIndex((p) => p.index === userId && p.ws === ws);
    if (idx !== -1) {
      game.players.splice(idx, 1);
      userActiveGameId.delete(userId);
    }
  }
}
