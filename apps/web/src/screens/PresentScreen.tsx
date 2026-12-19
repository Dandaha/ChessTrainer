import { useEffect, useState } from 'react';
import { type SavedPosition, api } from '../api.ts';
import { PositionViewer } from '../components/PositionViewer.tsx';
import { dialogOpen } from '../Dialogs.tsx';
import { navigate } from '../router.ts';

/**
 * Present mode: a set full screen, one position at a time. The idea stays
 * hidden until you reveal it. Pieces can be moved to show a line; the next
 * position starts fresh.
 */
export function PresentScreen({ setId }: { setId: string }) {
  const [items, setItems] = useState<SavedPosition[] | null>(null);
  const [name, setName] = useState('');
  const [index, setIndex] = useState(0);

  useEffect(() => {
    api.savedPositions({ setId, limit: 5000 }).then((d) => setItems(d.positions)).catch(() => setItems([]));
    api.sets().then((sets) => setName(sets.find((s) => s.id === setId)?.name ?? '')).catch(() => {});
  }, [setId]);

  if (!items) return <p className="p-8 text-muted">Loading…</p>;
  if (!items.length)
    return (
      <div className="space-y-4 p-8">
        <p className="text-muted">{name ? `“${name}” has no positions to present.` : 'This set has no positions, or is not in the library.'}</p>
        <button type="button" className="rounded-md border border-line px-3 py-1.5 text-sm hover:bg-surface-2" onClick={() => navigate(name ? `positions?set=${setId}` : 'positions')}>
          Back
        </button>
      </div>
    );

  return (
    <PositionViewer
      heading={name}
      current={items[index]}
      index={index}
      total={items.length}
      onIndex={setIndex}
      onClose={() => navigate(`positions?set=${setId}`)}
      closeLabel="Back to the set"
      active={() => !dialogOpen()}
    />
  );
}
