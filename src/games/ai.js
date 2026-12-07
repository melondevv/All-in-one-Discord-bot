// Move picking for games played against the bot: tic-tac-toe, Connect four, Battleship and Memory.
// Every function is pure (except that it may write to the board it is given while it thinks) and
// takes an optional `rng` returning a number in [0, 1), so tests can make the choices repeatable.

export const LEVELS = ['easy', 'medium', 'hard'];

export function normalizeLevel(level) {
  return LEVELS.includes(level) ? level : 'medium';
}

// The string option every bot game shares. Kept here so the command builders stay the same.
export const levelOption = (option) => option
  .setName('level')
  .setDescription('How hard the bot plays (bot games only)')
  .setRequired(false)
  .addChoices(
    { name: 'Easy', value: 'easy' },
    { name: 'Medium', value: 'medium' },
    { name: 'Hard', value: 'hard' },
  );

function pick(items, rng) {
  const index = Math.max(0, Math.min(items.length - 1, Math.floor(rng() * items.length)));
  return items[index];
}

// --- Tic-tac-toe ------------------------------------------------------------------------------

const TTT_LINES = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8],
  [0, 3, 6], [1, 4, 7], [2, 5, 8],
  [0, 4, 8], [2, 4, 6],
];

function tttWinner(board) {
  for (const line of TTT_LINES) {
    const [a, b, c] = line;
    if (board[a] && board[a] === board[b] && board[a] === board[c]) return board[a];
  }
  return null;
}

function tttWinningMove(board, player) {
  for (const [a, b, c] of TTT_LINES) {
    const cells = [a, b, c];
    const own = cells.filter((cell) => board[cell] === player).length;
    const empty = cells.filter((cell) => !board[cell]);
    if (own === 2 && empty.length === 1) return empty[0];
  }
  return null;
}

function tttMinimax(board, me, turn, depth, alpha, beta) {
  const winner = tttWinner(board);
  if (winner === me) return 10 - depth;
  if (winner !== null) return depth - 10;
  if (board.every(Boolean)) return 0;

  const maximizing = turn === me;
  let best = maximizing ? -Infinity : Infinity;
  for (let index = 0; index < 9; index += 1) {
    if (board[index]) continue;
    board[index] = turn;
    const score = tttMinimax(board, me, 3 - turn, depth + 1, alpha, beta);
    board[index] = 0;
    if (maximizing) {
      if (score > best) best = score;
      if (best > alpha) alpha = best;
    } else {
      if (score < best) best = score;
      if (best < beta) beta = best;
    }
    if (beta <= alpha) break;
  }
  return best;
}

// Returns the index to mark, or null when the board is full. `me` is 1 or 2.
export function tttMove(board, me, level, rng = Math.random) {
  const empty = board.map((cell, index) => (cell ? null : index)).filter((index) => index !== null);
  if (!empty.length) return null;

  const difficulty = normalizeLevel(level);
  if (difficulty === 'easy') return pick(empty, rng);

  const win = tttWinningMove(board, me);
  if (win !== null) return win;
  const block = tttWinningMove(board, 3 - me);
  if (block !== null) return block;
  if (difficulty === 'medium') return pick(empty, rng);

  let bestScore = -Infinity;
  let best = [];
  for (const index of empty) {
    board[index] = me;
    const score = tttMinimax(board, me, 3 - me, 1, -Infinity, Infinity);
    board[index] = 0;
    if (score > bestScore) {
      bestScore = score;
      best = [index];
    } else if (score === bestScore) {
      best.push(index);
    }
  }
  return pick(best, rng);
}

// --- Connect four -----------------------------------------------------------------------------

const CONNECT_ROWS = 6;
const CONNECT_COLS = 7;
const CENTRE_ORDER = [3, 2, 4, 1, 5, 0, 6];

const connectLegal = (board) => CENTRE_ORDER.filter((column) => !board[0][column]);

function connectLandingRow(board, column) {
  for (let row = CONNECT_ROWS - 1; row >= 0; row -= 1) {
    if (!board[row][column]) return row;
  }
  return -1;
}

function connectWinsAt(board, row, column, player) {
  for (const [down, across] of [[0, 1], [1, 0], [1, 1], [1, -1]]) {
    let length = 1;
    for (const direction of [1, -1]) {
      let r = row + down * direction;
      let c = column + across * direction;
      while (r >= 0 && r < CONNECT_ROWS && c >= 0 && c < CONNECT_COLS && board[r][c] === player) {
        length += 1;
        r += down * direction;
        c += across * direction;
      }
    }
    if (length >= 4) return true;
  }
  return false;
}

function connectMoveWins(board, column, player) {
  const row = connectLandingRow(board, column);
  if (row < 0) return false;
  board[row][column] = player;
  const won = connectWinsAt(board, row, column, player);
  board[row][column] = 0;
  return won;
}

// Every run of four cells, built once.
const CONNECT_WINDOWS = (() => {
  const windows = [];
  for (let row = 0; row < CONNECT_ROWS; row += 1) {
    for (let column = 0; column < CONNECT_COLS; column += 1) {
      for (const [down, across] of [[0, 1], [1, 0], [1, 1], [1, -1]]) {
        const cells = [];
        for (let step = 1; step <= 4; step += 1) {
          const r = row + down * (step - 1);
          const c = column + across * (step - 1);
          if (r < 0 || r >= CONNECT_ROWS || c < 0 || c >= CONNECT_COLS) break;
          cells.push([r, c]);
        }
        if (cells.length === 4) windows.push(cells);
      }
    }
  }
  return windows;
})();

const CONNECT_WEIGHTS = [0, 1, 12, 60];

function connectHeuristic(board, me) {
  const opponent = 3 - me;
  let score = 0;
  for (const window of CONNECT_WINDOWS) {
    let mine = 0;
    let theirs = 0;
    for (const [row, column] of window) {
      if (board[row][column] === me) mine += 1;
      else if (board[row][column] === opponent) theirs += 1;
    }
    if (mine && theirs) continue;
    if (mine) score += CONNECT_WEIGHTS[mine];
    else if (theirs) score -= CONNECT_WEIGHTS[theirs];
  }
  for (let row = 0; row < CONNECT_ROWS; row += 1) {
    if (board[row][3] === me) score += 4;
    else if (board[row][3] === opponent) score -= 4;
  }
  return score;
}

function connectSearch(board, depth, alpha, beta, turn, me, ply) {
  const legal = connectLegal(board);
  if (!legal.length) return 0;

  const maximizing = turn === me;
  let best = maximizing ? -Infinity : Infinity;
  for (const column of legal) {
    const row = connectLandingRow(board, column);
    board[row][column] = turn;
    let score;
    if (connectWinsAt(board, row, column, turn)) {
      score = turn === me ? 100_000 - ply : -100_000 + ply;
    } else if (depth <= 1) {
      score = connectHeuristic(board, me);
    } else {
      score = connectSearch(board, depth - 1, alpha, beta, 3 - turn, me, ply + 1);
    }
    board[row][column] = 0;

    if (maximizing) {
      if (score > best) best = score;
      if (best > alpha) alpha = best;
    } else {
      if (score < best) best = score;
      if (best < beta) beta = best;
    }
    if (beta <= alpha) break;
  }
  return best;
}

// Returns the column to drop into, or null when every column is full. `me` is 1 or 2.
export function connectMove(board, me, level, rng = Math.random) {
  const legal = connectLegal(board);
  if (!legal.length) return null;

  const difficulty = normalizeLevel(level);
  if (difficulty === 'easy') return pick(legal, rng);

  for (const column of legal) if (connectMoveWins(board, column, me)) return column;
  for (const column of legal) if (connectMoveWins(board, column, 3 - me)) return column;

  if (difficulty === 'medium') {
    // Avoid handing the opponent a win on their next turn; prefer the centre when possible.
    const safe = legal.filter((column) => {
      const row = connectLandingRow(board, column);
      board[row][column] = me;
      const danger = connectLegal(board).some((next) => connectMoveWins(board, next, 3 - me));
      board[row][column] = 0;
      return !danger;
    });
    return (safe.length ? safe : legal)[0];
  }

  const depth = 6;
  let bestScore = -Infinity;
  let bestColumn = legal[0];
  for (const column of legal) {
    const row = connectLandingRow(board, column);
    board[row][column] = me;
    const score = connectWinsAt(board, row, column, me)
      ? 100_000
      : connectSearch(board, depth - 1, -Infinity, Infinity, 3 - me, me, 1);
    board[row][column] = 0;
    if (score > bestScore) {
      bestScore = score;
      bestColumn = column;
    }
  }
  return bestColumn;
}

// --- Battleship -------------------------------------------------------------------------------

const BS_ROWS = 4;
const BS_COLS = 5;
const BS_SIZE = BS_ROWS * BS_COLS;
const BS_LENGTHS = [3, 2, 2];

function bsSunkCells(board) {
  const sunk = new Set();
  for (const ship of board.ships ?? []) {
    if (ship.cells.every((cell) => board.shots[cell] === 'hit')) {
      for (const cell of ship.cells) sunk.add(cell);
    }
  }
  return sunk;
}

function bsRemainingLengths(board) {
  const ships = board.ships ?? [];
  if (!ships.length) return BS_LENGTHS;
  return ships
    .filter((ship) => !ship.cells.every((cell) => board.shots[cell] === 'hit'))
    .map((ship) => ship.length);
}

function bsNeighbours(index) {
  const row = Math.floor(index / BS_COLS);
  const column = index % BS_COLS;
  const out = [];
  if (row > 0) out.push(index - BS_COLS);
  if (row < BS_ROWS - 1) out.push(index + BS_COLS);
  if (column > 0) out.push(index - 1);
  if (column < BS_COLS - 1) out.push(index + 1);
  return out;
}

function bsPlacements(length, blocked) {
  const placements = [];
  for (let row = 0; row < BS_ROWS; row += 1) {
    for (let column = 0; column <= BS_COLS - length; column += 1) {
      const cells = Array.from({ length }, (_, step) => row * BS_COLS + column + step);
      if (cells.every((cell) => !blocked.has(cell))) placements.push(cells);
    }
  }
  for (let row = 0; row <= BS_ROWS - length; row += 1) {
    for (let column = 0; column < BS_COLS; column += 1) {
      const cells = Array.from({ length }, (_, step) => (row + step) * BS_COLS + column);
      if (cells.every((cell) => !blocked.has(cell))) placements.push(cells);
    }
  }
  return placements;
}

function bsCentreDistance(index) {
  const row = Math.floor(index / BS_COLS);
  const column = index % BS_COLS;
  return Math.abs(row - (BS_ROWS - 1) / 2) + Math.abs(column - (BS_COLS - 1) / 2);
}

// Returns the cell to fire at on `board`, or null when every cell has been fired at.
// `board` is the target board: `shots` holds null, 'miss' or 'hit', and `ships` holds lengths.
export function battleshipShot(board, level, rng = Math.random) {
  const unshot = [];
  for (let index = 0; index < BS_SIZE; index += 1) {
    if (board.shots[index] === null) unshot.push(index);
  }
  if (!unshot.length) return null;

  const difficulty = normalizeLevel(level);
  if (difficulty === 'easy') return pick(unshot, rng);

  const sunk = bsSunkCells(board);
  const hits = [];
  for (let index = 0; index < BS_SIZE; index += 1) {
    if (board.shots[index] === 'hit' && !sunk.has(index)) hits.push(index);
  }

  if (difficulty === 'medium') {
    // Hunt until something is hit, then fire at its neighbours until that ship sinks.
    const targets = new Set();
    for (const hit of hits) {
      for (const neighbour of bsNeighbours(hit)) {
        if (board.shots[neighbour] === null) targets.add(neighbour);
      }
    }
    return pick(targets.size ? [...targets] : unshot, rng);
  }

  // Hard: score every cell by how many placements of the ships still afloat cover it.
  const blocked = new Set(sunk);
  for (let index = 0; index < BS_SIZE; index += 1) {
    if (board.shots[index] === 'miss') blocked.add(index);
  }
  const density = Array(BS_SIZE).fill(0);
  for (const length of bsRemainingLengths(board)) {
    for (const cells of bsPlacements(length, blocked)) {
      for (const cell of cells) {
        if (board.shots[cell] === null) density[cell] += 1;
      }
    }
  }
  // A hit that has not sunk yet tells us the ship is right next to it.
  for (const hit of hits) {
    for (const neighbour of bsNeighbours(hit)) {
      if (board.shots[neighbour] === null) density[neighbour] += 50;
    }
  }

  let bestScore = -1;
  let best = [];
  for (const cell of unshot) {
    if (density[cell] > bestScore) {
      bestScore = density[cell];
      best = [cell];
    } else if (density[cell] === bestScore) {
      best.push(cell);
    }
  }
  if (bestScore <= 0) return pick(unshot, rng);
  best.sort((a, b) => bsCentreDistance(a) - bsCentreDistance(b));
  return best[0];
}

// --- Memory match -----------------------------------------------------------------------------

const REMEMBER_CHANCE = { easy: 0.2, medium: 0.6, hard: 1 };

// The bot's memory: card index -> emoji it has seen there.
export function createBotMemory() {
  return new Map();
}

export function rememberCard(memory, level, index, emoji, rng = Math.random) {
  const chance = REMEMBER_CHANCE[normalizeLevel(level)];
  if (chance >= 1 || rng() < chance) memory.set(index, emoji);
}

// Picks the bot's two flips for this turn. Returns [first, second], or [first] when only one card
// is left to turn over. `state` has deck, matched and open, exactly like the Memory game state.
export function memoryBotTurn(state, memory, level, rng = Math.random) {
  const available = [];
  for (let index = 0; index < state.deck.length; index += 1) {
    if (!state.matched[index] && !state.open.includes(index)) available.push(index);
  }
  if (!available.length) return [];

  // Take a pair it already knows about.
  const byEmoji = new Map();
  for (const index of available) {
    const emoji = memory.get(index);
    if (emoji === undefined) continue;
    const list = byEmoji.get(emoji) ?? [];
    list.push(index);
    byEmoji.set(emoji, list);
  }
  for (const list of byEmoji.values()) {
    if (list.length >= 2) return [list[0], list[1]];
  }

  // Otherwise turn over a card it has not seen.
  const unknown = available.filter((index) => !memory.has(index));
  const first = pick(unknown.length ? unknown : available, rng);
  const firstEmoji = state.deck[first];
  rememberCard(memory, level, first, firstEmoji, rng);

  // It just saw the card, so it can take a match it remembers.
  const knownMatch = available.find((index) => index !== first && memory.get(index) === firstEmoji);
  if (knownMatch !== undefined) return [first, knownMatch];

  // No match known: turn over another card it has not seen.
  let rest = available.filter((index) => index !== first && !memory.has(index));
  if (!rest.length) rest = available.filter((index) => index !== first);
  if (!rest.length) return [first];
  const second = pick(rest, rng);
  rememberCard(memory, level, second, state.deck[second], rng);
  return [first, second];
}
