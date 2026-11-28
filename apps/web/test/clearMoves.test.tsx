import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { App } from '../src/App.tsx';
import { startServer } from './server.ts';

/** Clear moves on the board: every move goes, the game it was keeps its first position and details. */

beforeEach(() => {
  window.location.hash = '#/board';
});

function play(move: string) {
  const input = screen.getByLabelText('Type a move');
  fireEvent.change(input, { target: { value: move } });
  fireEvent.keyDown(input, { key: 'Enter' });
}

const ROOK_ENDING = '8/8/4k3/8/8/4K3/4R3/8 w - - 0 1';
const fen = () => (screen.getByLabelText('FEN') as HTMLInputElement).value;

describe('clearing the moves on the board', () => {
  it('takes back every move and variation from a set-up position, and Undo brings them back', async () => {
    startServer();
    render(<App />);
    const clear = screen.getByRole('button', { name: 'Clear moves' }) as HTMLButtonElement;
    expect(clear.disabled).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'PGN or FEN' }), { target: { value: ROOK_ENDING } });
    fireEvent.click(screen.getByRole('button', { name: 'Load' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    play('Re1');
    play('Kd5');
    // Back one, and another move there: a variation.
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    play('Kf5');
    expect(clear.disabled).toBe(false);

    fireEvent.click(clear);
    expect(await screen.findByText('Cleared 3 moves.')).toBeTruthy();
    expect(screen.queryByText(/Kd5/)).toBeNull();
    expect(screen.queryByText(/Re1/)).toBeNull();
    // Still the position it was set up from, not the opening one.
    expect(fen()).toBe(ROOK_ENDING);
    expect(clear.disabled).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(screen.getAllByText(/Re1/).length).toBeGreaterThan(0));
    expect(screen.getAllByText(/Kd5/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Kf5/).length).toBeGreaterThan(0);
  });
});
