import { type Color, type MoveNode, answerLine, createGame, markedAnswerLine, describeGameEnd, gameEnd, lineLabel, moveSpellings, playMove } from '@chess/chess-core';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { dialogOpen } from '../Dialogs.tsx';
import {
  type PositionCardDetail,
  type QueueSummary,
  type SavedPosition,
  type TrainingChoices,
  type TrainingLine,
  type TrainingScopeQuery,
  type TrainingStats,
  api,
  useServerOnline,
} from '../api.ts';
import { Board, type DrawShape } from '../Board.tsx';
import { Markdown } from '../components/Markdown.tsx';
import { Empty, PageHeader, SideDot, buttonClass, primaryClass } from '../components/ui.tsx';
import { readPref, writePref } from '../storage.ts';
import { navigate, useRoute } from '../router.ts';
import { LineDrill } from '../components/LineDrill.tsx';
import { LineSession, type LineSessionResult } from './LineSession.tsx';
import { useWorkspace } from '../workspace.tsx';
import { typedMoveProblem } from '../moveText.ts';

/** How a review is recorded: 1 Again, 2 Hard, 3 Good, 4 Easy. The result decides it, not a button. */
type Grade = 1 | 2 | 3 | 4;

/** A saved position solved as practice (a set, on demand): no review card is behind it. */
interface PracticeCard {
  kind: 'saved_position';
  card: null;
  saved: SavedPosition;
}

/**
 * What to train (Training's "What to train"), kept for next time: every repertoire or some, and the
 * saved positions in training, all of them, none, `set:<id>` or `category:<name>`.
 */
interface Scope {
  repertoires: 'all' | string[];
  positions: string;
}
const SCOPE_KEY = 'training-scope';

function storedScope(): Scope {
  const stored = readPref(SCOPE_KEY) as Partial<Scope> | undefined;
  const reps = stored?.repertoires;
  return {
    repertoires: Array.isArray(reps) && reps.every((id) => typeof id === 'string') ? reps : 'all',
    positions: typeof stored?.positions === 'string' ? stored.positions : 'all',
  };
}

/** A scope as the server reads it; what no longer exists (a repertoire, a set) is left out. */
function scopeQuery(scope: Scope, choices: TrainingChoices | null): TrainingScopeQuery {
  const known = choices ? new Set(choices.repertoires.map((r) => r.id)) : null;
  const reps = scope.repertoires === 'all' ? null : scope.repertoires.filter((id) => !known || known.has(id));
  return {
    repertoires: reps === null ? undefined : reps.length ? reps.join(',') : 'none',
    positions: positionsChoice(scope, choices) === 'all' ? undefined : positionsChoice(scope, choices),
  };
}

/** The positions chosen, or all of them when the set or category chosen holds none in training any more. */
function positionsChoice(scope: Scope, choices: TrainingChoices | null): string {
  const p = scope.positions;
  if (!choices || p === 'all' || p === 'none') return p;
  if (p.startsWith('set:')) return choices.sets.some((set) => set.id === p.slice(4)) ? p : 'all';
  if (p.startsWith('category:')) return choices.categories.some((c) => c.name.toLowerCase() === p.slice(9).toLowerCase()) ? p : 'all';
  return 'all';
}

/** How the last session went: its lines, then its positions. */
type Run = LineSessionResult & { stopped: boolean; positions?: { asked: number; right: number } };

/** Saved positions only: repertoire moves are trained in lines (LineSession). */
type SessionCard = PositionCardDetail | PracticeCard;

/** How one position of a practice session went: right the first time, or not. */
interface SolveResult {
  saved: SavedPosition;
  right: boolean;
}

/** The outcome of one card, before grading. */
interface Outcome {
  correct: boolean;
  /**
   * Nothing could judge the move: no answer is saved and Stockfish gave no verdict. In practice the
   * person then says whether they had it.
   */
  unjudged?: boolean;
  suggested: Grade;
  message: string;
  detail?: string;
  /** The right move, drawn on the board. */
  arrow?: string;
  /** What "Show solution" reveals for a saved position: the answer line, and its first move to draw. */
  solution?: { text: string; uci?: string };
}

/** The first move of a written answer ("2. ... Qh4#" → "Qh4#"); move numbers and dots are not moves. */
function firstAnswerMove(answer: string): string | undefined {
  return answer
    .trim()
    .split(/\s+/)
    .map((token) => token.replace(/^\d+\.+/, ''))
    .find((token) => token && !/^\.+$/.test(token));
}

/** A move in SAN from a position as UCI, or undefined when it is not legal there. */
function uciOf(fen: string, san: string | undefined): string | undefined {
  if (!san) return undefined;
  try {
    return playMove(createGame(fen).root, san).uci;
  } catch {
    return undefined;
  }
}

export function TrainingScreen() {
  const route = useRoute();
  const repertoireId = route.params.get('repertoire') ?? undefined;
  const drill = route.params.get('drill');
  const solveSet = route.params.get('set');
  const [summary, setSummary] = useState<QueueSummary | null>(null);
  const [stats, setStats] = useState<TrainingStats | null>(null);
  // A session under way: its lines first, then its positions, then (today's new cards learned, more
  // waiting) the question whether to go on; and how the last one went.
  const [session, setSession] = useState<{
    lines: TrainingLine[];
    positions: PositionCardDetail[];
    stage: 'lines' | 'positions' | 'checkpoint';
    /** One per session: a batch straight after another starts afresh, not inside the one before. */
    id: number;
  } | null>(null);
  const [lastRun, setLastRun] = useState<Run | null>(null);
  const [error, setError] = useState<string | null>(null);

  // What to train: as chosen last time, or (from a repertoire's "Train this repertoire") that one.
  const [scope, setScopeState] = useState<Scope>(() => (repertoireId ? { repertoires: [repertoireId], positions: 'none' } : storedScope()));
  const [choices, setChoices] = useState<TrainingChoices | null>(null);
  const setScope = (next: Scope) => {
    setScopeState(next);
    writePref(SCOPE_KEY, next);
    // The address no longer names one repertoire: a reload keeps this choice.
    if (repertoireId) navigate('training');
  };
  useEffect(() => {
    if (repertoireId) {
      const next = { repertoires: [repertoireId], positions: 'none' };
      setScopeState(next);
      writePref(SCOPE_KEY, next);
    }
  }, [repertoireId]);
  const asked = scopeQuery(scope, choices);
  const askedKey = JSON.stringify(asked);

  const refresh = useCallback(() => {
    setError(null);
    api.trainingSummary(asked).then(setSummary).catch((e: Error) => setError(e.message));
    api.trainingChoices().then(setChoices).catch(() => {});
    api.trainingStats().then(setStats).catch(() => {});
  }, [askedKey]);
  useEffect(refresh, [refresh]);
  // Lost and found again: the counts come back by themselves. While it is lost the banner at the
  // bottom says so; the page does not say it a second time.
  const online = useServerOnline();
  useEffect(() => {
    if (online && error) refresh();
  }, [online]);

  /** A session: today's, or (`more`) another batch of new cards past the day's number. */
  const start = async (more = false) => {
    try {
      const next = await api.trainingSession({ ...asked, more });
      if (!more) setLastRun(null);
      if (!next.lines.length && !next.positions.length) endSession();
      else setSession({ ...next, stage: next.lines.length ? 'lines' : 'positions', id: Date.now() });
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const endSession = () => {
    setSession(null);
    refresh();
  };
  /**
   * A session done (not stopped). Today's new cards all learned and more waiting: ask before going on,
   * as each one brings reviews over the coming days; with the pause off in Settings, go on. A session
   * that taught nothing new does not go on by itself (its new cards could not be reached).
   */
  const afterSession = async (finished: NonNullable<typeof session>) => {
    const counts = await api.trainingSummary(asked).catch(() => null);
    const taughtNew = finished.lines.some((l) => l.steps.some((s) => s.ask === 'new')) || finished.positions.some((p) => p.card.state === 0);
    if (!counts || counts.fresh === 0) endSession();
    else if (counts.pause && counts.newToday === 0) {
      setSummary(counts);
      setSession({ lines: [], positions: [], stage: 'checkpoint', id: finished.id });
    } else if (!counts.pause && taughtNew) void start(true);
    else endSession();
  };
  // Another choice of what to train: a session under way for the one before ends.
  useEffect(() => setSession(null), [askedKey]);

  if (drill) {
    return (
      <LineDrill
        key={`${drill}|${route.params.get('line') ?? ''}`}
        repertoireId={drill}
        guide={route.params.get('line')?.split(',').filter(Boolean) ?? []}
        // Back where the drill was started from.
        onEnd={() => navigate(route.params.get('from') === 'training' ? 'training' : `repertoire/${drill}`)}
      />
    );
  }

  if (solveSet) return <SetSolve key={solveSet} setId={solveSet} />;

  if (session?.stage === 'lines') {
    return (
      <LineSession
        key={session.id}
        lines={session.lines}
        onEnd={(result, stopped) => {
          setLastRun({ ...result, stopped });
          // Stopped: the whole session ends, positions and all; done: the positions follow.
          if (stopped) endSession();
          else if (session.positions.length) setSession({ ...session, stage: 'positions' });
          else void afterSession(session);
        }}
      />
    );
  }
  if (session?.stage === 'positions') {
    // The positions' own Stop ends the session too; done, the same question follows as after lines.
    return (
      <Session
        key={session.id}
        cards={session.positions}
        onEnd={(results, stopped) => {
          const positions = { asked: results.length, right: results.filter((r) => r.right).length };
          setLastRun((run) => ({ ...(run ?? { lines: 0, asked: 0, right: 0, learned: 0 }), stopped, positions }));
          if (stopped) endSession();
          else void afterSession(session);
        }}
      />
    );
  }
  // Anything to choose from at all; and, with one repertoire chosen, its lines to drill as practice.
  const anything = choices ? choices.positions.total > 0 || choices.repertoires.some((r) => r.total > 0) : (summary?.total ?? 0) > 0;
  const chosenRepertoires = asked.repertoires === undefined ? (choices?.repertoires.map((r) => r.id) ?? []) : asked.repertoires === 'none' ? [] : asked.repertoires.split(',');
  const drillId = chosenRepertoires.length === 1 ? chosenRepertoires[0] : undefined;
  const drillButton = drillId && (
    <button type="button" className={buttonClass} onClick={() => navigate(`training?drill=${drillId}&from=training`)} title="Whole lines from the first move, as practice">
      Drill lines
    </button>
  );

  if (session?.stage === 'checkpoint' && summary) {
    const seen = summary.newSeenToday;
    return (
      <div className="flex h-full flex-col">
        <PageHeader title="Training" />
        <div className="mx-auto w-full max-w-xl space-y-4 p-6">
          {lastRun && <LastRun run={lastRun} />}
          <section className="space-y-3 rounded-xl border border-line bg-surface p-5">
            <h2 className="text-lg font-semibold">
              That’s {seen} new {seen === 1 ? 'move' : 'moves'} today
            </h2>
            <p className="text-sm text-muted">
              Each new move comes back for review over the coming days, so learning more now makes the next sessions
              longer. {summary.fresh} more {summary.fresh === 1 ? 'is' : 'are'} waiting.
            </p>
            <div className="flex flex-wrap gap-2">
              {/* Focused: Enter goes on, as the question is asked. */}
              <button type="button" autoFocus className={primaryClass} onClick={() => void start(true)}>
                Keep learning
              </button>
              <button type="button" className={buttonClass} onClick={endSession}>
                Stop here
              </button>
            </div>
          </section>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <PageHeader title="Training" />
      <div className="mx-auto w-full max-w-4xl space-y-8 p-6">
        {error && online && (
          <Empty>
            {error}{' '}
            <button type="button" className="font-medium text-accent hover:underline" onClick={refresh}>
              Try again
            </button>
          </Empty>
        )}
        {lastRun && <LastRun run={lastRun} />}
        {summary && (
          <section className="space-y-4 rounded-xl border border-line bg-surface p-5">
            <h2 className="text-lg font-semibold">Today</h2>
            {anything && choices && <ScopePicker choices={choices} scope={scope} onChange={setScope} />}
            {!anything ? (
              <div className="space-y-3">
                <p className="text-sm text-muted">
                  Nothing to train yet. Your main-line moves become cards as soon as a repertoire has them, and saved
                  positions join when you tick “In training” (or add a whole set from the Positions screen).
                </p>
                <div className="flex flex-wrap gap-2">
                  <button type="button" className={buttonClass} onClick={() => navigate('repertoire')}>
                    Build a repertoire
                  </button>
                  <button type="button" className={buttonClass} onClick={() => navigate('positions')}>
                    Save positions
                  </button>
                </div>
              </div>
            ) : summary.total === 0 ? (
              <p className="text-sm text-muted">
                {asked.repertoires === 'none' && asked.positions === 'none'
                  ? 'Choose a repertoire or positions to train.'
                  : 'Nothing to train in what is chosen: choose more above.'}
              </p>
            ) : (
              <>
                <QueueLine summary={summary} />
                {summary.repertoireDue + summary.positionsDue + summary.newToday === 0 ? (
                  <div className="space-y-3">
                    <p className="text-sm text-muted">
                      All done for today: each card comes back on the day it is due.
                      {summary.fresh > 0 &&
                        ` You have learned ${summary.newSeenToday} new today; ${summary.fresh} more ${summary.fresh === 1 ? 'is' : 'are'} waiting, and each one adds reviews over the coming days.`}
                      {drillId ? ' Drilling lines is practice, any time.' : ''}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {summary.fresh > 0 && (
                        <button type="button" className={buttonClass} onClick={() => void start(true)}>
                          Learn more
                        </button>
                      )}
                      {drillButton}
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    <button type="button" className={primaryClass} onClick={() => void start()}>
                      Start training
                    </button>
                    {drillButton}
                  </div>
                )}
              </>
            )}
          </section>
        )}
        {stats && <Stats stats={stats} />}
      </div>
    </div>
  );
}

/** How the last session went: "Session done: 3 lines, 7 of 8 answers right, 5 new moves learned, 2 of 3 positions solved." */
function LastRun({ run }: { run: Run }) {
  const positions = run.positions?.asked ?? 0;
  if (run.asked + run.learned + positions === 0) return null;
  const parts = [
    run.lines > 0 && `${run.lines} line${run.lines === 1 ? '' : 's'}`,
    run.asked > 0 && `${run.right} of ${run.asked} answer${run.asked === 1 ? '' : 's'} right`,
    run.learned > 0 && `${run.learned} new move${run.learned === 1 ? '' : 's'} learned`,
    positions > 0 && `${run.positions!.right} of ${positions} position${positions === 1 ? '' : 's'} solved`,
  ].filter(Boolean);
  return (
    <p role="status" className="rounded-xl bg-accent-soft px-5 py-3 text-sm">
      {run.stopped ? 'Session stopped: ' : 'Session done: '}
      {parts.join(', ')}.
    </p>
  );
}

/**
 * What to train now: any of the repertoires (each a toggle, with what it has due), and the saved
 * positions in training, all, none, or those of one set or one category.
 */
function ScopePicker({ choices, scope, onChange }: { choices: TrainingChoices; scope: Scope; onChange(scope: Scope): void }) {
  const all = choices.repertoires.map((r) => r.id);
  const chosen = new Set(scope.repertoires === 'all' ? all : scope.repertoires.filter((id) => all.includes(id)));
  const setRepertoires = (ids: Set<string>) => onChange({ ...scope, repertoires: all.every((id) => ids.has(id)) ? 'all' : all.filter((id) => ids.has(id)) });
  const toggle = (id: string) => {
    const next = new Set(chosen);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setRepertoires(next);
  };
  const positions = positionsChoice(scope, choices);
  const row = 'flex flex-wrap items-center gap-2';
  const label = 'w-24 shrink-0 text-sm text-muted';
  const counts = (c: { due: number; fresh: number }) => `${c.due} to review, ${c.fresh} new`;
  return (
    <div className="space-y-3 border-b border-line pb-4" role="group" aria-label="What to train">
      {choices.repertoires.length > 0 && (
        <div className={row}>
          <span className={label}>Repertoires</span>
          {choices.repertoires.map((r) => {
            const on = chosen.has(r.id);
            return (
              <button
                key={r.id}
                type="button"
                aria-pressed={on}
                onClick={() => toggle(r.id)}
                title={`${r.name}: ${counts(r)}`}
                className={`inline-flex max-w-64 items-center gap-1.5 rounded-full border px-3 py-1 text-sm ${
                  on ? 'border-accent bg-accent-soft text-text' : 'border-line text-muted hover:bg-surface-2 hover:text-text'
                }`}
              >
                <SideDot color={r.color} />
                <span className="truncate">{r.name}</span>
                {r.due > 0 && <span className="shrink-0 text-xs tabular-nums text-muted">{r.due.toLocaleString('en')}</span>}
              </button>
            );
          })}
          <span className="text-xs text-muted">
            <button type="button" className="hover:text-text hover:underline" onClick={() => setRepertoires(new Set(all))}>
              All
            </button>
            {' · '}
            <button type="button" className="hover:text-text hover:underline" onClick={() => setRepertoires(new Set())}>
              None
            </button>
          </span>
        </div>
      )}
      <div className={row}>
        <span className={label}>Positions</span>
        {choices.positions.total > 0 ? (
          <select
            aria-label="Positions to train"
            value={positions}
            onChange={(e) => onChange({ ...scope, positions: e.target.value })}
            className="rounded-md border border-field bg-bg px-2 py-1 text-sm"
          >
            <option value="all">All in training ({choices.positions.total.toLocaleString('en')})</option>
            <option value="none">None</option>
            {choices.sets.length > 0 && (
              <optgroup label="One set">
                {choices.sets.map((set) => (
                  <option key={set.id} value={`set:${set.id}`}>
                    {set.name} ({set.total.toLocaleString('en')})
                  </option>
                ))}
              </optgroup>
            )}
            {choices.categories.length > 0 && (
              <optgroup label="One category">
                {choices.categories.map((c) => (
                  <option key={c.name} value={`category:${c.name}`}>
                    {c.name} ({c.total.toLocaleString('en')})
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        ) : (
          <span className="text-sm text-muted">
            None in training yet: tick “In training” on a position, or add a whole set or list with “Add to training” on the Positions screen.
          </span>
        )}
      </div>
    </div>
  );
}

/** "12 to review (8 repertoire, 4 positions) · 20 new to learn." */
export function QueueLine({ summary }: { summary: QueueSummary }) {
  const due = summary.repertoireDue + summary.positionsDue;
  const which =
    summary.repertoireDue && summary.positionsDue
      ? ` (${summary.repertoireDue} repertoire, ${summary.positionsDue} position${summary.positionsDue === 1 ? '' : 's'})`
      : '';
  return (
    <p>
      {due ? `${due} to review${which}` : 'Nothing to review'}
      {summary.newToday > 0 && <span className="text-muted"> · {summary.newToday} new to learn</span>}.
    </p>
  );
}

function Stats({ stats }: { stats: TrainingStats }) {
  const max = Math.max(1, ...stats.days.map((d) => d.reviews));
  const pct = (n: number | null) => (n === null ? '–' : `${Math.round(n * 100)}%`);
  return (
    <section className="space-y-4">
      <h2 className="font-semibold">Last two weeks</h2>
      {stats.days.every((d) => !d.reviews) && <p className="text-sm text-muted">No reviews yet: your first session shows here.</p>}
      <div className="flex h-24 items-end gap-1" aria-label="Reviews per day">
        {stats.days.map((d) => (
          <div key={d.day} className="flex flex-1 flex-col items-center gap-1" title={`${d.day}: ${d.reviews} reviews, ${d.correct} right`}>
            <div className="w-full rounded-t-sm bg-accent" style={{ height: `${Math.max(2, (d.reviews / max) * 80)}px`, opacity: d.reviews ? 1 : 0.25 }} />
            <span className="text-[10px] text-muted">{d.day.slice(8)}</span>
          </div>
        ))}
      </div>
      <table className="w-full text-sm">
        <thead className="text-left text-xs text-muted">
          <tr>
            <th className="py-1">Trained</th>
            <th className="w-20 pl-4 text-right">Cards</th>
            <th className="w-20 pl-4 text-right">Reviews</th>
            <th className="w-20 pl-4 text-right">Right</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {stats.byRepertoire.map((r) => (
            <tr key={r.id}>
              <td className="py-1.5 [overflow-wrap:anywhere]">
                {r.color === 'white' ? '♔' : '♚'} {r.name}
              </td>
              <td className="pl-4 text-right tabular-nums">{r.cards}</td>
              <td className="pl-4 text-right tabular-nums">{r.reviews}</td>
              <td className="pl-4 text-right tabular-nums">{pct(r.accuracy)}</td>
            </tr>
          ))}
          <tr>
            <td className="py-1.5">Saved positions</td>
            <td className="pl-4 text-right tabular-nums">{stats.positions.cards}</td>
            <td className="pl-4 text-right tabular-nums">{stats.positions.reviews}</td>
            <td className="pl-4 text-right tabular-nums">{pct(stats.positions.accuracy)}</td>
          </tr>
        </tbody>
      </table>
      {stats.weakest.length > 0 && (
        <div className="space-y-1">
          <h3 className="text-sm font-semibold">Missed most often</h3>
          <ul className="space-y-0.5 text-sm">
            {stats.weakest.map((w) => (
              <li key={w.cardId} className="flex justify-between gap-3">
                <span className="truncate">{w.label}</span>
                <span className="shrink-0 tabular-nums text-muted">
                  {pct(w.accuracy)} of {w.reviews}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

/** A board node for a position, to show on the training board. */
function at(fen: string, uci = '', ply = 0): MoveNode {
  return { ...createGame(fen).root, id: `${fen}|${uci}`, uci, ply };
}

function Session({
  cards: initial,
  onEnd,
  practice,
}: {
  cards: SessionCard[];
  /**
   * With what each position came to, in practice (training records its grades as it goes); `stopped`
   * when the session was stopped before its end.
   */
  onEnd(results: SolveResult[], stopped: boolean): void;
  /** Solving a set as practice: nothing is scheduled, and Next takes the place of the grades. */
  practice?: { name: string };
}) {
  const ws = useWorkspace();
  // The session's cards; one graded Again joins the end to be asked again, as in Anki and Chessable.
  const [cards, setCards] = useState(initial);
  const [index, setIndex] = useState(0);
  const [node, setNode] = useState<MoveNode | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [checking, setChecking] = useState(false);
  const [right, setRight] = useState(0);
  const [results, setResults] = useState<SolveResult[]>([]);
  const [typed, setTyped] = useState('');
  // A card answered wrong stays wrong for scheduling, even when "Try again" then finds the move.
  const [failed, setFailed] = useState(false);
  const [showSolution, setShowSolution] = useState(false);
  // A hint asked for (the piece to move is marked): a right answer then counts as Hard, not Good.
  const [hint, setHint] = useState(false);
  // A position whose answer is a line: how many of its moves are played, and the opponent's reply
  // on its way to the board.
  const [progress, setProgress] = useState(0);
  const [replying, setReplying] = useState(false);
  const timers = useRef<number[]>([]);
  // The card on screen, once graded: a double click or a key pressed twice records one review, not two.
  const graded = useRef<number | null>(null);
  const card = cards[index];
  const solution = useMemo(() => (card?.kind === 'saved_position' ? answerLine(card.saved.fen, card.saved.answer) : []), [card]);
  const multi = solution.length > 1;
  // The line as written in the answer, its marks kept ("1.Re8+! Rxe8 2.Rxe8#"), to show.
  const marks = useMemo(() => (card?.kind === 'saved_position' ? markedAnswerLine(card.saved.fen, card.saved.answer).map((m) => m.mark) : []), [card]);
  const written = (from: number, to = solution.length) =>
    lineLabel(solution.slice(from, to).map((n, i) => ({ ply: n.ply, san: n.san + (marks[from + i] ?? '') })));
  /** The position before the solution's move number `p` (0: the saved position itself). */
  const positionBefore = (p: number) => (p === 0 ? at(card!.saved.fen) : solution[p - 1]!);

  // Show the card.
  useEffect(() => {
    timers.current.forEach(clearTimeout);
    timers.current = [];
    setOutcome(null);
    setFailed(false);
    setShowSolution(false);
    setProgress(0);
    setReplying(false);
    setHint(false);
    graded.current = null;
    if (!card) return;
    const start = at(card.saved.fen);
    setNode(start);
    // A mate or stalemate saved as a position: there is no move to find, so it says so and goes on.
    const end = gameEnd([start]);
    if (end && (end.kind === 'checkmate' || end.kind === 'stalemate')) {
      setOutcome({ correct: true, suggested: 3, message: `Nothing to find here: ${describeGameEnd(end)}`, detail: 'This position has no legal moves.' });
    }
  }, [card, index]);

  const color: Color = card ? card.saved.sideToSolve : 'white';
  const ready = !!card && !!node;

  const grade = useCallback(
    async (g: Grade) => {
      if (!card || !outcome || card.card === null || graded.current === index) return;
      graded.current = index;
      const correct = outcome.correct && !failed;
      await api.review(card.card.id, g, correct).catch((e: Error) => ws.toast(e.message, true));
      if (correct) setRight((r) => r + 1);
      // How each position went the first time it came, for the session's summary.
      const done = results.some((r) => r.saved.id === card.saved.id) ? results : [...results, { saved: card.saved, right: correct }];
      setResults(done);
      const again = g === 1 && cards.filter((c) => c.card?.id === card.card.id).length < 3;
      // Reviewed now, so no longer new: it comes back to be answered, not shown (learn mode is once).
      if (again) setCards((list) => [...list, { ...card, card: { ...card.card, state: card.card.state === 0 ? 1 : card.card.state } }]);
      if (index + 1 >= cards.length + (again ? 1 : 0)) onEnd(done, false);
      else {
        // The answer goes with its card, in the same step: the next card never shows the last one's.
        setOutcome(null);
        setIndex(index + 1);
      }
    },
    [card, outcome, failed, index, cards, onEnd, ws, results],
  );

  /** Practice: this position is done (`gotIt`: right the first time); on to the next, or the end. */
  const next = useCallback(
    (gotIt: boolean) => {
      if (!card || card.kind !== 'saved_position') return;
      const done = [...results, { saved: card.saved, right: gotIt }];
      setResults(done);
      if (gotIt) setRight((r) => r + 1);
      if (index + 1 >= cards.length) onEnd(done, false);
      else {
        setOutcome(null);
        setIndex(index + 1);
      }
    },
    [card, results, index, cards, onEnd],
  );

  /** Stop the session (Esc, Stop): a position answered but not yet moved on from still counts. */
  const stop = () => {
    const answered = practice && outcome && !outcome.unjudged && card?.kind === 'saved_position' && !results.some((r) => r.saved === card.saved);
    onEnd(answered ? [...results, { saved: card.saved, right: outcome.correct && !failed }] : results, true);
  };

  /** Back to the position for another go; the card is already counted as missed. */
  const tryAgain = useCallback(() => {
    if (!card) return;
    setFailed(true);
    setShowSolution(false);
    setOutcome(null);
    // A line goes on from the move that was missed, not from the beginning.
    setNode(multi ? positionBefore(progress) : at(card.saved.fen));
  }, [card, multi, progress]);

  // A layout effect: the listener for a new state is in place when the state shows, so a key pressed
  // the moment a result appears reaches it, not the listener of the state before.
  useLayoutEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (dialogOpen()) return;
      if (event.key === 'Escape') stop();
      if (!outcome) return;
      const key = event.key.toLowerCase();
      if (outcome.unjudged) {
        if (key === 'y') next(true);
        if (key === 'n') next(false);
        return;
      }
      if (!outcome.correct && key === 't') tryAgain();
      if (!outcome.correct && key === 's' && outcome.solution) setShowSolution(true);
      if (practice) {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          next(outcome.correct && !failed);
        }
        return;
      }
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        void grade(suggestedGrade(outcome));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [outcome, grade, onEnd, tryAgain, next, practice, results, failed]);

  const onMove = async (from: string, to: string, promotion?: string) => {
    // While Stockfish checks the answer, the board waits: a second move would land on the card.
    if (!card || !node || outcome || !ready || checking || replying) return;
    let played: MoveNode;
    try {
      played = playMove(node, promotion ? { from, to, promotion } : { from, to });
    } catch {
      setNode({ ...node });
      return;
    }
    setNode(played);
    if (multi) {
      await playSolutionMove(played);
      return;
    }
    setChecking(true);
    try {
      const result = await api.checkMove(card.saved.fen, played.uci, card.saved.answer);
      if (practice && !card.saved.answer?.trim() && !result.engine) {
        setOutcome({
          correct: false,
          unjudged: true,
          suggested: 1,
          message: `You played ${result.san}.`,
          detail: `No answer is saved for this position. ${engineVerdict(result, card.saved.fen)}`.trim(),
        });
        return;
      }
      // Right when it is the written answer, or when Stockfish finds it as good: a second mate, or
      // another move that wins as much, counts, as on Lichess and ChessTempo.
      const engineGood = result.engine?.good === true;
      const correct = result.answerMatch === true || engineGood;
      // A saved answer that is no move of this position is not quoted as one; Stockfish judged instead.
      const answer = answerLine(card.saved.fen, card.saved.answer).length ? card.saved.answer?.trim() : undefined;
      const best = result.engine?.best;
      setOutcome({
        correct,
        suggested: correct && !failed ? 3 : 1,
        solution: answer
          ? { text: `Answer: ${answer}`, uci: uciOf(card.saved.fen, firstAnswerMove(answer)) }
          : best
            ? { text: `Stockfish plays ${best}.`, uci: uciOf(card.saved.fen, best) }
            : undefined,
        message: correct && failed ? `Right this time: ${result.san}.` :
          result.answerMatch === true
            ? `Right: ${result.san} is your answer.`
            : result.answerMatch === false && answer
              ? engineGood
                ? `${result.san} works too (your answer was ${card.saved.answer}).`
                : `Your answer was ${card.saved.answer}; you played ${result.san}.`
              : `You played ${result.san}.`,
        detail: engineVerdict(result, card.saved.fen),
      });
    } catch (e) {
      ws.toast((e as Error).message, true);
    } finally {
      setChecking(false);
    }
  };

  /** A move in a position whose answer is a line: the line's move goes on (the reply plays itself). */
  async function playSolutionMove(played: MoveNode) {
    if (!card || card.kind !== 'saved_position' || !node) return;
    const expected = solution[progress]!;
    const whole = written(0);
    const finish = () =>
      setOutcome({
        correct: true,
        suggested: failed ? 1 : 3,
        message: failed
          ? 'Solved this time.'
          : `Solved: the whole line, ${Math.ceil(solution.length / 2)} move${Math.ceil(solution.length / 2) === 1 ? '' : 's'}.`,
        detail: whole,
      });
    if (played.uci === expected.uci) {
      const reply = solution[progress + 1];
      if (!reply) return finish();
      setReplying(true);
      timers.current.push(
        window.setTimeout(() => {
          setNode(reply);
          setReplying(false);
          if (progress + 2 >= solution.length) finish();
          else setProgress(progress + 2);
        }, 450),
      );
      return;
    }
    // Another move: as good as the line's, by Stockfish, still counts (the drill ends there, since the
    // written line no longer applies).
    setChecking(true);
    try {
      const result = await api.checkMove(node.fen, played.uci, expected.san);
      const rest = solution.slice(progress);
      const solutionShown = { text: `The line: ${written(progress)}`, uci: expected.uci };
      setOutcome(
        result.engine?.good
          ? {
              correct: true,
              suggested: failed ? 1 : 2,
              message: `${result.san} works too; the line goes ${expected.san}.`,
              detail: engineVerdict(result, node.fen),
              solution: solutionShown,
            }
          : {
              correct: false,
              suggested: 1,
              message: progress === 0 ? `The answer starts ${expected.san}, not ${result.san}.` : `The line goes on ${expected.san}, not ${result.san}.`,
              detail: engineVerdict(result, node.fen),
              solution: solutionShown,
            },
      );
    } catch (e) {
      ws.toast((e as Error).message, true);
    } finally {
      setChecking(false);
    }
  }

  if (!card || !node) {
    return (
      <div className="mx-auto max-w-md p-10 text-center">
        <p className="mb-4 text-lg">Nothing due right now.</p>
        <button type="button" className={primaryClass} onClick={() => onEnd(results, false)}>
          Back
        </button>
      </div>
    );
  }

  /** The move to find now: the next move of the position's answer. */
  const expectedMove: { san: string; uci: string } | undefined = solution.length ? solution[progress] : undefined;
  /** The grade the result gives: a hint used makes a right answer Hard. */
  const suggestedGrade = (o: Outcome): Grade => (hint && o.correct && o.suggested > 2 ? 2 : o.suggested);
  const showAnswer = () => {
    if (!expectedMove) return;
    setFailed(true);
    const rest = solution.slice(progress);
    setOutcome({
      correct: false,
      suggested: 1,
      message: rest.length > 1 ? `The line: ${written(progress)}.` : `The move is ${expectedMove.san}${marks[progress] ?? ''}.`,
      arrow: expectedMove.uci,
    });
  };

  const shown = outcome?.arrow ?? (showSolution ? outcome?.solution?.uci : undefined);
  const arrows: DrawShape[] = shown
    ? [{ orig: shown.slice(0, 2) as DrawShape['orig'], dest: shown.slice(2, 4) as DrawShape['orig'], brush: 'green' }]
    : hint && !outcome && expectedMove
      ? [{ orig: expectedMove.uci.slice(0, 2) as DrawShape['orig'], brush: 'green' }]
      : [];

  return (
    <div className="flex h-full flex-col" data-overlay>
      <div className="flex items-center gap-4 border-b border-line bg-surface px-5 py-2 text-sm">
        <span className="min-w-0 truncate font-semibold" title={practice?.name || undefined}>
          {practice ? `Solving${practice.name ? ` “${practice.name}”` : ''}` : 'Training'}
        </span>
        <span className="shrink-0 whitespace-nowrap tabular-nums text-muted">
          {index + 1} / {cards.length} · {right} right
        </span>
        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-surface-2">
          <div className="h-full bg-accent" style={{ width: `${(index / cards.length) * 100}%` }} />
        </div>
        <button type="button" className="shrink-0 whitespace-nowrap text-muted hover:text-text" onClick={() => stop()}>
          Stop <kbd>Esc</kbd>
        </button>
      </div>
      {/* The board, and beside it the prompt in a card level with the board's top, as on puzzle sites. */}
      <div className="flex min-h-0 flex-1 flex-col items-center-safe justify-center-safe gap-6 overflow-auto p-6 md:flex-row md:items-start">
        <Board node={node} orientation={color} autoShapes={arrows} viewOnly={!ready || !!outcome} onMove={(f, t, p) => void onMove(f, t, p)} onShapes={() => {}} />
        <div className="w-full max-w-sm space-y-4 md:rounded-xl md:border md:border-line md:bg-surface md:p-4">
          <p className="text-sm text-muted">
            {practice ? 'Practice: your review schedule is not changed.' : `Saved position${card.card?.state === 0 ? ' · new' : ''}`}
          </p>
          <h2 className="text-xl font-semibold [overflow-wrap:anywhere]">{card.saved.title}</h2>
          <p>
            {card.saved.sideToSolve === 'white' ? 'White' : 'Black'} to play.{' '}
            {multi ? `Find the line: move ${Math.floor(progress / 2) + 1} of ${Math.ceil(solution.length / 2)}.` : 'Find the move.'}
          </p>
          {multi && progress > 0 && <p className="text-sm text-muted">{written(0, progress)}</p>}
          {ready && !outcome && (
            <input
              aria-label="Type your move"
              autoFocus
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Enter' || !typed.trim()) return;
                e.stopPropagation();
                const text = typed.trim();
                for (const t of moveSpellings(text)) {
                  try {
                    const m = playMove(node, t);
                    setTyped('');
                    void onMove(m.uci.slice(0, 2), m.uci.slice(2, 4), m.uci[4]);
                    return;
                  } catch {
                    // try the next spelling
                  }
                }
                ws.toast(typedMoveProblem(node.fen, text), true);
              }}
              placeholder="Or type it, e.g. Nf3"
              className="w-full rounded-md border border-field bg-surface px-2.5 py-1.5 text-sm outline-none focus:border-accent"
            />
          )}
          {/* Not sure: a hint marks the piece to move; the answer shows the move, and the card counts
              as missed. */}
          {ready && !outcome && expectedMove && (
            <div className="flex flex-wrap gap-2 text-sm">
              <button type="button" className={buttonClass} disabled={hint} onClick={() => setHint(true)} title="Marks the piece to move; a right answer then comes back a little sooner">
                Hint
              </button>
              <button type="button" className={buttonClass} onClick={showAnswer} title="Shows the move; the card counts as missed">
                Show answer
              </button>
            </div>
          )}
          {checking && <p className="text-sm text-muted">Checking with Stockfish…</p>}
          {outcome && (
            <div className={`space-y-2 rounded-xl border p-4 ${outcome.unjudged ? 'border-line' : outcome.correct ? 'border-accent' : 'border-danger'}`}>
              <p className={`font-semibold ${outcome.unjudged ? '' : outcome.correct ? 'text-accent' : 'text-danger'}`}>{outcome.message}</p>
              {outcome.detail && <p className="text-sm">{outcome.detail}</p>}
              {showSolution && outcome.solution && <p className="text-sm font-medium">{outcome.solution.text}</p>}
              {!outcome.correct && !outcome.unjudged && (
                <div className="flex flex-wrap gap-2">
                  <button type="button" className={buttonClass} onClick={tryAgain}>
                    Try again <kbd>T</kbd>
                  </button>
                  {outcome.solution && !showSolution && (
                    <button type="button" className={buttonClass} onClick={() => setShowSolution(true)}>
                      Show solution <kbd>S</kbd>
                    </button>
                  )}
                </div>
              )}
              {card.kind === 'saved_position' && (card.saved.keyIdea || card.saved.notesMd) && (
                <div className="space-y-1 border-t border-line pt-2 text-sm">
                  {card.saved.keyIdea && <p>{card.saved.keyIdea}</p>}
                  {card.saved.notesMd && <Markdown text={card.saved.notesMd} fen={card.saved.fen} />}
                </div>
              )}
              {outcome.unjudged ? (
                <div className="space-y-2 pt-1">
                  <p className="text-sm font-medium">Did you have it?</p>
                  <div className="flex flex-wrap gap-2">
                    <button type="button" className={primaryClass} onClick={() => next(true)}>
                      I had it <kbd>Y</kbd>
                    </button>
                    <button type="button" className={buttonClass} onClick={() => next(false)}>
                      I missed it <kbd>N</kbd>
                    </button>
                  </div>
                </div>
              ) : practice ? (
                <div className="pt-1">
                  <button type="button" className={primaryClass} onClick={() => next(outcome.correct && !failed)}>
                    {index + 1 >= cards.length ? 'Finish' : 'Next'} <kbd>Enter</kbd>
                  </button>
                </div>
              ) : (
                // Graded by the result, as the lines are: right is Good (Hard after a hint), missed is Again.
                <div className="pt-1">
                  <button type="button" className={primaryClass} onClick={() => void grade(suggestedGrade(outcome))}>
                    {index + 1 >= cards.length ? 'Finish' : 'Next'} <kbd>Enter</kbd>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Solving a set on demand: its positions one after another in the set's order, each checked as in
 * training (the written answer, or a move Stockfish finds as good), as practice: nothing is
 * scheduled. The end says how it went and offers the missed positions again.
 */
function SetSolve({ setId }: { setId: string }) {
  const [name, setName] = useState('');
  const [all, setAll] = useState<SavedPosition[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A round: the positions to solve this time (the whole set, or the ones missed), numbered so that
  // each round starts afresh.
  const [round, setRound] = useState<{ n: number; items: SavedPosition[] }>({ n: 0, items: [] });
  const [results, setResults] = useState<SolveResult[] | null>(null);
  const back = useCallback(() => navigate(`positions?set=${setId}`), [setId]);

  useEffect(() => {
    // The server lists up to 500 saves at a time; a set is not expected to be bigger.
    api
      .savedPositions({ setId, limit: 5000 })
      .then((d) => {
        setAll(d.positions);
        setRound({ n: 0, items: d.positions });
      })
      .catch((e: Error) => setError(e.message));
    api
      .sets()
      .then((sets) => setName(sets.find((s) => s.id === setId)?.name ?? ''))
      .catch(() => {});
  }, [setId]);

  const cards = useMemo<PracticeCard[]>(() => round.items.map((saved) => ({ kind: 'saved_position', card: null, saved })), [round]);
  const again = (items: SavedPosition[]) => {
    setResults(null);
    setRound((r) => ({ n: r.n + 1, items }));
  };

  useLayoutEffect(() => {
    if (!results) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') back();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [results, back]);

  if (error || (all && all.length === 0)) {
    return (
      <div className="mx-auto max-w-md space-y-4 p-10 text-center">
        <p className="text-lg">{error ?? 'This set has no positions to solve yet.'}</p>
        <button type="button" className={primaryClass} onClick={back}>
          Back to the set
        </button>
      </div>
    );
  }
  if (!all) return <p className="p-10 text-center text-muted">Loading the set…</p>;

  if (!results) {
    return (
      <Session
        key={round.n}
        cards={cards}
        practice={{ name }}
        onEnd={(done) => (done.length ? setResults(done) : back())}
      />
    );
  }

  const firstTime = results.filter((r) => r.right).length;
  const missed = results.filter((r) => !r.right).map((r) => r.saved);
  return (
    <div className="mx-auto max-w-lg space-y-5 p-10">
      <div className="space-y-1">
        <p className="min-w-0 truncate text-sm text-muted" title={name || undefined}>
          {name ? `Solving “${name}”` : 'Solving a set'}
        </p>
        <h2 className="text-xl font-semibold">
          {firstTime === results.length && results.length === round.items.length
            ? results.length === 1
              ? 'Right the first time.'
              : `All ${results.length} right the first time.`
            : `${firstTime} of ${results.length} right the first time.`}
        </h2>
        {results.length < round.items.length && (
          <p className="text-sm text-muted">
            Stopped after {results.length} of {round.items.length} positions.
          </p>
        )}
      </div>
      {missed.length > 0 && (
        <div className="space-y-1">
          <p className="text-sm font-medium">Missed</p>
          <ul className="list-disc space-y-0.5 pl-5 text-sm">
            {missed.map((saved) => (
              <li key={saved.id}>{saved.title}</li>
            ))}
          </ul>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {missed.length > 0 && (
          <button type="button" autoFocus className={primaryClass} onClick={() => again(missed)}>
            Again: the {missed.length === 1 ? 'one' : missed.length} missed
          </button>
        )}
        <button type="button" autoFocus={missed.length === 0} className={missed.length ? buttonClass : primaryClass} onClick={() => again(all)}>
          Again: the whole set
        </button>
        <button type="button" className={buttonClass} onClick={back}>
          Back to the set <kbd>Esc</kbd>
        </button>
      </div>
    </div>
  );
}

/**
 * Stockfish's view of the move, in words. Scores come from White's side; they are turned to the
 * mover's side, so "gives away the win" is said only when a win really turns into something less.
 */
function engineVerdict(result: Awaited<ReturnType<typeof api.checkMove>>, fen: string): string {
  const engine = result.engine;
  if (!engine) return result.engineError ? `No engine check: ${result.engineError}` : '';
  if (engine.good) return `Stockfish agrees${engine.best && engine.best !== result.san ? ` (its first choice is ${engine.best})` : ''}.`;
  const side = fen.split(' ')[1] === 'b' ? -1 : 1;
  const best = engine.bestScore * side;
  const played = engine.playedScore * side;
  const MATE = 50;
  if (best >= MATE && played >= 3) return `Stockfish prefers ${engine.best}, which mates; ${result.san} still wins, more slowly.`;
  if (best >= 2 && played < 1) return `Stockfish prefers ${engine.best}; ${result.san} gives away the win.`;
  if (best > -1 && played <= -2) return `Stockfish prefers ${engine.best}; ${result.san} loses.`;
  return `Stockfish prefers ${engine.best}; ${result.san} costs ${Math.min(engine.loss, 9.9).toFixed(1)} pawns.`;
}
