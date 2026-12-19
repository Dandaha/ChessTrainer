import { type Game, addMove, createGame } from '@chess/chess-core';
import { useEffect, useRef, useState } from 'react';
import { type SavedPosition, type SavedPositionFilters, api } from '../api.ts';
import { Board } from '../Board.tsx';
import { useDialog } from '../Dialogs.tsx';
import { OpeningLabel, useOpenings } from '../openings.tsx';
import { Markdown } from './Markdown.tsx';

const control = 'rounded-md border border-line px-3 py-1.5 hover:bg-surface-2 disabled:opacity-30 disabled:hover:bg-transparent';

/**
 * Saved positions one at a time, full screen: a big board whose pieces can be moved to try a line
 * (R puts them back), the key idea and answer hidden until revealed, and the next or previous
 * position a key away. Present mode (a set shown to someone) gives the title alone and keeps the
 * notes with the idea; the view of a list shows openly what the position's details show openly:
 * the source, category, difficulty, tags, opening and notes.
 */
export function PositionViewer({
  heading,
  current,
  index,
  total,
  onIndex,
  onClose,
  closeLabel,
  details = false,
  active,
}: {
  heading: string;
  /** The position at `index`; undefined while it loads. */
  current: SavedPosition | undefined;
  index: number;
  total: number;
  onIndex(index: number): void;
  onClose(): void;
  closeLabel: string;
  details?: boolean;
  /** Whether the keys are the viewer's (not while a dialog is open over it). */
  active(): boolean;
}) {
  const [revealed, setRevealed] = useState(false);
  const [game, setGame] = useState<Game | null>(null);
  const [nodeId, setNodeId] = useState<string | null>(null);
  const openings = useOpenings();

  const reset = () => {
    if (!current) return;
    const fresh = createGame(current.fen);
    setGame(fresh);
    setNodeId(fresh.root.id);
  };
  // Each position starts fresh: its own pieces, its idea hidden (set as it is shown, not an effect
  // later, so a key pressed at once finds it so).
  const [shownId, setShownId] = useState<string | undefined>(undefined);
  if (current?.id !== shownId) {
    setShownId(current?.id);
    setRevealed(false);
    const fresh = current ? createGame(current.fen) : null;
    setGame(fresh);
    setNodeId(fresh?.root.id ?? null);
  }

  const go = (to: number) => onIndex(Math.max(0, Math.min(to, total - 1)));

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!active() || event.ctrlKey || event.metaKey || event.altKey) return;
      // Enter and Space on a focused button press that button, not the viewer's keys too.
      const onControl = Boolean((event.target as Element | null)?.closest?.('button, a, input, select, textarea'));
      const key = event.key.toLowerCase();
      if (event.key === 'Escape') onClose();
      else if (event.key === 'ArrowRight' || event.key === 'PageDown' || (event.key === ' ' && !onControl)) go(index + 1);
      else if (event.key === 'ArrowLeft' || event.key === 'PageUp') go(index - 1);
      else if (event.key === 'Home') go(0);
      else if (event.key === 'End') go(total - 1);
      else if ((event.key === 'Enter' && !onControl) || key === 'i') setRevealed((r) => !r);
      else if (key === 'r') reset();
      else return;
      event.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const node = game && current ? (findById(game, nodeId) ?? game.root) : null;
  const opening = details && current && openings ? openings.openingAt(current.fen) : null;
  const facts = current
    ? [current.category, current.difficulty ? '★'.repeat(current.difficulty) : null, ...current.tags.map((t) => `#${t}`)].filter(Boolean)
    : [];
  const hidden = current && (details ? current.keyIdea || current.answer : true);

  return (
    <div className="flex h-full flex-col bg-bg" data-overlay>
      <div className="flex items-center gap-4 px-6 py-3 text-sm text-muted">
        <span className="min-w-0 truncate" title={heading}>
          {heading}
        </span>
        <span className="shrink-0 whitespace-nowrap tabular-nums">
          {(index + 1).toLocaleString('en')} / {total.toLocaleString('en')}
        </span>
        <button type="button" className="ml-auto shrink-0 rounded-md border border-line px-2.5 py-1 hover:bg-surface-2 lg:order-last" onClick={onClose}>
          {closeLabel}
        </button>
        <span className="hidden shrink-0 lg:inline">
          <kbd>←</kbd> <kbd>→</kbd> move between positions · <kbd>Enter</kbd> reveal · <kbd>R</kbd> reset · <kbd>Esc</kbd> leave
        </span>
      </div>
      {/* Centred when it fits, scrollable from the top when it does not (a narrow window). */}
      <div className="flex min-h-0 flex-1 flex-col items-center-safe justify-center-safe gap-8 overflow-auto px-6 pb-6 md:flex-row">
        {current && node ? (
          <Board
            node={node}
            orientation={current.sideToSolve}
            onMove={(from, to, promotion) => {
              try {
                setNodeId(addMove(node, promotion ? { from, to, promotion } : { from, to }).id);
              } catch {
                setNodeId(node.id);
              }
            }}
            onShapes={(arrows, highlights) => {
              node.arrows = arrows;
              node.highlights = highlights;
            }}
          />
        ) : (
          <p className="text-muted">Loading…</p>
        )}
        {current && (
          // Narrower beside the board in a small window, so the board keeps most of the room.
          <div className="w-full max-w-md space-y-4 md:max-w-64 lg:max-w-md">
            <h1 className="text-2xl font-semibold [overflow-wrap:anywhere]">{current.title}</h1>
            <div className="space-y-1">
              <p className="text-muted">
                {current.sideToSolve === 'white' ? 'White' : 'Black'} to play.
                {details && current.sourceLabel && <span className="[overflow-wrap:anywhere]"> From {current.sourceLabel}.</span>}
              </p>
              {opening && <OpeningLabel opening={opening} className="block text-sm text-muted" />}
              {details && facts.length > 0 && <p className="text-sm text-muted [overflow-wrap:anywhere]">{facts.join(' · ')}</p>}
            </div>
            {details && current.notesMd && (
              <div className="max-h-[40vh] overflow-y-auto rounded-xl border border-line bg-surface p-4 text-sm">
                <Markdown text={current.notesMd} fen={current.fen} />
              </div>
            )}
            {hidden &&
              (revealed ? (
                <div className="space-y-3 rounded-xl border border-line bg-surface p-4">
                  {current.keyIdea && <p className="text-lg">{current.keyIdea}</p>}
                  {current.answer && <p className="font-semibold text-accent">{current.answer}</p>}
                  {!details && current.notesMd && <Markdown text={current.notesMd} fen={current.fen} />}
                  {!current.keyIdea && !current.answer && !current.notesMd && <p className="text-muted">No idea written for this one yet.</p>}
                </div>
              ) : (
                <button type="button" onClick={() => setRevealed(true)} className="rounded-xl border border-dashed border-line px-4 py-3 text-muted hover:text-text">
                  {details ? 'Show the key idea and answer (Enter)' : 'Reveal the idea (Enter)'}
                </button>
              ))}
            <div className="flex gap-2">
              <button type="button" disabled={index === 0} onClick={() => go(index - 1)} className={control}>
                ← Previous
              </button>
              <button type="button" disabled={index >= total - 1} onClick={() => go(index + 1)} className={control}>
                Next →
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/** How many positions the list view asks for at a time: a list is gone through, not loaded whole. */
const PAGE = 100;

/**
 * A list of saved positions (whatever the Positions screen shows: a list, a set, a filter) full
 * screen over it, from the one double-clicked on. Escape or the button goes back, to the last one
 * seen.
 */
export function PositionListViewer({
  filters,
  total,
  start,
  heading,
  onClose,
}: {
  filters: SavedPositionFilters;
  total: number;
  start: number;
  heading: string;
  onClose(last: { id: string; index: number } | null): void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(start);
  const [pages, setPages] = useState(() => new Map<number, SavedPosition[]>());
  const page = Math.floor(index / PAGE);
  const current = pages.get(page)?.[index - page * PAGE];
  const close = () => onClose(current ? { id: current.id, index } : null);
  const isTop = useDialog(box, close);

  useEffect(() => {
    if (pages.has(page)) return;
    let live = true;
    api
      .savedPositions({ ...filters, limit: PAGE, offset: page * PAGE })
      .then((d) => live && setPages((loaded) => new Map(loaded).set(page, d.positions)))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [page]);

  // The keys go to the viewer, not to a button behind it or the first one in it.
  useEffect(() => box.current?.focus(), []);

  return (
    <div ref={box} role="dialog" aria-modal="true" aria-label={heading} tabIndex={-1} className="fixed inset-0 z-50 outline-none">
      <PositionViewer
        heading={heading}
        current={current}
        index={index}
        total={total}
        onIndex={setIndex}
        onClose={close}
        closeLabel="Back to the list"
        details
        active={isTop}
      />
    </div>
  );
}

function findById(game: Game, id: string | null) {
  if (!id) return undefined;
  const stack = [game.root];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.id === id) return node;
    stack.push(...node.children);
  }
  return undefined;
}
