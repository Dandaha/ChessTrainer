import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { App } from '../src/App.tsx';
import { startServer } from './server.ts';

/**
 * Training in lines: the app plays the line from the first move, the opponent's moves and mine not due
 * for me; I play the moves it asks; each answer is graded by itself. Saved positions follow.
 */

beforeEach(() => {
  window.location.hash = '#/training';
});

function type(move: string) {
  const input = screen.getByLabelText('Type your move');
  fireEvent.change(input, { target: { value: move } });
  fireEvent.keyDown(input, { key: 'Enter' });
}

const YESTERDAY = () => new Date(Date.now() - 86_400_000).toISOString();

async function sicilian(app: ReturnType<typeof startServer>['app'], extra: string[][] = []) {
  const { id } = (await app.inject({ method: 'POST', url: '/api/repertoires', payload: { name: 'Sicilian', color: 'black' } })).json();
  for (const sans of [['e4', 'c5', 'Nf3', 'd6'], ...extra]) await app.inject({ method: 'POST', url: `/api/repertoires/${id}/line`, payload: { sans } });
  return id as string;
}

const stats = async (app: ReturnType<typeof startServer>['app']) => (await app.inject({ method: 'GET', url: '/api/training/stats' })).json();

/** Every card reviewed before and due since yesterday (the cards are made on the first count). */
async function allDue(app: ReturnType<typeof startServer>['app'], db: ReturnType<typeof startServer>['db']) {
  await app.inject({ method: 'GET', url: '/api/training/summary' });
  db.$client.prepare('update training_cards set state = 2, due = ?').run(YESTERDAY());
}

/** Away and back, so the overview reads the counts afresh. */
async function reopenTraining() {
  const go = (hash: string) => {
    window.location.hash = hash;
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  };
  go('#/board');
  await screen.findByLabelText('Type a move');
  go('#/training');
}

describe('training in lines', () => {
  it('teaches a new line, then reviews it: what I know is played for me, a miss comes back at the end', async () => {
    const { app, db } = startServer();
    await sicilian(app);
    render(<App />);
    expect(await screen.findByText(/2 new to learn/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Start training' }));

    // New: 1.e4 is played for me, then my move is shown and I play it; a wrong one is not taken.
    await screen.findByText('New move: play c5', {}, { timeout: 3000 });
    type('c5');
    expect(await screen.findByText('Learned c5. It comes back for review.')).toBeTruthy();
    await screen.findByText('New move: play d6', {}, { timeout: 3000 });
    type('e6');
    expect(await screen.findByText('Play d6, the move the arrow shows.')).toBeTruthy();
    type('d6');
    expect(await screen.findByText(/Session done: 1 line, 2 new moves learned\./, {}, { timeout: 4000 })).toBeTruthy();
    expect((await stats(app)).byRepertoire[0]).toMatchObject({ cards: 2, reviews: 2 });

    // A day later both are due. No grading buttons: right is right, and a miss is shown and played.
    await allDue(app, db);
    await reopenTraining();
    fireEvent.click(await screen.findByRole('button', { name: 'Start training' }));
    await screen.findByText('Your move', {}, { timeout: 3000 });
    expect(screen.queryByRole('button', { name: /Again|Good|Easy/ })).toBeNull();
    type('c5');
    expect(await screen.findByText('c5, right.')).toBeTruthy();
    await screen.findByText('Your move', {}, { timeout: 3000 });
    type('e6');
    expect(await screen.findByText('e6 is not your move here. The move is d6: play it to go on.')).toBeTruthy();
    type('d6');
    // The line again at the end, asking only d6: c5 is played for me.
    expect(await screen.findByText('Again', { selector: 'span' }, { timeout: 4000 })).toBeTruthy();
    await screen.findByText('Your move', {}, { timeout: 3000 });
    expect(screen.getByText('1.e4 c5 2.Nf3')).toBeTruthy();
    type('d6');
    expect(await screen.findByText(/Session done: 2 lines, 2 of 3 answers right\./, {}, { timeout: 4000 })).toBeTruthy();
    const after = (await stats(app)).byRepertoire[0];
    expect(after).toMatchObject({ reviews: 5 });
    expect(after.accuracy).toBeCloseTo(4 / 5);
    // Three lines played at their real pace.
  }, 20_000);

  it('never asks White’s first move: 1.e4 is played at the start of the line', async () => {
    const { app } = startServer();
    const { id } = (await app.inject({ method: 'POST', url: '/api/repertoires', payload: { name: 'Italian', color: 'white' } })).json();
    await app.inject({ method: 'POST', url: `/api/repertoires/${id}/line`, payload: { sans: ['e4', 'e5', 'Nf3'] } });
    render(<App />);
    expect(await screen.findByText(/1 new to learn/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Start training' }));
    await screen.findByText('New move: play Nf3', {}, { timeout: 3000 });
    expect(screen.getByText('1.e4 e5')).toBeTruthy();
  });

  it('takes my other prepared move as not wrong, and the hint and the answer as help', async () => {
    const { app, db } = startServer();
    await sicilian(app, [['e4', 'e5']]);
    await allDue(app, db);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Start training' }));
    await screen.findByText('Your move', {}, { timeout: 3000 });
    // 1...e5 is mine too, as a side move: try again, nothing recorded.
    type('e5');
    expect(await screen.findByText('e5 is your other move here. This line goes on with your main move: try again.')).toBeTruthy();
    expect((await stats(app)).byRepertoire[0].reviews).toBe(0);
    type('c5');
    await screen.findByText('c5, right.');
    // d6: a hint, then the answer, which counts as missed.
    await screen.findByText('Your move', {}, { timeout: 3000 });
    fireEvent.keyDown(window, { key: 'h' });
    expect((screen.getByRole('button', { name: /Hint/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /Show answer/ }));
    expect(await screen.findByText('Shown. The move is d6: play it to go on.')).toBeTruthy();
    await waitFor(async () => expect((await stats(app)).byRepertoire[0]).toMatchObject({ reviews: 2, accuracy: 0.5 }));
  });

  it('shows the solution of a saved position after a miss', async () => {
    const { app } = startServer();
    await app.inject({
      method: 'POST',
      url: '/api/saved-positions',
      payload: { fen: '6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1', title: 'Back rank', answer: '1. Rd8#', inTraining: true },
    });
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Start training' }));
    await screen.findByText('Back rank');
    type('g3');
    expect(await screen.findByText('Your answer was 1. Rd8#; you played g3.')).toBeTruthy();
    expect(screen.queryByText('Answer: 1. Rd8#')).toBeNull();
    fireEvent.keyDown(window, { key: 's' });
    expect(await screen.findByText('Answer: 1. Rd8#')).toBeTruthy();
  });
});

describe('grading saved positions', () => {
  it('grades a position by the result, and records one review however often Next is pressed', async () => {
    const { app } = startServer();
    await app.inject({
      method: 'POST',
      url: '/api/saved-positions',
      payload: { fen: '6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1', title: 'Back rank', answer: '1. Rd8#', inTraining: true },
    });
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Start training' }));
    await screen.findByText('Back rank');
    type('Rd8#');
    await screen.findByRole('button', { name: /Finish/ });
    expect(screen.queryByRole('button', { name: /Again|Hard|Easy/ })).toBeNull();
    fireEvent.keyDown(window, { key: 'Enter' });
    fireEvent.keyDown(window, { key: 'Enter' });
    await screen.findByText(/All done for today/);
    expect((await stats(app)).positions).toMatchObject({ reviews: 1, accuracy: 1 });
  });
});
