import { addLine } from '@chess/server/db/repertoire.ts';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.tsx';
import { startServer } from './server.ts';

/** The repertoire screen on a wide window: the move editor in a strip under the board, the picker in the title. */

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

describe('the repertoire on a wide window', () => {
  it('edits the picked move under the board and switches repertoires from the title', async () => {
    // A window 1536 pixels wide or more (the stub is undone after the test, with the server's).
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('min-width: 1536px'), addEventListener() {}, removeEventListener() {} }));
    const { app, db } = startServer();
    const main = (await app.inject({ method: 'POST', url: '/api/repertoires', payload: { name: 'Main', color: 'white' } })).json().id as string;
    const sicilian = (await app.inject({ method: 'POST', url: '/api/repertoires', payload: { name: 'Sicilian', color: 'black' } })).json().id as string;
    addLine(db, main, START, ['e4', 'e5']);
    window.location.hash = `#/repertoire/${main}`;
    render(<App />);

    // Nothing picked: the strip keeps its place with a word on what goes there.
    expect(await screen.findByText(/Pick a move in the list or on the board/)).toBeTruthy();
    fireEvent.click(await within(screen.getByLabelText('Repertoire tree')).findByRole('button', { name: /^1\.e4/ }));
    expect(await screen.findByRole('textbox', { name: 'Comment' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open on the analysis board' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Delete from here' })).toBeTruthy();
    expect(screen.queryByText(/Pick a move in the list or on the board/)).toBeNull();

    // The open repertoire is named in the title; its menu ticks it and goes to another.
    fireEvent.click(screen.getByRole('button', { name: /^Repertoire: Main \(White\)/ }));
    expect(screen.getByRole('menuitemradio', { name: /^Main/ }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('menuitemradio', { name: /^Sicilian/ }));
    await waitFor(() => expect(window.location.hash).toBe(`#/repertoire/${sicilian}`));
    expect(await screen.findByRole('button', { name: /^Repertoire: Sicilian \(Black\)/ })).toBeTruthy();
  });
});
