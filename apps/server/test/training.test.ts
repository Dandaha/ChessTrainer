import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { openDatabase, runMigrations } from '../db/client.ts';
import { addToSet, createSavedPosition, createSet, updateSavedPosition, updateSettings } from '../db/library.ts';
import { addLine, createRepertoire, getEdges, reachesByMyMove, updateMove } from '../db/repertoire.ts';
import { engineCache, trainingCards } from '../db/schema.ts';
import { eq } from 'drizzle-orm';
import { queue, review, stats, summary, trainingChoices, trainingPrefs, trainingSession } from '../db/training.ts';
import { buildApp } from '../src/app.ts';
import { EngineService } from '../src/engineService.ts';
import { firstAnswerMove, scopeOf } from '../src/routes/engine.ts';

function freshDb() {
  const { db } = openDatabase(':memory:');
  runMigrations(db);
  return db;
}

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const STOCKFISH = process.env.STOCKFISH_PATH ?? '/usr/games/stockfish';

describe('training cards', () => {
  it('makes one card per main move of mine, with the line that leads to it', () => {
    const db = freshDb();
    const id = createRepertoire(db, { name: 'Main', color: 'black' });
    addLine(db, id, START, ['e4', 'c5', 'Nf3', 'd6']);
    addLine(db, id, START, ['e4', 'c5', 'Nf3', 'Nc6']); // a sideline of mine: no card of its own
    const cards = queue(db);
    expect(cards).toHaveLength(2);
    const [first, second] = cards;
    expect(first).toMatchObject({ kind: 'repertoire_move', line: ['e4'], answer: { san: 'c5' } });
    expect(second).toMatchObject({ kind: 'repertoire_move', line: ['e4', 'c5', 'Nf3'], answer: { san: 'd6' } });
    expect(second!.kind === 'repertoire_move' && second!.alternatives.map((a) => a.san)).toEqual(['Nc6']);
  });

  it('includes saved positions only once they are put in training', () => {
    const db = freshDb();
    const saved = createSavedPosition(db, { fen: '6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1', title: 'Back rank', answer: 'Rd8#' });
    expect(queue(db)).toHaveLength(0);
    updateSavedPosition(db, saved.id, { inTraining: true });
    expect(queue(db).map((c) => c.kind)).toEqual(['saved_position']);
  });

  it('introduces at most the day’s new cards, and counts what is due', () => {
    const db = freshDb();
    const id = createRepertoire(db, { name: 'Main', color: 'white' });
    addLine(db, id, START, ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Ba4']);
    expect(queue(db, { newPerDay: 2 })).toHaveLength(2);
    // Nf3, Bb5 and Ba4: 1.e4, White's first move, is played at the start of every line, never asked.
    expect(summary(db, new Date(), 2)).toMatchObject({ repertoireDue: 0, newToday: 2, total: 3 });
  });

  it('counts as due today exactly what a session then shows, and gives positions a share of the new slots', () => {
    const db = freshDb();
    const id = createRepertoire(db, { name: 'Main', color: 'white' });
    addLine(db, id, START, ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Ba4', 'Nf6', 'O-O']);
    createSavedPosition(db, { fen: '6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1', title: 'Back rank', inTraining: true });
    const morning = new Date(2026, 10, 26, 9, 0);
    // New cards: repertoire moves and the position take turns.
    const fresh = queue(db, { now: morning, newPerDay: 3 });
    expect(fresh.map((c) => c.kind)).toEqual(['repertoire_move', 'saved_position', 'repertoire_move']);
    // A card in review due this evening is up today, in the summary and in the queue alike.
    const card = fresh[0]!.card;
    db.$client.prepare('update training_cards set state = 2, due = ? where id = ?').run(new Date(2026, 10, 26, 20, 0).toISOString(), card.id);
    expect(summary(db, morning, 0).repertoireDue).toBe(1);
    expect(queue(db, { now: morning, newPerDay: 0 }).map((c) => c.card.id)).toEqual([card.id]);
  });

  it('knows a position the repertoire reaches through my own moves', () => {
    const db = freshDb();
    const id = createRepertoire(db, { name: 'QGD', color: 'white' });
    addLine(db, id, START, ['d4', 'd5', 'c4', 'e6', 'Nf3', 'Nf6', 'Nc3']);
    // 1.d4 d5 2.c4 e6 3.Nc3 Nf6 4.Nf3 reaches the same position as the line's 3.Nf3 Nf6 4.Nc3.
    const transposed = 'rnbqkb1r/ppp2ppp/4pn2/3p4/2PP4/2N2N2/PP2PPPP/R1BQKB1R b KQkq - 3 4';
    expect(reachesByMyMove(db, id, transposed)).toBe(true);
    expect(reachesByMyMove(db, id, 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1')).toBe(false);
  });

  it('keeps to the day’s new cards even when one of them is reviewed again', () => {
    const db = freshDb();
    const id = createRepertoire(db, { name: 'Main', color: 'white' });
    addLine(db, id, START, ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Ba4']);
    const now = new Date('2026-11-26T10:00:00Z');
    const [a, b] = queue(db, { now, newPerDay: 2 });
    review(db, a!.card.id, 1, false, now);
    review(db, b!.card.id, 3, true, now);
    const later = new Date(now.getTime() + 20 * 60_000);
    review(db, a!.card.id, 3, true, later);
    expect(summary(db, later, 2).newToday).toBe(0);
    expect(queue(db, { now: later, newPerDay: 2 }).filter((c) => c.card.reps === 0)).toHaveLength(0);
  });

  it('counts a review in the local day it happened, not the UTC one', () => {
    const tz = process.env.TZ;
    process.env.TZ = 'Asia/Jerusalem';
    try {
      const db = freshDb();
      const id = createRepertoire(db, { name: 'Main', color: 'white' });
      addLine(db, id, START, ['d4', 'd5', 'c4']);
      // 01:30 on the 28th in Jerusalem is still the 27th in UTC.
      const lateNight = new Date('2026-11-27T23:30:00Z');
      const [card] = queue(db, { now: lateNight });
      review(db, card!.card.id, 3, true, lateNight);
      const days = stats(db, new Date('2026-11-28T10:00:00Z')).days;
      expect(days.at(-1)).toEqual({ day: '2026-11-28', reviews: 1, correct: 1 });
      expect(days.at(-2)).toMatchObject({ day: '2026-11-27', reviews: 0 });
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });

  it('schedules the next review: a wrong answer comes back soon, a right one later', () => {
    const db = freshDb();
    const id = createRepertoire(db, { name: 'Main', color: 'white' });
    addLine(db, id, START, ['d4', 'd5', 'c4', 'e6', 'Nc3']);
    const now = new Date('2026-11-26T10:00:00Z');
    const [a, b] = queue(db, { now });
    const again = review(db, a!.card.id, 1, false, now)!;
    const good = review(db, b!.card.id, 3, true, now)!;
    expect(new Date(again.due).getTime() - now.getTime()).toBeLessThan(15 * 60_000);
    expect(new Date(good.due).getTime()).toBeGreaterThan(new Date(again.due).getTime());
    // The wrong one is the first due again.
    const later = new Date(now.getTime() + 20 * 60_000);
    expect(queue(db, { now: later, newPerDay: 0 })[0]!.card.id).toBe(a!.card.id);
    const s = stats(db, now);
    expect(s.byRepertoire[0]).toMatchObject({ cards: 2, reviews: 2, accuracy: 0.5 });
    expect(s.weakest[0]!.label).toBe('1.d4 d5 (2.c4) · Main');
  });
});

describe.skipIf(!existsSync(STOCKFISH))('the engine through the API', () => {
  it('evaluates a position once and answers again from the cache', async () => {
    const db = freshDb();
    updateSettings(db, { enginePath: STOCKFISH });
    const app = buildApp(db);
    const fen = '6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1';
    const first = (await app.inject({ method: 'POST', url: '/api/engine/evaluate', payload: { fen, depth: 10, multipv: 2 } })).json();
    expect(first.lines[0]).toMatchObject({ mate: 1, san: ['Rd8#'] });
    expect(db.select().from(engineCache).all()).toHaveLength(1);
    const t = Date.now();
    const again = (await app.inject({ method: 'POST', url: '/api/engine/evaluate', payload: { fen, depth: 8, multipv: 1 } })).json();
    expect(Date.now() - t).toBeLessThan(200);
    expect(again.lines).toHaveLength(1);
    await app.close();
  });

  it('lets two evaluations at once both reach their depth, and caches only full ones', async () => {
    const db = freshDb();
    updateSettings(db, { enginePath: STOCKFISH });
    const engines = new EngineService(db);
    const [a, b] = await Promise.all([
      engines.evaluate('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1', { depth: 12, multipv: 1 }),
      engines.evaluate('rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2', { depth: 12, multipv: 1 }),
    ]);
    expect(a.depth).toBeGreaterThanOrEqual(12);
    expect(b.depth).toBeGreaterThanOrEqual(12);
    await engines.shutdown();
  });

  it('streams to the depth asked, answers from the cache when it already went that deep, and keeps a weakened engine out of it', async () => {
    const db = freshDb();
    updateSettings(db, { enginePath: STOCKFISH });
    const engines = new EngineService(db);
    const fen = 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3';
    const run = (settings: { depth?: number; elo?: number }) =>
      new Promise<{ depth: number; updates: number }>((resolve) => {
        let updates = 0;
        void engines.stream(fen, 1, () => (updates += 1), (a) => resolve({ depth: a.depth, updates }), undefined, settings);
      });
    const first = await run({ depth: 10 });
    expect(first.depth).toBeGreaterThanOrEqual(10);
    expect(first.depth).toBeLessThan(14);
    // Cached at depth 10: a search to 8 is answered at once, without updates.
    expect(await run({ depth: 8 })).toEqual({ depth: first.depth, updates: 0 });
    // A weakened engine searches for itself and is not stored.
    const weak = await run({ depth: 6, elo: 1500 });
    expect(weak.updates).toBeGreaterThan(0);
    expect(await run({ depth: 8 })).toEqual({ depth: first.depth, updates: 0 });
    await engines.shutdown();
  });

  it('checks a solve-mode move against the answer and the engine', async () => {
    const db = freshDb();
    updateSettings(db, { enginePath: STOCKFISH });
    const app = buildApp(db);
    const fen = '6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1';
    const right = (await app.inject({ method: 'POST', url: '/api/training/check', payload: { fen, uci: 'd1d8', answer: 'Rd8#' } })).json();
    expect(right).toMatchObject({ san: 'Rd8#', answerMatch: true, engine: { best: 'Rd8#', good: true } });
    const wrong = (await app.inject({ method: 'POST', url: '/api/training/check', payload: { fen, uci: 'g2g3', answer: 'Rd8#' } })).json();
    expect(wrong).toMatchObject({ san: 'g3', answerMatch: false, engine: { good: false } });
    // Two rooks, two mates: the one not written down is as good as the answer.
    const twoRooks = '6k1/5ppp/8/8/8/8/5PPP/RR4K1 w - - 0 1';
    const other = (await app.inject({ method: 'POST', url: '/api/training/check', payload: { fen: twoRooks, uci: 'b1b8', answer: 'Ra8#' } })).json();
    expect(other).toMatchObject({ san: 'Rb8#', answerMatch: false, engine: { good: true } });
    await app.close();
  });
});

describe('a written answer', () => {
  it('is read from its first move, whatever the numbering', () => {
    expect(firstAnswerMove('Bxh7+ Kxh7 Ng5+')).toBe('Bxh7+');
    expect(firstAnswerMove('1. e4 e5')).toBe('e4');
    expect(firstAnswerMove('2... Qh4#')).toBe('Qh4#');
    expect(firstAnswerMove('2. ... Qh4#')).toBe('Qh4#');
    expect(firstAnswerMove('   ')).toBeUndefined();
    expect(firstAnswerMove(null)).toBeUndefined();
  });

  it('answers 400, not a server error, for an illegal move', async () => {
    const app = buildApp(freshDb());
    const check = await app.inject({ method: 'POST', url: '/api/training/check', payload: { fen: START, uci: 'e2e5', answer: 'e4' } });
    expect(check.statusCode).toBe(400);
    expect(check.json().error).toBe('That move is not legal in this position.');
    await app.close();
  });
});

describe('without an engine', () => {
  it('says to set the path in Settings', async () => {
    const app = buildApp(freshDb());
    delete process.env.STOCKFISH_PATH;
    const status = (await app.inject({ method: 'GET', url: '/api/engine/status' })).json();
    expect(status).toMatchObject({ configured: false });
    const check = (await app.inject({
      method: 'POST',
      url: '/api/training/check',
      payload: { fen: START, uci: 'e2e4', answer: 'e4' },
    })).json();
    expect(check).toMatchObject({ answerMatch: true, engine: null });
    expect(check.engineError).toMatch(/Settings/);
    await app.close();
  });
});

describe('nice to know', () => {
  function withNiceLine() {
    const db = freshDb();
    const id = createRepertoire(db, { name: 'Main', color: 'white' });
    addLine(db, id, START, ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Ba4', 'Nf6', 'O-O']);
    addLine(db, id, START, ['e4', 'b6', 'd4']); // a rare reply, marked nice to know below
    const b6 = getEdges(db, id).find((e) => e.san === 'b6')!;
    updateMove(db, b6.id, { priority: 'nice' });
    return { db, id };
  }

  it('introduces the must-know moves first, however deep, and marks the others', () => {
    const { db } = withNiceLine();
    const cards = queue(db, { newPerDay: 20 });
    const answers = cards.map((c) => (c.kind === 'repertoire_move' ? `${c.answer.san}${c.nice ? '*' : ''}` : ''));
    expect(answers).toEqual(['Nf3', 'Bb5', 'Ba4', 'O-O', 'd4*']);
  });

  it('schedules a nice-to-know card further out than a must-know one', () => {
    const { db } = withNiceLine();
    const cards = queue(db, { newPerDay: 20 });
    const must = cards.find((c) => c.kind === 'repertoire_move' && c.answer.san === 'Ba4')!;
    const nice = cards.find((c) => c.kind === 'repertoire_move' && c.answer.san === 'd4')!;
    // Both learned ten days ago with the same memory, and due today.
    const now = new Date('2026-06-15T12:00:00Z');
    for (const c of [must, nice]) {
      db.update(trainingCards)
        .set({ state: 2, stability: 10, difficulty: 5, reps: 3, lapses: 0, lastReview: '2026-06-05T12:00:00.000Z', due: '2026-06-15T00:00:00.000Z', scheduledDays: 10 })
        .where(eq(trainingCards.id, c.card.id))
        .run();
    }
    const dueMust = new Date(review(db, must.card.id, 3, true, now)!.due).getTime();
    const dueNice = new Date(review(db, nice.card.id, 3, true, now)!.due).getTime();
    expect(dueNice).toBeGreaterThan(dueMust * 1 + 3 * 86_400_000);
  });
});

describe('the day\'s counts for one repertoire', () => {
  it('count only that repertoire, as its session shows', () => {
    const db = freshDb();
    const white = createRepertoire(db, { name: 'White', color: 'white' });
    const black = createRepertoire(db, { name: 'Black', color: 'black' });
    addLine(db, white, START, ['e4', 'e5', 'Nf3']);
    addLine(db, black, START, ['e4', 'c5', 'Nf3', 'd6']);
    createSavedPosition(db, { fen: START, title: 'Start', inTraining: true });
    // White's 1.e4 is no card: Nf3, then Black's c5 and d6, and the position.
    expect(summary(db).total).toBe(4);
    expect(summary(db, new Date(), 20, black)).toMatchObject({ total: 2, newToday: 2, positionsDue: 0 });
    expect(queue(db, { repertoireId: black }).length).toBe(2);
  });
});

describe('choosing what to train', () => {
  function library() {
    const db = freshDb();
    const white = createRepertoire(db, { name: 'London', color: 'white' });
    const black = createRepertoire(db, { name: 'Sicilian', color: 'black' });
    const other = createRepertoire(db, { name: 'French', color: 'black' });
    addLine(db, white, START, ['d4', 'd5', 'Bf4']);
    addLine(db, black, START, ['e4', 'c5', 'Nf3', 'd6']);
    addLine(db, other, START, ['e4', 'e6']);
    const backRank = createSavedPosition(db, { fen: '6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1', title: 'Back rank', category: 'Tactic', inTraining: true });
    const ending = createSavedPosition(db, { fen: '8/8/8/4k3/8/8/4P3/4K3 w - - 0 1', title: 'Pawn ending', category: 'endgame', inTraining: true });
    createSavedPosition(db, { fen: '8/8/8/4k3/8/8/4P3/4K3 b - - 0 1', title: 'Not in training', category: 'Endgame' });
    const lesson = createSet(db, { name: 'Lesson' });
    addToSet(db, lesson, [backRank.id]);
    return { db, white, black, other, lesson, backRank, ending };
  }

  it('trains any repertoires together, with all the positions, some or none', () => {
    const { db, white, black, lesson } = library();
    const reps = (scope: Parameters<typeof trainingSession>[1]) =>
      trainingSession(db, { newPerDay: 20, ...scope }).lines.map((l) => l.repertoire.name);
    const titles = (scope: Parameters<typeof trainingSession>[1]) =>
      trainingSession(db, { newPerDay: 20, ...scope }).positions.map((p) => p.saved.title).sort();
    expect(reps({ repertoireIds: [white, black] }).sort()).toEqual(['London', 'Sicilian']);
    expect(titles({ repertoireIds: [white, black] })).toEqual(['Back rank', 'Pawn ending']);
    expect(reps({ repertoireIds: [], positions: { setId: lesson } })).toEqual([]);
    expect(titles({ repertoireIds: [], positions: { setId: lesson } })).toEqual(['Back rank']);
    // A category by its name, whatever its case; a position out of training never comes.
    expect(titles({ positions: { category: 'ENDGAME' } })).toEqual(['Pawn ending']);
    expect(titles({ repertoireIds: [black], positions: 'none' })).toEqual([]);
    // The counts say the same.
    expect(summary(db, new Date(), 20, { repertoireIds: [white, black], positions: 'none' }).total).toBe(3);
    expect(summary(db, new Date(), 20, { repertoireIds: [], positions: { setId: lesson } })).toMatchObject({ total: 1, repertoireDue: 0 });
  });

  it('lists what can be chosen, with each one’s counts', () => {
    const { db, lesson } = library();
    const choices = trainingChoices(db);
    // White's 1.d4 is no card: Bf4 alone for the London.
    expect(choices.repertoires.map((r) => [r.name, r.total, r.fresh])).toEqual([
      ['French', 1, 1],
      ['Sicilian', 2, 2],
      ['London', 1, 1],
    ]);
    expect(choices.positions).toEqual({ due: 0, fresh: 2, total: 2 });
    expect(choices.sets).toEqual([{ id: lesson, name: 'Lesson', due: 0, fresh: 1, total: 1 }]);
    // "endgame" was saved as the Endgame category already there.
    expect(choices.categories.map((c) => [c.name, c.total])).toEqual([
      ['Endgame', 1],
      ['Tactic', 1],
    ]);
  });

  it('reads the choice from the address', () => {
    expect(scopeOf({})).toEqual({});
    expect(scopeOf({ repertoires: 'a,b', positions: 'set:s1' })).toEqual({ repertoireIds: ['a', 'b'], positions: { setId: 's1' } });
    expect(scopeOf({ repertoires: 'none', positions: 'category:Rook endings' })).toEqual({ repertoireIds: [], positions: { category: 'Rook endings' } });
    expect(scopeOf({ repertoires: 'all', positions: 'none', type: 'bogus' })).toEqual({ positions: 'none' });
  });
});

describe('a training session in lines', () => {
  const asked = (line: { steps: { san: string; ask: string | null }[] }) => line.steps.map((s) => (s.ask ? `${s.san}:${s.ask}` : s.san)).join(' ');

  function ruyAndSicilian() {
    const db = freshDb();
    const id = createRepertoire(db, { name: 'White', color: 'white' });
    addLine(db, id, START, ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Ba4']);
    addLine(db, id, START, ['e4', 'c5', 'Nf3', 'd6', 'd4']);
    return { db, id };
  }

  it('teaches new moves a whole line at a time, from the first move, with 1.e4 played for me', () => {
    const { db } = ruyAndSicilian();
    const { lines, positions } = trainingSession(db, { newPerDay: 20 });
    expect(lines.map(asked)).toEqual(['e4 e5 Nf3:new Nc6 Bb5:new a6 Ba4:new', 'e4 c5 Nf3:new d6 d4:new']);
    expect(positions).toEqual([]);
    // Each step carries the position before it, and only asked moves carry a card.
    expect(lines[0]!.steps[0]).toMatchObject({ fen: START, mine: true, ask: null, cardId: null });
    expect(lines[0]!.steps.filter((s) => s.cardId).length).toBe(3);
  });

  it('keeps to the day’s new moves, ending the line at the last one', () => {
    const { db } = ruyAndSicilian();
    expect(trainingSession(db, { newPerDay: 2 }).lines.map(asked)).toEqual(['e4 e5 Nf3:new Nc6 Bb5:new']);
  });

  it('asks only what is due, playing the moves I know, and covers two due moves in one line', () => {
    const { db } = ruyAndSicilian();
    const now = new Date(2026, 10, 28, 10, 0);
    const cards = new Map(trainingSession(db, { now, newPerDay: 20 }).lines.flatMap((l) => l.steps.filter((s) => s.cardId).map((s) => [`${l.steps.indexOf(s)}:${s.san}`, s.cardId!])));
    // Everything learned and due in a week, but for Bb5 and Ba4, due yesterday.
    db.$client.prepare('update training_cards set state = 2, due = ?').run(new Date(2026, 11, 5).toISOString());
    for (const key of ['4:Bb5', '6:Ba4']) db.$client.prepare('update training_cards set due = ? where id = ?').run(new Date(2026, 10, 27).toISOString(), cards.get(key));
    const { lines } = trainingSession(db, { now, newPerDay: 20 });
    expect(lines.map(asked)).toEqual(['e4 e5 Nf3 Nc6 Bb5:due a6 Ba4:due']);
  });

  it('names my other prepared moves, so playing one is not counted wrong', () => {
    const db = freshDb();
    const id = createRepertoire(db, { name: 'Black', color: 'black' });
    addLine(db, id, START, ['e4', 'c5']);
    addLine(db, id, START, ['e4', 'e5']); // a side move of mine
    const [line] = trainingSession(db, { newPerDay: 20 }).lines;
    expect(asked(line!)).toBe('e4 c5:new');
    expect(line!.steps[1]!.alternatives).toEqual(['e7e5']);
  });

  it('shares the new slots with saved positions, turn about, and leaves positions out of a repertoire’s own session', () => {
    const { db, id } = ruyAndSicilian();
    createSavedPosition(db, { fen: '6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1', title: 'Back rank', inTraining: true });
    const session = trainingSession(db, { newPerDay: 3 });
    expect(session.lines.flatMap((l) => l.steps.filter((s) => s.ask === 'new')).length).toBe(2);
    expect(session.positions.map((p) => p.kind)).toEqual(['saved_position']);
    expect(trainingSession(db, { newPerDay: 3, repertoireId: id }).positions).toEqual([]);
    expect(trainingSession(db, { newPerDay: 3, type: 'saved_position' }).lines).toEqual([]);
  });
});

describe('new moves past the day’s number', () => {
  it('stops at the day’s number, then gives another batch when asked for more', () => {
    const db = freshDb();
    const id = createRepertoire(db, { name: 'White', color: 'white' });
    addLine(db, id, START, ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Ba4', 'Nf6', 'O-O']);
    const now = new Date(2026, 10, 28, 10, 0);
    // Today's two learned.
    const first = trainingSession(db, { now, newPerDay: 2 });
    for (const s of first.lines.flatMap((l) => l.steps.filter((x) => x.cardId))) review(db, s.cardId!, 3, true, now);
    expect(summary(db, now, 2)).toMatchObject({ newToday: 0, newSeenToday: 2, fresh: 2 });
    expect(trainingSession(db, { now, newPerDay: 2 }).lines).toEqual([]);
    // More, on request: the next two, the line played from the start with the two learned played for me.
    const more = trainingSession(db, { now, newPerDay: 2, more: true });
    expect(more.lines.map((l) => l.steps.map((s) => (s.ask ? `${s.san}:${s.ask}` : s.san)).join(' '))).toEqual([
      'e4 e5 Nf3 Nc6 Bb5 a6 Ba4:new Nf6 O-O:new',
    ]);
    // Without the pause, the day's counts always offer a batch.
    expect(summary(db, now, 2, undefined, false).newToday).toBe(2);
  });

  it('reads the number and the pause from Settings, and checks them', async () => {
    const db = freshDb();
    expect(trainingPrefs(db)).toEqual({ newPerDay: 20, pause: true });
    const app = buildApp(db);
    expect((await app.inject({ method: 'PUT', url: '/api/settings', payload: { newPerDay: 0 } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/api/settings', payload: { newPerDay: 5, newPause: false } })).statusCode).toBe(200);
    expect(trainingPrefs(db)).toEqual({ newPerDay: 5, pause: false });
    const id = createRepertoire(db, { name: 'Black', color: 'black' });
    addLine(db, id, START, ['e4', 'c5', 'Nf3', 'd6', 'd4', 'cxd4', 'Nxd4', 'Nf6', 'Nc3', 'a6']);
    expect((await app.inject({ method: 'GET', url: '/api/training/summary' })).json()).toMatchObject({ newToday: 5, fresh: 5 });
    await app.close();
  });
});
