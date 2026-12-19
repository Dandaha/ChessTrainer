import { addToSet, createSavedPosition, createSet, listSavedPositions } from '@chess/server/db/library.ts';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { App } from '../src/App.tsx';
import { startServer } from './server.ts';

/** The Positions screen counts its lists, and a double click shows a list full screen, one position at a time. */

beforeEach(() => {
  window.location.hash = '#/positions';
});

const FENS = [
  'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4',
  '6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1',
  '8/8/8/4k3/8/8/4P3/4K3 w - - 0 1',
];

describe('the Positions screen', () => {
  it('counts every list', async () => {
    const { db } = startServer();
    createSavedPosition(db, { fen: FENS[0]!, title: 'One', inTraining: true });
    createSavedPosition(db, { fen: FENS[1]!, title: 'Two' });
    render(<App />);
    const count = (name: RegExp) => screen.getByRole('button', { name }).textContent;
    await waitFor(() => expect(count(/^All positions/)).toBe('All positions2'));
    expect(count(/^In training/)).toBe('In training1');
    expect(count(/^Saved in the last 30 days/)).toBe('Saved in the last 30 days2');
    expect(count(/^Saved from games/)).toBe('Saved from games0');
  });

  it('shows a position full screen on a double click, goes on through the list, and comes back to the last one', async () => {
    const { db } = startServer();
    createSavedPosition(db, { fen: FENS[0]!, title: 'Scholar', category: 'Tactic', tags: ['mate'], sourceLabel: 'Chess.com', notesMd: 'Watch f7.', keyIdea: 'Qxf7 is mate', answer: 'Qxf7#' });
    createSavedPosition(db, { fen: FENS[1]!, title: 'Back rank' });
    createSavedPosition(db, { fen: FENS[2]!, title: 'Pawn ending' });
    render(<App />);
    await screen.findByRole('button', { name: 'Open Scholar' });
    const order = screen.getAllByRole('button', { name: /^Open / }).map((b) => b.getAttribute('aria-label')!.slice(5));
    const first = order.indexOf('Scholar');

    const card = screen.getByRole('button', { name: 'Open Scholar' });
    fireEvent.click(card);
    fireEvent.doubleClick(card);
    const viewer = await screen.findByRole('dialog', { name: 'All positions' });
    expect(within(viewer).getByRole('heading', { level: 1 }).textContent).toBe('Scholar');
    expect(within(viewer).getByText(`${first + 1} / 3`)).toBeTruthy();
    // What the details show openly is shown; the key idea and answer wait to be asked for.
    expect(within(viewer).getByText(/From Chess\.com/)).toBeTruthy();
    expect(within(viewer).getByText('Tactic · #mate')).toBeTruthy();
    expect(within(viewer).getByText('Watch f7.')).toBeTruthy();
    expect(within(viewer).queryByText('Qxf7 is mate')).toBeNull();
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(within(viewer).getByText('Qxf7 is mate')).toBeTruthy();
    expect(within(viewer).getByText('Qxf7#')).toBeTruthy();

    // On to another position, whose idea is hidden again; Escape goes back to it on the list.
    const next = first === order.length - 1 ? first - 1 : first + 1;
    fireEvent.keyDown(window, { key: next > first ? 'ArrowRight' : 'ArrowLeft' });
    await waitFor(() => expect(within(viewer).getByRole('heading', { level: 1 }).textContent).toBe(order[next]));
    expect(within(viewer).queryByText('Qxf7 is mate')).toBeNull();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const panel = await screen.findByRole('complementary', { name: 'Saved position' });
    await waitFor(() => expect(within(panel).getByLabelText<HTMLInputElement>('Title').value).toBe(order[next]));

    // The details offer the same, for the keyboard.
    fireEvent.click(within(panel).getByRole('button', { name: 'Full screen' }));
    expect(within(await screen.findByRole('dialog', { name: 'All positions' })).getByRole('heading', { level: 1 }).textContent).toBe(order[next]);
  });

  it('puts a whole set in training at once, and undoes it', async () => {
    const { db } = startServer();
    const a = createSavedPosition(db, { fen: FENS[0]!, title: 'A' });
    const b = createSavedPosition(db, { fen: FENS[1]!, title: 'B', inTraining: true });
    createSavedPosition(db, { fen: FENS[2]!, title: 'Not in the set' });
    const set = createSet(db, { name: 'Lesson' });
    addToSet(db, set, [a.id, b.id]);
    window.location.hash = `#/positions?set=${set}`;
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add to training' }));
    expect(await screen.findByText('Added 1 position to training (1 already were).')).toBeTruthy();
    const inTraining = () => listSavedPositions(db, { inTraining: true }).positions.map((p) => p.title).sort();
    expect(inTraining()).toEqual(['A', 'B']);
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(inTraining()).toEqual(['B']));
  });
});
