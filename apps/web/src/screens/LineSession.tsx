import { type MoveNode, createGame, displayComment, lineLabel, moveSpellings, playMove } from '@chess/chess-core';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { type TrainingLine, type TrainingStep, api } from '../api.ts';
import { Board, type DrawShape } from '../Board.tsx';
import { dialogOpen } from '../Dialogs.tsx';
import { SideDot, buttonClass } from '../components/ui.tsx';
import { typedMoveProblem } from '../moveText.ts';
import { OpeningLabel, useOpenings } from '../openings.tsx';
import { useWorkspace } from '../workspace.tsx';

/**
 * A training session in lines, as on Chessable. Each line is played from the first move: the
 * opponent's moves, and mine that are not due, are played for me; the session stops at each move it
 * asks. A new move is shown (arrow and comment) and played once. An asked move is graded by itself:
 * right is Good (Hard after a hint), wrong or shown is Again; a missed move is then played from the
 * arrow so the line goes on, and the line comes back at the end of the session asking only what was
 * missed (twice at most).
 */

export interface LineSessionResult {
  lines: number;
  /** Answers to moves asked for review (a missed move asked again at the end counts again), and the right ones. */
  asked: number;
  right: number;
  /** New moves learned. */
  learned: number;
}

type SessionLine = TrainingLine & { retry?: boolean };
/** Watching the line play; my move asked; a new move to learn; a missed move to play from the arrow. */
type Phase = 'watch' | 'ask' | 'learn' | 'correct' | 'done';
interface Feedback {
  tone: 'good' | 'bad' | 'note';
  text: string;
}

const DELAY = { mine: 280, theirs: 450, fast: 140, betweenLines: 1100 };
/** How often a missed move comes back at the end of the session. */
const MAX_RETRIES = 2;

export function LineSession({
  lines: initial,
  onEnd,
}: {
  lines: TrainingLine[];
  /** The lines are done, or (`stopped`) the session was stopped: the rest of it is not wanted now. */
  onEnd(result: LineSessionResult, stopped: boolean): void;
}) {
  const ws = useWorkspace();
  const [lines, setLines] = useState<SessionLine[]>(initial);
  const [at, setAt] = useState({ line: 0, step: 0 });
  const [node, setNode] = useState<MoveNode>(() => createGame(initial[0]?.steps[0]?.fen).root);
  const [phase, setPhase] = useState<Phase>('watch');
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [hint, setHint] = useState(false);
  const [typed, setTyped] = useState('');
  // A move being checked for a transposition: the board waits for the answer.
  const [checking, setChecking] = useState(false);
  const [tally, setTally] = useState<LineSessionResult>({ lines: 0, asked: 0, right: 0, learned: 0 });
  const tallyNow = useRef(tally);
  tallyNow.current = tally;
  // The steps missed in the line on screen, and how often each card has come back already.
  const missed = useRef<number[]>([]);
  const retries = useRef(new Map<string, number>());
  const ended = useRef(false);

  const line = lines[at.line];
  const step: TrainingStep | undefined = line?.steps[at.step];
  const color = line?.repertoire.color ?? 'white';
  const openings = useOpenings();
  const opening = useMemo(() => (line && openings ? openings.classifyOpening(line.steps.map((s) => s.fen)) : null), [line, openings]);

  const finish = useCallback(
    (stopped: boolean) => {
      if (ended.current) return;
      ended.current = true;
      onEnd(tallyNow.current, stopped);
    },
    [onEnd],
  );

  const record = (s: TrainingStep, rating: 1 | 2 | 3, correct: boolean) => {
    if (s.cardId) void api.review(s.cardId, rating, correct).catch((e: Error) => ws.toast(e.message, true));
  };

  // The line plays itself up to each asked move; at its end, on to the next one.
  useEffect(() => {
    if (!line) {
      finish(false);
      return;
    }
    if (!step) {
      setPhase('done');
      const timer = window.setTimeout(() => {
        let next = lines;
        const again = retryOf(line, missed.current, retries.current);
        if (again) {
          next = [...lines, again];
          setLines(next);
        }
        missed.current = [];
        setTally((t) => ({ ...t, lines: t.lines + 1 }));
        const following = next[at.line + 1];
        if (following) setNode(createGame(following.steps[0]!.fen).root);
        setFeedback(null);
        setAt({ line: at.line + 1, step: 0 });
      }, DELAY.betweenLines);
      return () => window.clearTimeout(timer);
    }
    if (step.ask === null) {
      setPhase('watch');
      // Far from the next question the line runs quickly; near it, at a pace that can be followed.
      const toAsk = line.steps.slice(at.step).findIndex((s) => s.ask);
      const delay = toAsk > 4 ? DELAY.fast : step.mine ? DELAY.mine : DELAY.theirs;
      const timer = window.setTimeout(() => {
        setNode((n) => playMove(n, step.san));
        setAt((a) => ({ ...a, step: a.step + 1 }));
      }, delay);
      return () => window.clearTimeout(timer);
    }
    setHint(false);
    setPhase(step.ask === 'new' ? 'learn' : 'ask');
  }, [at, line, step]);

  const miss = (why: string) => {
    if (!step) return;
    record(step, 1, false);
    setTally((t) => ({ ...t, asked: t.asked + 1 }));
    missed.current.push(at.step);
    setPhase('correct');
    setFeedback({ tone: 'bad', text: `${why} The move is ${step.san}: play it to go on.` });
  };

  const onMove = async (from: string, to: string, promotion?: string) => {
    if (!step || checking || (phase !== 'ask' && phase !== 'learn' && phase !== 'correct')) {
      setNode((n) => ({ ...n }));
      return;
    }
    let played: MoveNode;
    try {
      played = playMove(node, promotion ? { from, to, promotion } : { from, to });
    } catch {
      setNode({ ...node });
      return;
    }
    if (played.uci === step.uci) {
      if (phase === 'ask') {
        record(step, hint ? 2 : 3, true);
        setTally((t) => ({ ...t, asked: t.asked + 1, right: t.right + 1 }));
        setFeedback({ tone: 'good', text: hint ? `${step.san}, with a hint.` : `${step.san}, right.` });
      } else if (phase === 'learn') {
        record(step, 3, true);
        setTally((t) => ({ ...t, learned: t.learned + 1 }));
        setFeedback({ tone: 'good', text: `Learned ${step.san}. It comes back for review.` });
      } else setFeedback(null);
      setNode(played);
      setAt((a) => ({ ...a, step: a.step + 1 }));
      return;
    }
    // Not the move: the board goes back to where it was.
    setNode({ ...node });
    if (phase !== 'ask') {
      setFeedback({ tone: 'note', text: `Play ${step.san}, the move the arrow shows.` });
      return;
    }
    // Another move I have prepared here is not wrong, but this line goes on with the main one.
    if (step.alternatives.includes(played.uci)) {
      setFeedback({ tone: 'note', text: `${played.san} is your other move here. This line goes on with your main move: try again.` });
      return;
    }
    // A move into a position my repertoire reaches by my own moves is a transposition: not wrong either.
    setChecking(true);
    const reaches = await api
      .repertoireReaches(line!.repertoire.id, played.fen)
      .then((r) => r.reaches)
      .catch(() => false);
    setChecking(false);
    if (reaches) {
      setFeedback({ tone: 'note', text: `${played.san} transposes into your repertoire, but this line goes on with your move here: try again.` });
      return;
    }
    miss(`${played.san} is not your move here.`);
  };

  const showAnswer = () => phase === 'ask' && miss('Shown.');
  const takeHint = () => phase === 'ask' && setHint(true);

  // A layout effect: the keys work from the moment a question shows.
  useLayoutEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (dialogOpen() || (event.target as HTMLElement | null)?.tagName === 'INPUT') return;
      if (event.key === 'Escape') finish(true);
      const key = event.key.toLowerCase();
      if (key === 'h') takeHint();
      if (key === 's') showAnswer();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const playTyped = () => {
    const text = typed.trim();
    if (!text) return;
    for (const t of moveSpellings(text)) {
      try {
        const m = playMove(node, t);
        setTyped('');
        void onMove(m.uci.slice(0, 2), m.uci.slice(2, 4), m.uci[4]);
        return;
      } catch {
        // the next spelling
      }
    }
    ws.toast(typedMoveProblem(node.fen, text), true);
  };

  if (!line) return null;
  const waiting = phase === 'ask' || phase === 'learn' || phase === 'correct';
  const arrow = step && (phase === 'learn' || phase === 'correct') ? step.uci : null;
  const shapes: DrawShape[] = arrow
    ? [{ orig: arrow.slice(0, 2) as DrawShape['orig'], dest: arrow.slice(2, 4) as DrawShape['orig'], brush: 'green' }]
    : hint && step
      ? [{ orig: step.uci.slice(0, 2) as DrawShape['orig'], brush: 'green' }]
      : [];
  const playedSoFar = line.steps.slice(0, at.step).map((s, i) => ({ ply: i + 1, san: s.san }));
  const askedHere = line.steps.filter((s) => s.ask).length;
  const askedDone = line.steps.slice(0, at.step).filter((s) => s.ask).length;
  const missedTotal = tally.asked - tally.right;

  return (
    <div className="flex h-full flex-col" data-overlay>
      <div className="flex items-center gap-4 border-b border-line bg-surface px-5 py-2 text-sm">
        <span className="shrink-0 font-semibold">Training</span>
        <span className="shrink-0 whitespace-nowrap tabular-nums text-muted">
          Line {Math.min(at.line + 1, lines.length)} of {lines.length}
          {tally.asked > 0 && ` · ${tally.right} right${missedTotal ? `, ${missedTotal} missed` : ''}`}
          {tally.learned > 0 && ` · ${tally.learned} learned`}
        </span>
        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-surface-2">
          <div className="h-full bg-accent transition-[width] duration-300" style={{ width: `${(at.line / lines.length) * 100}%` }} />
        </div>
        <button type="button" className="shrink-0 whitespace-nowrap text-muted hover:text-text" onClick={() => finish(true)}>
          Stop <kbd>Esc</kbd>
        </button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col items-center-safe justify-center-safe gap-6 overflow-auto p-6 md:flex-row md:items-start">
        <Board node={node} orientation={color} autoShapes={shapes} viewOnly={!waiting || checking} onMove={(f, t, p) => void onMove(f, t, p)} onShapes={() => {}} />
        <div className="w-full max-w-sm space-y-4 md:rounded-xl md:border md:border-line md:bg-surface md:p-4">
          <div className="space-y-1">
            <p className="flex items-center gap-2 text-sm text-muted">
              <SideDot color={color} />
              <span className="min-w-0 truncate">{line.repertoire.name}</span>
              {line.retry && <span className="shrink-0 rounded-full bg-accent-soft px-2 py-0.5 text-xs font-medium text-accent">Again</span>}
            </p>
            {opening && <OpeningLabel opening={opening} className="block truncate text-sm" />}
          </div>
          <p className="min-h-10 text-sm text-muted">{lineLabel(playedSoFar) || 'Starting position'}</p>

          <div aria-live="polite" className="space-y-2">
            {phase === 'watch' && <h2 className="text-xl font-semibold text-muted">Playing the line…</h2>}
            {phase === 'ask' && <h2 className="text-xl font-semibold">Your move</h2>}
            {phase === 'learn' && step && (
              <>
                <h2 className="text-xl font-semibold">New move: play {step.san}</h2>
                {step.comment && <p className="text-sm">{displayComment(step.comment)}</p>}
              </>
            )}
            {phase === 'done' && <h2 className="text-xl font-semibold">{missed.current.length ? 'Line done: it comes back at the end.' : 'Line done.'}</h2>}
            {feedback && (
              <p className={`text-sm ${feedback.tone === 'good' ? 'text-accent' : feedback.tone === 'bad' ? 'text-danger' : 'text-text'}`}>{feedback.text}</p>
            )}
            {phase === 'correct' && step?.comment && <p className="text-sm">{displayComment(step.comment)}</p>}
          </div>

          {waiting && (
            <input
              aria-label="Type your move"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.stopPropagation();
                  playTyped();
                }
              }}
              placeholder="Or type it, e.g. Nf3"
              className="w-full rounded-md border border-field bg-surface px-2.5 py-1.5 text-sm outline-none focus:border-accent"
            />
          )}
          {phase === 'ask' && (
            <div className="flex flex-wrap gap-2 text-sm">
              <button type="button" className={buttonClass} disabled={hint} onClick={takeHint} title="Marks the piece to move; a right answer then comes back a little sooner">
                Hint <kbd>H</kbd>
              </button>
              <button type="button" className={buttonClass} onClick={showAnswer} title="Shows the move; it counts as missed and comes back at the end">
                Show answer <kbd>S</kbd>
              </button>
            </div>
          )}
          <p className="text-xs text-muted">
            {askedHere > 0 && `This line asks ${askedHere} move${askedHere === 1 ? '' : 's'}${askedDone ? `, ${askedDone} done` : ''}. `}
            The moves you know are played for you.
          </p>
        </div>
      </div>
    </div>
  );
}

/** A line missed somewhere, to play again at the end: asking only the missed moves, each twice at most. */
function retryOf(line: SessionLine, missed: number[], retries: Map<string, number>): SessionLine | null {
  const again = missed.filter((i) => {
    const id = line.steps[i]?.cardId;
    if (!id) return false;
    const times = retries.get(id) ?? 0;
    if (times >= MAX_RETRIES) return false;
    retries.set(id, times + 1);
    return true;
  });
  if (!again.length) return null;
  const last = Math.max(...again);
  return {
    ...line,
    retry: true,
    steps: line.steps.slice(0, last + 1).map((s, i) => ({ ...s, ask: again.includes(i) ? 'due' : null })),
  };
}
