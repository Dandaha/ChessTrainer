import {
  type Color,
  type MoveNode,
  type RepEdge,
  type RepTreeNode,
  START_FEN,
  createGame,
  displayComment,
  isMyTurn,
  lineLabel,
  moveLabel,
  moveSpellings,
  movesCutBy,
  nagGlyph,
  passTurn,
  playMove,
  positionKey,
  repertoireTree,
  splitComment,
  toggledNags,
} from '@chess/chess-core';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type RepertoireSummary, api } from '../api.ts';
import { Board, type DrawShape } from '../Board.tsx';
import { Modal, dialogOpen } from '../Dialogs.tsx';
import { LinkedConcepts } from '../components/ConceptPicker.tsx';
import {
  Empty,
  FileButton,
  PageHeader,
  SideDot,
  Toggle,
  buttonClass,
  dangerClass,
  headerButtonClass,
  headerPrimaryClass,
  inputClass,
  primaryClass,
} from '../components/ui.tsx';
import { readTextFile } from '../files.ts';
import { download, safeFileName } from '../pieces.ts';
import { navigate, useRoute } from '../router.ts';
import { undoToast, useWorkspace } from '../workspace.tsx';
import { useAskText, useConfirm } from '../components/AskText.tsx';
import { NagButtons } from '../AnnotationPanel.tsx';
import { EnginePanel, EvalBar } from '../components/EnginePanel.tsx';
import { BoardTools, Menu, MoreMenu, MoveNav } from '../components/BoardControls.tsx';
import { useMediaQuery } from '../useMediaQuery.ts';
import { Icon } from '../components/icons.tsx';
import { useEngine } from '../useEngine.ts';
import { OpeningLabel, type OpeningName, useOpenings } from '../openings.tsx';
import { type EngineSettings, readEngineSettings, readFlag, writeEngineSettings, writeFlag } from '../storage.ts';
import { isTyping } from './BoardScreen.tsx';
import { typedMoveProblem } from '../moveText.ts';

/**
 * A row of the explorer: moves that follow one another without a choice, written on one line like a
 * game score (1.e4 e5 2.Nf3 Nc6). Only where the repertoire branches does each continuation start a
 * row of its own, one step further in.
 */
interface Line {
  nodes: RepTreeNode[];
  /** The move the line continues from (null for the first moves of the repertoire). */
  parent: RepTreeNode | null;
  depth: number;
}

function buildLines(starts: RepTreeNode[], collapsed: Set<string>, parent: RepTreeNode | null = null, depth = 0, out: Line[] = []): Line[] {
  for (const start of starts) {
    const nodes = [start];
    let last = start;
    while (last.children.length === 1 && !collapsed.has(last.edge.id)) {
      last = last.children[0]!;
      nodes.push(last);
    }
    out.push({ nodes, parent, depth });
    if (last.children.length > 1 && !collapsed.has(last.edge.id)) buildLines(last.children, collapsed, last, depth + 1, out);
  }
  return out;
}

/** "4.g3" and "3...Nf6" at the start of a line; inside it Black's moves go without a number, as in a score. */
function inlineLabel(node: RepTreeNode, first: boolean): string {
  // How good the move is (! ?! …) goes on the move itself, as in a printed line.
  const quality = node.edge.nags.filter((n) => n >= 1 && n <= 6).map(nagGlyph).join('');
  return `${first || node.ply % 2 === 1 ? moveLabel(node.ply, node.edge.san) : node.edge.san}${quality}`;
}

/** The moves where the tree branches: what "Collapse all" folds. */
function branchPoints(nodes: RepTreeNode[], out = new Set<string>()): Set<string> {
  for (const n of nodes) {
    if (n.children.length > 1) out.add(n.edge.id);
    branchPoints(n.children, out);
  }
  return out;
}

function findNode(nodes: RepTreeNode[], test: (n: RepTreeNode) => boolean): RepTreeNode | undefined {
  for (const n of nodes) {
    if (test(n)) return n;
    const inner = findNode(n.children, test);
    if (inner) return inner;
  }
  return undefined;
}

/** How many moves follow a move in the tree (a transposition's continuation is elsewhere). */
function countBelow(node: RepTreeNode): number {
  return node.transposition ? 0 : node.children.reduce((n, child) => n + 1 + countBelow(child), 0);
}

/** A tree line's indent: a step per level for the first six, then a small one, so a deep tree keeps room for its moves. */
function indent(depth: number): number {
  return Math.min(depth, 6) * 14 + Math.max(0, depth - 6) * 4;
}

/** The moves from the start to a move of the tree. */
function lineTo(nodes: RepTreeNode[], edgeId: string, trail: string[] = []): string[] {
  for (const n of nodes) {
    const here = [...trail, n.edge.san];
    if (n.edge.id === edgeId) return here;
    const deeper = lineTo(n.children, edgeId, here);
    if (deeper.length) return deeper;
  }
  return [];
}

/** A board node for a position in the repertoire. */
function boardNode(fen: string, uci: string, ply: number): MoveNode {
  return { ...createGame(fen).root, id: `${fen}|${uci}`, fen, uci, ply };
}

export function RepertoireScreen() {
  const ws = useWorkspace();
  const askText = useAskText();
  const route = useRoute();
  const [list, setList] = useState<RepertoireSummary[] | null>(null);
  const [edges, setEdges] = useState<RepEdge[]>([]);
  const [selected, setSelected] = useState<string | null>(null); // edge id; null = start position
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [dialog, setDialog] = useState<'import' | 'gaps' | 'new' | null>(null);
  const [refresh, setRefresh] = useState(0);
  const treeRef = useRef<HTMLDivElement>(null);

  const id = route.parts[1] ?? list?.[0]?.id ?? '';
  const repertoire = list?.find((r) => r.id === id);

  useEffect(() => {
    api.repertoires().then(setList).catch((e: Error) => {
      setList([]);
      ws.toast(e.message, true);
    });
  }, [refresh]);

  useEffect(() => {
    if (!id) return;
    // Only the repertoire still chosen: a slow answer for one picked a moment before is dropped.
    let live = true;
    api
      .repertoire(id)
      .then((r) => live && setEdges(r.edges))
      .catch(() => live && setEdges([]));
    return () => {
      live = false;
    };
  }, [id, refresh]);

  const tree = useMemo(() => repertoireTree(edges), [edges]);
  const lines = useMemo(() => buildLines(tree, collapsed), [tree, collapsed]);
  const branches = useMemo(() => branchPoints(tree), [tree]);
  /** Where each shown move sits: its line and the move before it, for the arrow keys. */
  const placed = useMemo(() => {
    const map = new Map<string, { line: number; parent: RepTreeNode | null }>();
    lines.forEach((line, index) => line.nodes.forEach((node, i) => map.set(node.edge.id, { line: index, parent: i ? line.nodes[i - 1]! : line.parent })));
    return map;
  }, [lines]);
  // Each move's opening: the deepest named position along its line (a transposition into one counts).
  const openings = useOpenings();
  const openingOf = useMemo(() => {
    const names = new Map<string, OpeningName>();
    if (!openings) return names;
    const walk = (nodes: RepTreeNode[], above: OpeningName | null) => {
      for (const node of nodes) {
        const here = openings.openingAt(node.fen) ?? above;
        if (here) names.set(node.edge.id, here);
        walk(node.children, here);
      }
    };
    walk(tree, null);
    return names;
  }, [openings, tree]);
  const current = selected ? findNode(tree, (n) => n.edge.id === selected) : undefined;
  // A move folded out of sight (Collapse all, or its branch collapsed) hands the selection to the
  // nearest move above it that is still shown, so the tree, the board and the arrow keys agree.
  useEffect(() => {
    if (!selected || placed.has(selected) || !current) return;
    const path: RepTreeNode[] = [];
    const walk = (nodes: RepTreeNode[]): boolean =>
      nodes.some((n) => {
        path.push(n);
        if (n.edge.id === selected || walk(n.children)) return true;
        path.pop();
        return false;
      });
    walk(tree);
    setSelected([...path].reverse().find((n) => placed.has(n.edge.id))?.edge.id ?? null);
  }, [placed]);
  const fen = current?.fen ?? START_FEN;
  const ply = current?.ply ?? 0;
  const color: Color = repertoire?.color ?? 'white';
  const movesHere = useMemo(
    () => edges.filter((e) => e.fromKey === positionKey(fen)).sort((a, b) => Number(b.isMain) - Number(a.isMain)),
    [edges, fen],
  );

  // The board's switches, kept per browser: the engine's lines, its best-move arrow, and the arrows of
  // the moves prepared here. The engine runs while its lines or its arrow are shown.
  const [showLines, setShowLines] = useState(() => readFlag('repertoire-engine-lines'));
  const [showBest, setShowBest] = useState(() => readFlag('repertoire-engine-arrow'));
  const [showMoves, setShowMoves] = useState(() => readFlag('repertoire-move-arrows', true));
  const [engineSettings, setEngineSettings] = useState<EngineSettings>(readEngineSettings);
  const [threat, setThreat] = useState(false);
  // The board turned round (F, or the flip button): the repertoire's side at the top.
  const [flipped, setFlipped] = useState(false);
  const boardArea = useRef<HTMLDivElement>(null);
  // The board's row (eval bar, board, tools) as wide as it is drawn, so what sits under it lines up
  // with its edges whatever size the window gives it.
  const [boardWidth, setBoardWidth] = useState<number | null>(null);
  const rowWatch = useRef<ResizeObserver | null>(null);
  // A callback ref: watched from when the row appears to when it goes, not again on every render.
  const boardRow = useCallback((row: HTMLDivElement | null) => {
    rowWatch.current?.disconnect();
    rowWatch.current = null;
    if (!row || typeof ResizeObserver === 'undefined') return;
    rowWatch.current = new ResizeObserver(() => setBoardWidth(Math.round(row.getBoundingClientRect().width)));
    rowWatch.current.observe(row);
  }, []);
  // Wide windows have room for the move editor in a column of its own, right of the board.
  const wide = useMediaQuery('(min-width: 1536px)');
  const engineOn = showLines || showBest;
  // Threat mode analyses the position with the other side to move (not possible in check).
  const threatFen = useMemo(() => (showLines && threat ? passTurn(fen) : null), [showLines, threat, fen]);
  const engine = useEngine(threatFen ?? fen, engineOn, engineSettings);
  const best = engine.analysis?.fen === fen ? engine.analysis.lines[0] : undefined;
  // The position's own score, kept while threat mode analyses the other side's move instead.
  const lastBest = useRef<{ fen: string; line: NonNullable<typeof best> } | null>(null);
  if (best) lastBest.current = { fen, line: best };
  const barLine = best ?? (threatFen && lastBest.current?.fen === fen ? lastBest.current.line : undefined);
  const threatLine = threatFen && engine.analysis?.fen === threatFen ? engine.analysis.lines[0] : undefined;
  const switchLines = () => {
    writeFlag('repertoire-engine-lines', !showLines);
    if (showLines) setThreat(false);
    setShowLines(!showLines);
  };
  const switchBest = () => {
    writeFlag('repertoire-engine-arrow', !showBest);
    setShowBest(!showBest);
  };
  const switchMoves = () => {
    writeFlag('repertoire-move-arrows', !showMoves);
    setShowMoves(!showMoves);
  };
  const toggleThreat = () => {
    if (!showLines) {
      switchLines();
      setThreat(true);
    } else setThreat((on) => !on);
  };
  const changeEngineSettings = (next: EngineSettings) => {
    setEngineSettings(next);
    writeEngineSettings(next);
  };

  const reload = useCallback(() => setRefresh((n) => n + 1), []);

  const select = (edgeId: string | null) => {
    setSelected(edgeId);
    requestAnimationFrame(() => treeRef.current?.querySelector('[data-selected="true"]')?.scrollIntoView?.({ block: 'nearest' }));
  };

  // Moves on the board add to the repertoire from the position shown.
  const addMove = async (from: string, to: string, promotion?: string) => {
    if (!repertoire) return;
    let san: string;
    try {
      san = playMove(boardNode(fen, '', ply), promotion ? { from, to, promotion } : { from, to }).san;
    } catch {
      reload();
      return;
    }
    await addSan(san);
  };

  // A move typed in the box: "nf3" and "e2e4" work too.
  const [typed, setTyped] = useState('');
  const addTyped = async () => {
    const text = typed.trim();
    if (!text) return;
    let san: string | null = null;
    for (const spelling of moveSpellings(text)) {
      try {
        const move = /^[a-h][1-8][a-h][1-8][qrbn]?$/i.test(spelling)
          ? { from: spelling.slice(0, 2).toLowerCase(), to: spelling.slice(2, 4).toLowerCase(), promotion: spelling[4]?.toLowerCase() }
          : spelling;
        san = playMove(boardNode(fen, '', ply), move).san;
        break;
      } catch {
        // the next spelling
      }
    }
    if (!san) return ws.toast(typedMoveProblem(fen, text), true);
    // The box keeps the move if it could not be added (the library out of reach).
    if (await addSan(san)) setTyped('');
  };

  const addSan = (san: string) => addLine([san]);

  /** Adds moves from the position shown (one, or an engine line up to a move) and goes to the last; says whether they were added. */
  const addLine = async (sans: string[]): Promise<boolean> => {
    if (!repertoire || !sans.length) return false;
    const played: MoveNode[] = [];
    let at = boardNode(fen, '', ply);
    try {
      for (const san of sans) played.push((at = playMove(at, san)));
    } catch {
      return false;
    }
    const lastFrom = positionKey((played.at(-2) ?? boardNode(fen, '', ply)).fen);
    try {
      await api.addLine(repertoire.id, fen, sans);
      const { edges: next } = await api.repertoire(repertoire.id);
      setEdges(next);
      const added = next.find((e) => e.fromKey === lastFrom && e.san === sans.at(-1));
      if (added) select(added.id);
    } catch (error) {
      ws.toast(`Could not add ${lineLabel(played)}: ${(error as Error).message}`, true);
      reload();
      return false;
    }
    if (sans.length > 1) ws.toast(`Added ${lineLabel(played)}.`);
    // The move counts in the repertoire list.
    api.repertoires().then(setList).catch(() => {});
    return true;
  };

  // The move before and after along the line shown (the arrow keys and the wheel over the board).
  const place = selected ? placed.get(selected) : undefined;
  const stepBack = () => select(place?.parent?.edge.id ?? null);
  const stepForward = () => {
    const next = current && place ? current.children[0] : selected ? undefined : tree[0];
    if (next && placed.has(next.edge.id)) select(next.edge.id);
  };

  /** To the end of the line on screen: on along the first continuation while there is one. */
  const toEnd = () => {
    let node = current ?? tree[0];
    while (node?.children[0] && placed.has(node.children[0].edge.id)) node = node.children[0];
    if (node && placed.has(node.edge.id)) select(node.edge.id);
  };

  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (event) => {
    // Not behind a dialog (a confirm, the rename box): its keys are its own.
    if (dialog || dialogOpen() || isTyping(event.target) || event.ctrlKey || event.metaKey || event.altKey) return;
    const lineIndex = place?.line ?? -1;
    const moves: Record<string, () => void> = {
      // Left and right: the move before and after. Up and down: the line above and below.
      ArrowLeft: stepBack,
      ArrowRight: stepForward,
      ArrowDown: () => {
        const line = lines[Math.min(lineIndex + 1, lines.length - 1)];
        if (line) select(line.nodes[0]!.edge.id);
      },
      ArrowUp: () => select(lineIndex <= 0 ? null : lines[lineIndex - 1]!.nodes[0]!.edge.id),
      End: toEnd,
      Home: () => select(null),
      f: () => setFlipped((on) => !on),
      e: switchLines,
      a: switchBest,
      v: switchMoves,
      t: toggleThreat,
      // Space adds the engine's best move here (as on the analysis board, where it plays it).
      ...(engineOn && !threatFen && best?.san[0] ? { ' ': () => void addSan(best.san[0]!) } : {}),
    };
    const action = moves[event.key];
    if (action) {
      event.preventDefault();
      action();
    }
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keys.current(e);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  if (list && list.length > 0 && route.parts[1] && !repertoire) {
    return (
      <div className="flex h-full flex-col">
        <PageHeader title="Repertoire" />
        <div className="mx-auto max-w-lg space-y-4 p-8">
          <Empty>This repertoire is not in the library: it may have been deleted (Settings → Trash can bring it back).</Empty>
          <button type="button" className={primaryClass} onClick={() => navigate('repertoire')}>
            Show my repertoires
          </button>
        </div>
      </div>
    );
  }

  if (list && list.length === 0) {
    return (
      <div className="flex h-full flex-col">
        <PageHeader title="Repertoire" />
        <div className="mx-auto max-w-lg space-y-4 p-8">
          <Empty>
            No repertoire yet. Start one for White or for Black, then play moves on its board, press R on the analysis
            board, or import a PGN with variations.
          </Empty>
          <NewRepertoire onCreated={(newId) => { reload(); navigate(`repertoire/${newId}`); }} />
        </div>
      </div>
    );
  }

  const drawn = current?.edge.comment ? splitComment(current.edge.comment) : null;
  const engineArrow = (line: typeof best, brush: string): DrawShape[] =>
    line?.pv[0] ? [{ orig: line.pv[0].slice(0, 2) as DrawShape['orig'], dest: line.pv[0].slice(2, 4) as DrawShape['orig'], brush }] : [];
  const shapes: DrawShape[] = [
    ...(showMoves
      ? movesHere.map((e) => ({
          orig: e.uci.slice(0, 2) as DrawShape['orig'],
          dest: e.uci.slice(2, 4) as DrawShape['orig'],
          // Mine: green, a side move pale green. The opponent's: the main reply blue, where the line
          // goes on by itself; the other replies prepared yellow.
          brush: e.isMyMove ? (e.isMain ? 'green' : 'paleGreen') : e.isMain ? 'blue' : 'yellow',
        }))
      : []),
    // The engine's best move in purple: blue is the opponent's main reply here.
    ...(showBest ? engineArrow(best, 'purple') : []),
    ...engineArrow(threatLine, 'red'),
    // Arrows and circles the move's comment carries ([%cal] [%csl], from a PGN).
    ...(drawn?.arrows ?? []).map((a) => ({ orig: a.from as DrawShape['orig'], dest: a.to as DrawShape['orig'], brush: a.color })),
    ...(drawn?.highlights ?? []).map((h) => ({ orig: h.square as DrawShape['orig'], brush: h.color })),
  ];
  const firstSeen = current?.transposition ? findNode(tree, (n) => n.edge.toKey === current.edge.toKey && !n.transposition) : undefined;

  // The selected move's marks, comment and concepts: a strip under the board on a wide window, under
  // the moves otherwise. One editor either way.
  const editor = current ? (
  <MoveEditor
                  key={current.edge.id}
                  node={current}
                  onChanged={reload}
                  cut={movesCutBy(edges, current.edge.id).length - 1}
                  layout={wide ? 'strip' : 'compact'}
                  onDeleted={(n) => {
                    ws.toast(`Deleted ${n} move${n === 1 ? '' : 's'}.`);
                    // The place stays: the move before the deleted one.
                    select(placed.get(current.edge.id)?.parent?.edge.id ?? null);
                    reload();
                  }}
                  onOpenBoard={() => {
                    const path: string[] = [];
                    const walk = (nodes: RepTreeNode[], trail: string[]): boolean => {
                      for (const n of nodes) {
                        if (n === current || walk(n.children, [...trail, n.edge.san])) {
                          if (n === current) path.push(...trail, n.edge.san);
                          return true;
                        }
                      }
                      return false;
                    };
                    walk(tree, []);
                    ws.openLine(START_FEN, path);
                    ws.setOrientation(color);
                  }}
                />
  ) : null;

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title="Repertoire"
        context={
          // Which repertoire is open, as part of the title; the others, and a new one, in its menu.
          <Menu
            label={repertoire ? `Repertoire: ${repertoire.name} (${repertoire.color === 'white' ? 'White' : 'Black'}), switch to another` : 'Switch repertoire'}
            heading="Repertoires"
            align="left"
            className="relative min-w-0"
            triggerClassName="inline-flex h-8 min-w-0 max-w-72 items-center gap-2 rounded-lg px-2 text-[15px] font-medium transition-colors hover:bg-surface-2 aria-expanded:bg-surface-2"
            trigger={
              <>
                {repertoire && <SideDot color={repertoire.color} />}
                <span className="min-w-0 truncate">{repertoire?.name ?? '…'}</span>
                {repertoire && <span className="shrink-0 text-xs font-normal tabular-nums text-muted">{repertoire.moves}</span>}
                <Icon name="down" size={14} className="text-muted" />
              </>
            }
            items={[
              ...(list ?? []).map((r) => ({
                label: r.name,
                icon: <SideDot color={r.color} />,
                hint: `${r.moves}`,
                checked: r.id === id,
                onSelect: () => {
                  if (r.id === id) return;
                  select(null);
                  navigate(`repertoire/${r.id}`);
                },
              })),
              { label: 'New repertoire…', icon: <Icon name="plus" size={14} className="text-muted" />, divider: true, onSelect: () => setDialog('new') },
            ]}
          />
        }
      >
        <button type="button" className={headerButtonClass} onClick={() => setDialog('gaps')} disabled={!edges.length}>
          <Icon name="search" size={16} />
          Find gaps
        </button>
        <button
          type="button"
          className={headerButtonClass}
          disabled={!edges.length}
          title={selected ? 'Play the line to the selected move, then on from there' : 'Whole lines from the first move, as practice'}
          onClick={() => {
            const line = selected ? lineTo(tree, selected) : [];
            navigate(`training?drill=${id}${line.length ? `&line=${encodeURIComponent(line.join(','))}` : ''}`);
          }}
        >
          <Icon name="training" size={16} />
          Drill line
        </button>
        <button type="button" className={headerPrimaryClass} onClick={() => navigate(`training?repertoire=${id}`)} disabled={!edges.length}>
          <Icon name="play" size={14} />
          Train
        </button>
        {/* Now and then: in a menu, so the header stays one row. */}
        <MoreMenu
          label="More: new, rename, import, export, delete"
          items={[
            { label: 'New repertoire…', onSelect: () => setDialog('new') },
            {
              label: 'Rename…',
              disabled: !repertoire,
              onSelect: async () => {
                if (!repertoire) return;
                const name = await askText('Rename repertoire', repertoire.name, '', async (text) => {
                  if (text.trim() && text.trim() !== repertoire.name) await api.renameRepertoire(repertoire.id, text.trim());
                });
                if (name) reload();
              },
            },
            { label: 'Import PGN…', disabled: !repertoire, onSelect: () => setDialog('import') },
            {
              label: 'Export PGN',
              disabled: !repertoire,
              onSelect: async () => {
                const { pgn } = await api.exportRepertoire(id);
                download(new Blob([pgn], { type: 'application/x-chess-pgn' }), `${safeFileName(repertoire!.name)}-${color}.pgn`);
              },
            },
            {
              label: 'Delete repertoire',
              danger: true,
              disabled: !repertoire,
              onSelect: async () => {
                if (!repertoire) return;
                await api.deleteRepertoire(repertoire.id);
                setList((all) => all?.filter((r) => r.id !== repertoire.id) ?? all);
                select(null);
                navigate('repertoire');
                reload();
                undoToast(ws, `Moved “${repertoire.name}” to the trash.`, () => api.restore('repertoire', repertoire.id), () => {
                  reload();
                  navigate(`repertoire/${repertoire.id}`);
                });
              },
            },
          ]}
        />
      </PageHeader>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-auto p-4 md:flex-row md:overflow-hidden">
        {/* Left: the board's switches, the engine's lines and the moves, which take all the height left. */}
        <div className="flex min-h-0 flex-col gap-2 md:h-full md:w-[20rem] md:shrink-0 md:overflow-y-auto xl:w-[24rem]">
          <div role="group" aria-label="Board display" className="flex shrink-0 flex-wrap items-center gap-x-1 gap-y-0.5">
            <Toggle small on={showLines} onToggle={switchLines} label="Engine lines" shortcut="E" />
            <Toggle small on={showBest} onToggle={switchBest} label="Best move" shortcut="A" swatch="#68217a" />
            <Toggle small on={showMoves} onToggle={switchMoves} label="Variations" shortcut="V" swatch="#15781B" />
          </div>
          {engineOn && !showLines && engine.error && <p className="shrink-0 text-xs text-danger">{engine.error}</p>}
          {showLines && (
            <div className="shrink-0 rounded-xl border border-line bg-surface md:max-h-[40%] md:overflow-y-auto" aria-label="Engine lines">
              <EnginePanel
                state={engine}
                settings={engineSettings}
                onSettings={changeEngineSettings}
                threat={{ on: threat, side: threatFen ? (fen.split(' ')[1] === 'w' ? 'Black' : 'White') : null, onToggle: toggleThreat }}
                onPlayLine={(sans) => void addLine(sans)}
                onTurnOff={switchLines}
                playHint="adds the top line's first move; a click on a move in a line adds the line up to it."
              />
            </div>
          )}
        <div ref={treeRef} className="min-h-[12rem] flex-1 overflow-y-auto rounded-xl border border-line bg-surface p-2 text-sm" aria-label="Repertoire tree">
          {branches.size > 0 && (
            <div className="mb-1 flex justify-end gap-3 px-1 text-xs">
              <button type="button" className="text-muted hover:text-text" onClick={() => setCollapsed(new Set())}>
                Expand all
              </button>
              <button type="button" className="text-muted hover:text-text" onClick={() => setCollapsed(new Set(branches))}>
                Collapse all
              </button>
            </div>
          )}
          <button
            type="button"
            data-selected={selected === null}
            onClick={() => select(null)}
            className={`mb-1 w-full rounded px-2 py-1 text-left ${selected === null ? 'bg-selected text-on-selected' : 'hover:bg-surface-2'}`}
          >
            Starting position
          </button>
          {lines.length === 0 && <p className="px-2 py-3 text-muted">Play a move on the board to start this repertoire.</p>}
          {lines.map((line) => {
            const last = line.nodes[line.nodes.length - 1]!;
            const folds = last.children.length > 1 || (collapsed.has(last.edge.id) && last.children.length > 0);
            const folded = collapsed.has(last.edge.id);
            return (
              <div key={line.nodes[0]!.edge.id} data-line className="flex items-start" style={{ paddingLeft: indent(line.depth) }}>
                <button
                  type="button"
                  aria-label={folds ? (folded ? 'Expand' : 'Collapse') : undefined}
                  disabled={!folds}
                  onClick={() =>
                    setCollapsed((c) => {
                      const next = new Set(c);
                      if (next.has(last.edge.id)) next.delete(last.edge.id);
                      else next.add(last.edge.id);
                      return next;
                    })
                  }
                  className="mt-1 w-4 shrink-0 text-xs text-muted disabled:opacity-0"
                >
                  {folded ? '▸' : '▾'}
                </button>
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-0.5">
                  {line.nodes.map((node, i) => {
                    const isSel = node.edge.id === selected;
                    return (
                      <button
                        key={node.edge.id}
                        type="button"
                        data-selected={isSel}
                        title={openingOf.has(node.edge.id) ? `${openingOf.get(node.edge.id)!.eco} ${openingOf.get(node.edge.id)!.name}` : undefined}
                        onClick={() => select(node.edge.id)}
                        className={`inline-flex items-center gap-1 rounded px-1 py-0.5 text-left ${
                          isSel ? 'bg-selected text-on-selected' : 'hover:bg-surface-2'
                        }`}
                      >
                        <span className={node.edge.isMyMove ? 'font-semibold' : isSel ? '' : 'text-muted'}>{inlineLabel(node, i === 0)}</span>
                        {node.edge.nags.some((n) => n > 6) && (
                          <span className={isSel ? '' : 'text-muted'}>{node.edge.nags.filter((n) => n > 6).map(nagGlyph).join(' ')}</span>
                        )}
                        {/* Side: an alternative of mine. The opponent's replies are all prepared alike. */}
                        {node.edge.isMyMove && !node.edge.isMain && <span className={`text-[10px] ${isSel ? '' : 'text-muted'}`}>side</span>}
                        {node.edge.priority === 'nice' && <span className={`text-[10px] ${isSel ? '' : 'text-muted'}`}>nice</span>}
                        {node.edge.comment && <span title={displayComment(node.edge.comment)}>✎</span>}
                        {node.transposition && (
                          <span className={`rounded px-1 text-[10px] ${isSel ? 'bg-black/20' : 'bg-accent-soft'}`} title="Reached by another move order too">
                            ⇄ transposes
                          </span>
                        )}
                      </button>
                    );
                  })}
                  {folded && <span className="px-1 text-xs text-muted">… {last.children.length} {last.children.length === 1 ? 'line' : 'lines'}</span>}
                </div>
              </div>
            );
          })}
        </div>

          {!wide && editor}
        </div>

        {/* The board, with its tools beside it and the moves under it; it fills what the columns leave. */}
        <div ref={boardArea} className="repertoire-board flex min-w-0 flex-1 flex-col items-center gap-2 bg-bg md:h-full">
          {/* The line is there with no opening named too, so the board does not move when one is. */}
          <div className="flex h-4 w-full shrink-0 justify-center text-xs leading-4">
            <OpeningLabel opening={selected ? openingOf.get(selected) : null} className="min-w-0 truncate" />
          </div>
          <div className="board-fit flex w-full justify-center md:min-h-[16rem] md:flex-1">
            {/* As tall as the board, so the eval bar beside it is too. */}
            <div ref={boardRow} className="flex h-fit w-full justify-center gap-2 md:w-auto">
              {/* No bar for an engine that could not start: an empty bar would read as an even position. */}
              {engineOn && !engine.error && (barLine || !threatFen) && <EvalBar line={barLine} flipped={(color === 'black') !== flipped} />}
              <Board
                node={boardNode(fen, current?.edge.uci ?? '', ply)}
                orientation={flipped ? (color === 'white' ? 'black' : 'white') : color}
                autoShapes={shapes}
                onMove={(from, to, promotion) => void addMove(from, to, promotion)}
                onShapes={() => {}}
                onWheelStep={(direction) => (direction < 0 ? stepBack() : stepForward())}
              />
              <BoardTools onFlip={() => setFlipped((on) => !on)} fullScreen={boardArea} />
            </div>
          </div>
          <div className={`w-full shrink-0 space-y-2 text-sm ${wide ? 'max-w-full' : 'max-w-xl'}`} style={wide && boardWidth ? { width: boardWidth } : undefined}>
            <div className="flex items-center gap-2">
              <MoveNav onStart={() => select(null)} onBack={stepBack} onForward={stepForward} onEnd={toEnd} />
              <input
                aria-label="Type a move to add"
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void addTyped();
                  if (e.key === 'Escape') e.currentTarget.blur();
                }}
                placeholder={`Type a move to add, e.g. ${isMyTurn(fen, color) ? 'Nf3' : 'the reply you expect'}`}
                spellCheck={false}
                autoComplete="off"
                disabled={!repertoire}
                className={`${inputClass} min-w-0 flex-1`}
              />
            </div>
            <p>
              {isMyTurn(fen, color) ? (
                movesHere.length ? (
                  <>
                    <span className="text-muted">You play </span>
                    {movesHere.map((m, i) => (
                      <span key={m.id}>
                        {i > 0 && ' or '}
                        <button type="button" className="font-semibold text-accent" onClick={() => select(findNode(tree, (n) => n.edge.id === m.id)?.edge.id ?? null)}>
                          {m.san}
                        </button>
                        {!m.isMain && <span className="text-muted"> (side)</span>}
                      </span>
                    ))}
                  </>
                ) : (
                  <span className="text-muted">Your move: nothing prepared yet. Play it on the board to add it.</span>
                )
              ) : movesHere.length ? (
                <>
                  <span className="text-muted">Expected: </span>
                  {movesHere.map((m, i) => (
                    <span key={m.id}>
                      {i > 0 && ', '}
                      <button type="button" className="font-semibold" onClick={() => select(m.id)}>
                        {m.san}
                      </button>
                    </span>
                  ))}
                </>
              ) : (
                <span className="text-muted">Opponent to move: play the replies you expect to add them.</span>
              )}
            </p>
            {firstSeen && (
              <p className="rounded-md bg-accent-soft px-3 py-2">
                This position is also reached by another move order.{' '}
                <button type="button" className="font-semibold text-accent" onClick={() => select(firstSeen.edge.id)}>
                  Continue there
                </button>
              </p>
            )}
          </div>
          {/* Wide: the selected move's marks, comment and concepts under it all. The strip keeps its
              height with no move selected, so the board does not grow and shrink as moves are picked. */}
          {wide && (
            <div className="@container w-full max-w-full shrink-0" style={boardWidth ? { width: boardWidth } : undefined}>
              {editor ?? (
                <div className={`grid place-items-center rounded-xl border border-dashed border-line px-6 text-center text-sm text-muted ${STRIP_HEIGHT}`}>
                  Pick a move in the list or on the board to mark it, comment on it or link a concept.
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {dialog === 'new' && (
        <Modal title="New repertoire" onClose={() => setDialog(null)}>
          <NewRepertoire
            onCreated={(newId) => {
              setDialog(null);
              reload();
              navigate(`repertoire/${newId}`);
            }}
          />
        </Modal>
      )}
      {dialog === 'import' && repertoire && (
        <ImportRepertoire repertoire={repertoire} onClose={() => setDialog(null)} onDone={reload} />
      )}
      {dialog === 'gaps' && repertoire && (
        <GapsDialog
          repertoire={repertoire}
          onClose={() => setDialog(null)}
          onShow={(gapFen) => {
            setDialog(null);
            const node = findNode(tree, (n) => positionKey(n.fen) === positionKey(gapFen));
            select(node?.edge.id ?? null);
          }}
          onAdd={async (gapFen, san) => {
            await api.addLine(repertoire.id, gapFen, [san]);
            reload();
          }}
        />
      )}
    </div>
  );
}

function NewRepertoire({ onCreated }: { onCreated(id: string): void }) {
  const [name, setName] = useState('Main');
  const [error, setError] = useState<string | null>(null);
  const create = async (color: Color) => {
    try {
      onCreated((await api.createRepertoire(name, color)).id);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <div className="space-y-3">
      <span className="block text-xs text-muted">Name</span>
      <input
        aria-label="Name"
        className={`${inputClass} w-full`}
        value={name}
        maxLength={200}
        onChange={(e) => {
          setName(e.target.value);
          setError(null);
        }}
        placeholder="Main, Surprise weapons…"
      />
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <button type="button" className={primaryClass} onClick={() => void create('white')}>
          ♔ For White
        </button>
        <button type="button" className={primaryClass} onClick={() => void create('black')}>
          ♚ For Black
        </button>
      </div>
    </div>
  );
}

/** The strip under the board: one height for a window width, whatever move is picked. */
const STRIP_HEIGHT = 'h-[8.75rem] @max-[34rem]:h-[10.75rem]';

function MoveEditor({
  node,
  cut,
  layout,
  onChanged,
  onDeleted,
  onOpenBoard,
}: {
  node: RepTreeNode;
  /** How many moves after this one deleting it takes too: those reached by no other move order. */
  cut: number;
  /**
   * Compact: under the moves, in the narrow column, each part on its own row. Strip: under the board,
   * short and wide, the marks in the top row and the comment beside the concepts. Either way the
   * position's marks are behind one button and the actions are icons at the end of the top row.
   */
  layout: 'compact' | 'strip';
  onChanged(): void;
  onDeleted(n: number): void;
  onOpenBoard(): void;
}) {
  const e = node.edge;
  const confirm = useConfirm();
  const update = async (changes: Parameters<typeof api.updateRepertoireMove>[1]) => {
    await api.updateRepertoireMove(e.id, changes);
    onChanged();
  };
  // The comment as typed, saved when the box loses focus, and also when the editor goes while the box
  // still has it (the wheel stepped to another move, Back left the screen): typed words are never lost.
  const typed = useRef<string | null>(null);
  const saveComment = () => {
    if (typed.current === null) return;
    // The words are edited; drawing commands ([%cal] …) stay attached, out of sight.
    const commands = (e.comment ?? '').match(/\[%[^\]]*\]/g) ?? [];
    const next = [...commands, typed.current.trim()].join(' ').trim();
    typed.current = null;
    if (next !== (e.comment ?? '').trim()) void update({ comment: next || null });
  };
  const saveOnLeave = useRef(saveComment);
  saveOnLeave.current = saveComment;
  const pause = useRef<number | undefined>(undefined);
  useEffect(
    () => () => {
      window.clearTimeout(pause.current);
      saveOnLeave.current();
    },
    [],
  );
  // Not kept in the trash, and the moves' training progress goes with them: ask when it is more than one move.
  const deleteHere = async () => {
    if (
      cut > 0 &&
      !(await confirm({
        title: `Delete ${moveLabel(node.ply, e.san)} and what follows?`,
        message: `${cut} move${cut === 1 ? '' : 's'} after it go too, with their comments and training progress. This cannot be undone.`,
        confirm: 'Delete them',
        cancel: 'Keep them',
      }))
    )
      return;
    const { deleted } = await api.deleteRepertoireMove(e.id);
    onDeleted(deleted);
  };
  const iconAction = 'grid h-7 w-7 shrink-0 place-items-center rounded-md text-muted hover:bg-surface-2 hover:text-text';
  const strip = layout === 'strip';

  const heading = (
    <>
      <span className="font-semibold">{moveLabel(node.ply, e.san)}</span>
      {/* Whose move it is follows from the repertoire's colour, so it is shown, not chosen. */}
      <span className="text-xs whitespace-nowrap text-muted">{e.isMyMove ? 'my move' : 'expected reply'}</span>
      {/* Two buttons rather than a select: a select keeps the focus, and the arrow keys would change it. */}
      <div role="group" aria-label="Priority" className="inline-flex overflow-hidden rounded-md border border-line text-xs">
        {(
          [
            ['must', 'Must know'],
            ['nice', 'Nice to know'],
          ] as const
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            aria-pressed={e.priority === value}
            className={`px-2 py-1 whitespace-nowrap ${e.priority === value ? 'bg-accent-soft font-semibold text-text' : 'text-muted hover:bg-surface-2'}`}
            onClick={() => e.priority !== value && void update({ priority: value })}
          >
            {label}
          </button>
        ))}
      </div>
      {!e.isMain &&
        (e.isMyMove ? (
          <button type="button" className={buttonClass} onClick={() => void update({ isMain: true })} title="The move you play here; the other becomes your side move">
            Make main line
          </button>
        ) : (
          <button
            type="button"
            className={buttonClass}
            onClick={() => void update({ isMain: true })}
            title="The reply the line goes on with: its arrow turns blue, it is listed first, and the PGN export writes it as the main line. Replies are trained alike either way."
          >
            Make main reply
          </button>
        ))}
    </>
  );
  const marks = <NagButtons compact="narrow" nags={e.nags} onToggle={(nag) => void update({ nags: toggledNags(e.nags, nag) })} />;
  const actions = (
    <span className={strip ? 'contents' : 'ml-auto flex shrink-0 gap-0.5'}>
      <button type="button" className={iconAction} onClick={onOpenBoard} aria-label="Open on the analysis board" title="The line to this move on the analysis board">
        <Icon name="board" size={16} />
      </button>
      <button
        type="button"
        className={`${iconAction} hover:text-danger`}
        onClick={() => void deleteHere()}
        aria-label="Delete from here"
        title="Delete this move, and the moves after it that no other move order reaches"
      >
        <Icon name="trash" size={16} />
      </button>
    </span>
  );
  const comment = (
    <textarea
      aria-label="Comment"
      rows={2}
      defaultValue={displayComment(e.comment ?? '')}
      onChange={(ev) => {
        typed.current = ev.target.value;
        // Saved a moment after typing stops too, so a reload or closing the app keeps it.
        window.clearTimeout(pause.current);
        pause.current = window.setTimeout(() => saveOnLeave.current(), 800);
      }}
      onBlur={saveComment}
      placeholder="Why this move, what to remember…"
      className={`${inputClass} w-full ${strip ? 'h-full resize-none' : ''}`}
    />
  );
  const concepts = <LinkedConcepts targetType="repertoire_move" targetId={e.id} />;

  if (strip) {
    return (
      // One height whatever the move holds, so the board above does not move as moves are picked.
      <div className={`flex flex-col gap-2 rounded-xl border border-line bg-surface p-3 ${STRIP_HEIGHT}`}>
        {/* One row while the strip is wide enough; on a narrower one the marks take a second row, and
            the strip is taller for it at that window size (not per move). */}
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5">
          {heading}
          <span aria-hidden className="mx-1 h-4 w-px bg-line @max-[34rem]:hidden" />
          {marks}
        </div>
        <div className="flex min-h-0 flex-1 gap-2">
          <div className="min-w-0 flex-1">{comment}</div>
          <div className="w-56 shrink-0 overflow-y-auto">{concepts}</div>
          {/* The actions stacked at the end, as the board's tools are beside it. */}
          <div className="-mr-1 flex shrink-0 flex-col gap-0.5">{actions}</div>
        </div>
      </div>
    );
  }
  return (
    <div className="shrink-0 space-y-2 rounded-xl border border-line bg-surface p-3">
      <div className="flex flex-wrap items-center gap-2">
        {heading}
        {actions}
      </div>
      {marks}
      {comment}
      {concepts}
    </div>
  );
}

function ImportRepertoire({ repertoire, onClose, onDone }: { repertoire: RepertoireSummary; onClose(): void; onDone(): void }) {
  const ws = useWorkspace();
  const [text, setText] = useState('');
  // Games that could not be read or did not connect to the repertoire: the dialog stays open on them.
  const [problems, setProblems] = useState<string[]>([]);
  return (
    <Modal title={`Import into “${repertoire.name}” (${repertoire.color})`} onClose={onClose}>
      <textarea aria-label="PGN" rows={10} value={text} onChange={(e) => setText(e.target.value)} placeholder="PGN with variations; every move becomes part of the repertoire." className={`${inputClass} w-full font-mono`} />
      {problems.length > 0 && (
        <div role="alert" className="mt-2 max-h-40 space-y-1 overflow-auto text-sm text-danger">
          {problems.map((problem) => (
            <p key={problem}>{problem}</p>
          ))}
        </div>
      )}
      <div className="mt-3 flex justify-between">
        <FileButton className={buttonClass} accept=".pgn,.txt" onFile={async (file) => setText(await readTextFile(file))}>
          Open file…
        </FileButton>
        <button
          type="button"
          className={primaryClass}
          disabled={!text.trim()}
          onClick={async () => {
            try {
              const r = await api.importRepertoire(repertoire.id, text);
              // Nothing came in: the reasons in the dialog say it all, without a toast beside them.
              // No moves in it at all: said in the dialog, which stays open with the text.
              if (!r.added && !r.existing && !r.errors.length) {
                setProblems(['There are no moves in this PGN to add.']);
                return;
              }
              if (r.added || r.existing)
                ws.toast(
                  r.added
                    ? `Added ${r.added} move${r.added === 1 ? '' : 's'} (${r.existing} already there) from ${r.games} game${r.games === 1 ? '' : 's'}.`
                    : `All ${r.existing} move${r.existing === 1 ? ' was' : 's were'} already in the repertoire.`,
                );
              onDone();
              if (r.errors.length) {
                setProblems(r.errors.map((e) => (e.message.startsWith('Game ') ? e.message : `Game ${e.gameIndex + 1}${e.line ? `, line ${e.line}` : ''}: ${e.message}`)));
              } else {
                onClose();
              }
            } catch (e) {
              ws.toast((e as Error).message, true);
            }
          }}
        >
          Import
        </button>
      </div>
    </Modal>
  );
}

function GapsDialog({
  repertoire,
  onClose,
  onShow,
  onAdd,
}: {
  repertoire: RepertoireSummary;
  onClose(): void;
  onShow(fen: string): void;
  onAdd(fen: string, san: string): Promise<void>;
}) {
  const [data, setData] = useState<Awaited<ReturnType<typeof api.gaps>> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState<Set<string>>(new Set());
  useEffect(() => {
    api.gaps(repertoire.id).then(setData).catch((e: Error) => setError(e.message));
  }, [repertoire.id]);
  return (
    <Modal title="Gaps: common replies you have not prepared" onClose={onClose}>
      {error && (
        <p className="text-sm text-danger">
          {error}{' '}
          {/token|Settings/i.test(error) && (
            <a href="#/settings" className="font-medium text-accent underline" onClick={onClose}>
              Open Settings
            </a>
          )}
        </p>
      )}
      {!data && !error && <p className="text-sm text-muted">Asking the Lichess opening explorer about each position… this takes a few seconds.</p>}
      {data && data.gaps.length === 0 && <p className="text-sm text-muted">No gap above 5% in the {data.checked} positions checked.</p>}
      {data && data.gaps.length > 0 && (
        <table className="w-full text-sm">
          <tbody className="divide-y divide-line">
            {data.gaps.map((g) => {
              const key = `${g.fen}|${g.move.uci}`;
              return (
                <tr key={key}>
                  <td className="py-1.5">{moveLabel(g.ply + 1, g.move.san)}</td>
                  <td className="text-right tabular-nums text-muted">{Math.round(g.share * 100)}%</td>
                  <td className="text-right">
                    <button type="button" className="mr-2 text-accent" onClick={() => onShow(g.fen)}>
                      Show
                    </button>
                    <button
                      type="button"
                      disabled={added.has(key)}
                      className="text-accent disabled:text-muted"
                      onClick={async () => {
                        await onAdd(g.fen, g.move.san);
                        setAdded((s) => new Set(s).add(key));
                      }}
                    >
                      {added.has(key) ? 'Added' : 'Add as expected reply'}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </Modal>
  );
}
