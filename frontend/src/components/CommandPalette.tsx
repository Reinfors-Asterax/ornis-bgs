import { useEffect, useMemo, useRef, useState } from 'react';
import { Compass, Radar, Search, X } from 'lucide-react';
import type { FactionSummary, SystemSummary } from '../types';

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  onSelectSystem: (address: string) => void;
  onSelectFaction: (id: number) => void;
}

type PaletteEntry =
  | { kind: 'system'; item: SystemSummary }
  | { kind: 'faction'; item: FactionSummary };

export function CommandPalette({
  open,
  onClose,
  onSelectSystem,
  onSelectFaction,
}: CommandPaletteProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [systems, setSystems] = useState<SystemSummary[]>([]);
  const [factions, setFactions] = useState<FactionSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    const id = window.setTimeout(() => setDebouncedQuery(query.trim()), 200);
    return () => window.clearTimeout(id);
  }, [query]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open) {
      setQuery('');
      setDebouncedQuery('');
      setActiveIndex(0);
      if (!dialog.open) dialog.showModal();
      inputRef.current?.focus();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  // Fallback light-dismiss for browsers without <dialog closedby="any"> (e.g. Safari)
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;

    const onClick = (event: MouseEvent) => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      const inside =
        rect.top <= event.clientY &&
        event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX &&
        event.clientX <= rect.left + rect.width;
      if (!inside) dialog.close();
    };

    dialog.addEventListener('click', onClick);
    return () => dialog.removeEventListener('click', onClick);
  }, []);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();

    async function runSearch() {
      setLoading(true);
      try {
        const [sysRes, facRes] = await Promise.all([
          fetch(`/api/systems?q=${encodeURIComponent(debouncedQuery)}&limit=6`, {
            signal: controller.signal,
          }),
          fetch(`/api/factions?q=${encodeURIComponent(debouncedQuery)}&limit=6`, {
            signal: controller.signal,
          }),
        ]);
        if (!sysRes.ok || !facRes.ok) return;
        const [sysJson, facJson] = await Promise.all([
          sysRes.json() as Promise<{ data: SystemSummary[] }>,
          facRes.json() as Promise<{ data: FactionSummary[] }>,
        ]);
        setSystems(sysJson.data);
        setFactions(facJson.data);
        setActiveIndex(0);
      } catch (err) {
        if ((err as Error).name !== 'AbortError') {
          setSystems([]);
          setFactions([]);
        }
      } finally {
        setLoading(false);
      }
    }

    void runSearch();
    return () => controller.abort();
  }, [open, debouncedQuery]);

  const flatEntries = useMemo<PaletteEntry[]>(
    () => [
      ...systems.map((item) => ({ kind: 'system' as const, item })),
      ...factions.map((item) => ({ kind: 'faction' as const, item })),
    ],
    [systems, factions]
  );

  function selectEntry(entry: PaletteEntry) {
    if (entry.kind === 'system') {
      onSelectSystem(entry.item.system_address);
    } else {
      onSelectFaction(entry.item.id);
    }
    onClose();
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (flatEntries.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % flatEntries.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) => (prev - 1 + flatEntries.length) % flatEntries.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = flatEntries[activeIndex];
      if (target) selectEntry(target);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="cmd-dialog"
      aria-labelledby="cmd-palette-title"
      onClose={onClose}
      {...({ closedby: 'any' } as Record<string, string>)}
    >
      <div className="cmd-header">
        <Search size={16} strokeWidth={1.75} className="muted" aria-hidden="true" />
        <span id="cmd-palette-title" className="sr-only">
          Quick jump to system or faction
        </span>
        <input
          ref={inputRef}
          type="search"
          className="cmd-input"
          placeholder="Search star systems or minor factions..."
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={handleKeyDown}
        />
        <button
          type="button"
          className="icon-btn"
          style={{ inlineSize: '28px', blockSize: '28px' }}
          onClick={onClose}
          aria-label="Close search"
        >
          <X size={15} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>

      <div className="cmd-body">
        {loading ? <p className="muted cmd-empty">Searching...</p> : null}

        {!loading && flatEntries.length === 0 ? (
          <p className="muted cmd-empty">No matching systems or factions.</p>
        ) : null}

        {systems.length > 0 ? (
          <div className="cmd-group">
            <div className="cmd-group-label">Star systems</div>
            {systems.map((sys, idx) => (
              <button
                key={sys.system_address}
                type="button"
                className={activeIndex === idx ? 'cmd-item active' : 'cmd-item'}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => selectEntry({ kind: 'system', item: sys })}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                  <Compass size={15} strokeWidth={1.75} className="muted" aria-hidden="true" />
                  <span>{sys.name}</span>
                </span>
                <span className="muted mono" style={{ fontSize: '0.78rem' }}>
                  {sys.controlling_faction ?? sys.allegiance ?? 'System'}
                </span>
              </button>
            ))}
          </div>
        ) : null}

        {factions.length > 0 ? (
          <div className="cmd-group">
            <div className="cmd-group-label">Minor factions</div>
            {factions.map((fac, idx) => {
              const flatIdx = systems.length + idx;
              return (
                <button
                  key={fac.id}
                  type="button"
                  className={activeIndex === flatIdx ? 'cmd-item active' : 'cmd-item'}
                  onMouseEnter={() => setActiveIndex(flatIdx)}
                  onClick={() => selectEntry({ kind: 'faction', item: fac })}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                    <Radar size={15} strokeWidth={1.75} className="muted" aria-hidden="true" />
                    <span>{fac.name}</span>
                  </span>
                  <span className="muted mono" style={{ fontSize: '0.78rem' }}>
                    {fac.system_count} systems
                  </span>
                </button>
              );
            })}
          </div>
        ) : null}
      </div>
    </dialog>
  );
}
