'use strict';

const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const USERS_FILE = path.join(__dirname, 'users.json');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

app.use(express.static(__dirname));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

/* ============================================================
   ХРАНИЛИЩЕ ПОЛЬЗОВАТЕЛЕЙ (users.json)
   ============================================================ */

let users = {}; // { name: { name, password, elo, created } }

function loadUsers() {
  try {
    if (fs.existsSync(USERS_FILE)) {
      const raw = fs.readFileSync(USERS_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') users = parsed;
    }
  } catch (e) {
    console.error('Ошибка чтения users.json:', e.message);
    users = {};
  }
}

function saveUsers() {
  try {
    fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2), 'utf8');
  } catch (e) {
    console.error('Ошибка записи users.json:', e.message);
  }
}

loadUsers();

/* ============================================================
   ВАЛИДАЦИЯ (та же, что на клиенте)
   ============================================================ */

function validateName(name) {
  if (!name) return 'Введите имя.';
  if (name.length < 3 || name.length > 15) return 'Имя: от 3 до 15 символов.';
  if (!/^[A-Za-z0-9]+$/.test(name)) return 'Имя: только латинские буквы и цифры.';
  return null;
}

function validatePassword(pass) {
  if (!pass) return 'Введите пароль.';
  if (pass.length < 8) return 'Пароль не менее 8 символов.';
  if (pass.length > 20) return 'Пароль не более 20 символов.';
  if (!/^[A-Za-z0-9!@#$%^&*()_\-+=.,;:?]+$/.test(pass))
    return 'Пароль: латинские буквы, цифры и знаки.';
  return null;
}

/* ============================================================
   ОЧЕРЕДЬ ПОИСКА СОПЕРНИКА
   ============================================================ */

const queue = []; // [{ socketId, name, elo, joinedAt, timer }]
const MATCH_WINDOW = 25;      // ±25 очков
const QUEUE_TIMEOUT = 60000;  // 60 секунд
const START_TIME = 300;       // 5 минут

function removeFromQueue(socketId) {
  const idx = queue.findIndex(q => q.socketId === socketId);
  if (idx === -1) return null;
  const [item] = queue.splice(idx, 1);
  if (item.timer) clearTimeout(item.timer);
  return item;
}

function findOpponent(entry) {
  return queue.find(q =>
    q.socketId !== entry.socketId &&
    Math.abs(q.elo - entry.elo) <= MATCH_WINDOW
  ) || null;
}

/* ============================================================
   КОМНАТЫ (онлайн-партии)
   ============================================================ */

const rooms = new Map(); // roomId -> room

function makeRoomId() {
  return 'r' + Math.random().toString(36).slice(2, 10);
}

function generateTestCells() {
  const allGreen = [];
  for (let r = 3; r <= 6; r++)
    for (let c = 0; c < 6; c++)
      allGreen.push({ r, c });
  shuffle(allGreen);
  const greens = allGreen.slice(0, 4);

  const allYellow = [];
  for (let r = 2; r <= 7; r++) {
    for (let c = 0; c < 6; c++) {
      if (r === 0 || r === 1 || r === 8 || r === 9) continue;
      allYellow.push({ r, c });
    }
  }
  shuffle(allYellow);
  const yellowCandidates = allYellow.filter(p =>
    !greens.some(g => g.r === p.r && g.c === p.c)
  );
  const yellows = [];
  let row7Count = 0;
  for (const p of yellowCandidates) {
    if (yellows.length >= 6) break;
    if (p.r === 7) { if (row7Count >= 1) continue; row7Count++; }
    yellows.push(p);
  }
  return { slowCells: greens, fastCells: yellows };
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
}

function startRoom(entryA, entryB) {
  const roomId = makeRoomId();
  const whiteFirst = Math.random() < 0.5;
  const white = whiteFirst ? entryA : entryB;
  const black = whiteFirst ? entryB : entryA;

  const { slowCells, fastCells } = generateTestCells();

  const room = {
    id: roomId,
    players: {
      white: { socketId: white.socketId, name: white.name, elo: white.elo, time: START_TIME },
      black: { socketId: black.socketId, name: black.name, elo: black.elo, time: START_TIME }
    },
    turn: 'white',
    moveCount: 0,
    slowCells,
    fastCells,
    gameOver: false,
    timer: null,
    lastTick: Date.now()
  };

  rooms.set(roomId, room);

  // Подключаем сокеты к комнате
  const sockW = io.sockets.sockets.get(white.socketId);
  const sockB = io.sockets.sockets.get(black.socketId);
  if (sockW) sockW.join(roomId);
  if (sockB) sockB.join(roomId);

  // Сообщаем обоим игрокам
  const payload = {
    roomId,
    whiteName: white.name,
    blackName: black.name,
    whiteElo: white.elo,
    blackElo: black.elo,
    slowCells,
    fastCells
  };
  if (sockW) sockW.emit('online:matched', { ...payload, color: 'white', opponentName: black.name, opponentElo: black.elo });
  if (sockB) sockB.emit('online:matched', { ...payload, color: 'black', opponentName: white.name, opponentElo: white.elo });

  // Запускаем часы
  room.timer = setInterval(() => tickRoom(roomId), 1000);
  room.lastTick = Date.now();
}

function tickRoom(roomId) {
  const room = rooms.get(roomId);
  if (!room || room.gameOver) return;

  const now = Date.now();
  const elapsed = Math.round((now - room.lastTick) / 1000);
  room.lastTick = now;
  if (elapsed <= 0) return;

  const side = room.turn;
  room.players[side].time = Math.max(0, room.players[side].time - elapsed);

  io.to(roomId).emit('online:clock', {
    white: room.players.white.time,
    black: room.players.black.time,
    turn: room.turn
  });

  if (room.players[side].time <= 0) {
    finishRoom(roomId, side === 'white' ? 'black' : 'white', 'timeout');
  }
}

function finishRoom(roomId, winnerColor, reason) {
  const room = rooms.get(roomId);
  if (!room || room.gameOver) return;
  room.gameOver = true;
  if (room.timer) clearInterval(room.timer);

  const winner = room.players[winnerColor];
  const loser = room.players[winnerColor === 'white' ? 'black' : 'white'];

  // Обновление рейтинга (простое, K=20)
  const K = 20;
  const expW = 1 / (1 + Math.pow(10, (loser.elo - winner.elo) / 400));
  const expL = 1 - expW;
  const newW = Math.round(winner.elo + K * (1 - expW));
  const newL = Math.round(loser.elo + K * (0 - expL));

  if (users[winner.name]) { users[winner.name].elo = newW; }
  if (users[loser.name]) { users[loser.name].elo = newL; }
  saveUsers();

  io.to(roomId).emit('online:gameover', {
    winner: winnerColor,
    winnerName: winner.name,
    loserName: loser.name,
    reason,
    winnerElo: newW,
    loserElo: newL
  });

  // Убираем комнату через небольшую задержку
  setTimeout(() => {
    rooms.delete(roomId);
  }, 5000);
}

/* ============================================================
   SOCKET.IO
   ============================================================ */

io.on('connection', (socket) => {
  let currentUser = null;

  /* ---------- РЕГИСТРАЦИЯ / ВХОД ---------- */

  socket.on('auth:register', ({ name, password }, cb) => {
    if (typeof cb !== 'function') return;
    const nameErr = validateName(name);
    if (nameErr) return cb({ ok: false, error: nameErr });
    const passErr = validatePassword(password);
    if (passErr) return cb({ ok: false, error: passErr });
    if (users[name]) return cb({ ok: false, error: 'Такое имя уже занято.' });

    const data = { name, password, elo: 1000, created: Date.now() };
    users[name] = data;
    saveUsers();
    currentUser = data;
    cb({ ok: true, user: { name: data.name, elo: data.elo } });
  });

  socket.on('auth:login', ({ name, password }, cb) => {
    if (typeof cb !== 'function') return;
    if (!name) return cb({ ok: false, error: 'Введите имя.' });
    if (!password) return cb({ ok: false, error: 'Введите пароль.' });
    const user = users[name];
    if (!user) return cb({ ok: false, error: 'Аккаунт не найден.' });
    if (user.password !== password) return cb({ ok: false, error: 'Неверный пароль.' });
    currentUser = user;
    cb({ ok: true, user: { name: user.name, elo: user.elo } });
  });

  socket.on('auth:logout', () => {
    currentUser = null;
  });

  /* ---------- ПОИСК СОПЕРНИКА ---------- */

  socket.on('online:queue', (data, cb) => {
    if (typeof cb !== 'function') cb = () => {};
    const name = (data && data.name) || (currentUser && currentUser.name);
    const elo = (data && typeof data.elo === 'number') ? data.elo : (currentUser ? currentUser.elo : 1000);
    if (!name) return cb({ ok: false, error: 'Не выполнен вход.' });

    // Уже в очереди?
    removeFromQueue(socket.id);

    const entry = {
      socketId: socket.id,
      name,
      elo,
      joinedAt: Date.now(),
      timer: null
    };

    const opp = findOpponent(entry);
    if (opp) {
      // Сразу матчим
      removeFromQueue(opp.socketId);
      removeFromQueue(socket.id);
      cb({ ok: true, matched: true });
      startRoom(opp, entry);
      return;
    }

    queue.push(entry);
    cb({ ok: true, matched: false, expiresIn: QUEUE_TIMEOUT / 1000 });

    entry.timer = setTimeout(() => {
      const item = removeFromQueue(socket.id);
      if (item) {
        io.to(socket.id).emit('online:queue_timeout', { message: 'Соперник не найден' });
      }
    }, QUEUE_TIMEOUT);
  });

  socket.on('online:queue_cancel', () => {
    removeFromQueue(socket.id);
  });

  /* ---------- ХОДЫ ---------- */

  socket.on('online:move', (data) => {
    const { roomId, move } = data || {};
    const room = rooms.get(roomId);
    if (!room || room.gameOver) return;

    const side = room.turn;
    // Проверка, что ходит именно этот игрок
    if (room.players[side].socketId !== socket.id) return;

    // Пересылаем ход сопернику
    socket.to(roomId).emit('online:opponent_move', move);

    // Переключаем ход
    room.turn = side === 'white' ? 'black' : 'white';
    if (room.turn === 'white') room.moveCount++;
    room.lastTick = Date.now();

    io.to(roomId).emit('online:turn', { turn: room.turn, moveCount: room.moveCount });
  });

  /* ---------- СДАЧА ---------- */

  socket.on('online:resign', ({ roomId }) => {
    const room = rooms.get(roomId);
    if (!room || room.gameOver) return;
    const side = room.players.white.socketId === socket.id ? 'white'
               : room.players.black.socketId === socket.id ? 'black' : null;
    if (!side) return;
    const winner = side === 'white' ? 'black' : 'white';
    finishRoom(roomId, winner, 'resign');
  });

  /* ---------- ОТКЛЮЧЕНИЕ ---------- */

  socket.on('disconnect', () => {
    removeFromQueue(socket.id);
    for (const [roomId, room] of rooms) {
      if (room.players.white.socketId === socket.id || room.players.black.socketId === socket.id) {
        if (!room.gameOver) {
          const side = room.players.white.socketId === socket.id ? 'white' : 'black';
          const winner = side === 'white' ? 'black' : 'white';
          finishRoom(roomId, winner, 'disconnect');
        }
      }
    }
  });
});

server.listen(PORT, () => {
  console.log(`Прорыв Бастиона запущен на порту ${PORT}`);
});
