import { type InputHTMLAttributes, useEffect, useId, useState } from 'react';
import { api } from '../api.ts';

/** Offered from the first save on, before any source has been typed. */
const COMMON = ['My game', 'Chess.com', 'Lichess', 'Composition', 'Book', 'Course', 'Puzzle'];

/**
 * Where a saved position came from, in a word or a line: typed freely, with the sources used before
 * (most used first) and a few common ones offered as it is typed.
 */
export function SourceInput(props: Omit<InputHTMLAttributes<HTMLInputElement>, 'list'>) {
  const list = useId();
  const [used, setUsed] = useState<string[]>([]);
  useEffect(() => {
    api.positionSources().then(setUsed).catch(() => {});
  }, []);
  const seen = new Set<string>();
  const options = [...used, ...COMMON].filter((s) => {
    const key = s.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return (
    <>
      <input aria-label="Source" maxLength={500} autoComplete="off" {...props} list={list} />
      <datalist id={list}>
        {options.map((s) => (
          <option key={s} value={s} />
        ))}
      </datalist>
    </>
  );
}
