import React, { useCallback, memo, useState, useMemo, useEffect, useLayoutEffect, useRef } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useTranslation } from 'react-i18next';
import { Play, Volume2, Heart, MoreVertical, Music2, ChevronUp, ChevronDown, ChevronsUpDown, Star, Tag } from 'lucide-react';
import { formatTime, getCoverSrc, COVER_PLACEHOLDER } from '../../utils';

const TrackRow = memo(function TrackRow({ song, index, isCurrent, isPlaying, compact, selected, onPlay, onFavorite, onContextMenu, onSelect }) {
  return (
    <div
      className={`relative flex items-center gap-3 px-3 rounded-lg cursor-pointer group transition-all border ${
        compact ? 'py-1.5' : 'py-2.5'
      } ${
        selected
          ? 'bg-white/[0.055] border-accent/45 shadow-[inset_3px_0_0_var(--accent-from)]'
          : isCurrent
          ? 'bg-white/[0.05] border-white/[0.08] accent-border-subtle'
          : 'border-transparent hover:bg-white/[0.04] hover:border-white/[0.04]'
      }`}
      onClick={e => {
        if (e.ctrlKey || e.metaKey || e.shiftKey) { e.preventDefault(); onSelect?.(song.id); }
        else onPlay(song);
      }}
      onContextMenu={e => onContextMenu(e, song)}
    >
      {/* Numer / play / checkbox */}
      <div className="w-7 text-center flex-shrink-0 flex items-center justify-center">
        {selected ? (
          <div className="w-4 h-4 rounded-md accent-gradient flex items-center justify-center shadow-[0_0_10px_var(--accent-glow)]">
            <svg width="8" height="8" viewBox="0 0 8 8" fill="none">
              <path d="M1.5 4l2 2 3-3" stroke="white" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>
          </div>
        ) : isCurrent && isPlaying ? (
          <Volume2 size={13} className="accent-text animate-pulse" />
        ) : isCurrent ? (
          <Volume2 size={13} className="accent-text opacity-60" />
        ) : (
          <>
            <span className="text-zinc-600 text-xs group-hover:hidden">{index + 1}</span>
            <Play size={11} fill="currentColor" className="text-zinc-400 hidden group-hover:block" />
          </>
        )}
      </div>

      {/* Okładka */}
      {!compact && (
        <img
          src={getCoverSrc(song.cover)}
          onError={e => { e.target.src = COVER_PLACEHOLDER(); }}
          alt=""
          className="w-9 h-9 rounded object-cover flex-shrink-0 border border-zinc-800"
        />
      )}

      {/* Tytuł */}
      <div className={`min-w-0 ${compact ? 'w-[35%]' : 'w-[30%]'} flex-shrink-0`}>
        <div className={`font-medium truncate ${isCurrent ? 'accent-text' : 'text-white'} ${compact ? 'text-xs' : 'text-sm'}`}>
          {song.title || song.path?.split('/').pop()}
        </div>
        {/* Gwiazdki – tylko gdy rating > 0 */}
        {song.rating > 0 && (
          <div className="flex gap-px mt-0.5">
            {[1,2,3,4,5].map(n => (
              <Star key={n} size={8} className={n <= song.rating ? 'text-yellow-400 fill-yellow-400' : 'text-zinc-800'} />
            ))}
          </div>
        )}
      </div>

      {/* Artysta */}
      <div className="hidden sm:block min-w-0 w-[22%] flex-shrink-0">
        <div className="text-zinc-500 text-xs truncate">{song.artist || '—'}</div>
      </div>

      {/* Album */}
      <div className="hidden md:block min-w-0 flex-1">
        <div className="text-zinc-600 text-xs truncate">{song.album || ''}</div>
      </div>

      {/* Rok */}
      <div className="hidden lg:block w-10 text-right text-xs text-zinc-600 flex-shrink-0">
        {song.year || ''}
      </div>

      {/* Czas */}
      <div className="w-9 text-right text-xs text-zinc-500 flex-shrink-0 tabular-nums">
        {formatTime(song.duration)}
      </div>

      {/* Akcje */}
      <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity flex-shrink-0">
        <button onClick={e => { e.stopPropagation(); onFavorite(song.id); }}
          className={`p-1.5 rounded transition-colors ${song.isFavorite ? 'text-red-400' : 'text-zinc-600 hover:text-zinc-300'}`}>
          <Heart size={12} fill={song.isFavorite ? 'currentColor' : 'none'} />
        </button>
        <button onClick={e => { e.stopPropagation(); onContextMenu(e, song); }} className="text-zinc-700 hover:text-zinc-300 transition-colors p-1.5">
          <MoreVertical size={14} />
        </button>
      </div>
    </div>
  );
});

function SortHeader({ label, field, sort, onSort, className = '' }) {
  const active = sort.field === field;
  return (
    <button
      onClick={() => onSort(field)}
      className={`flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider transition-colors select-none ${
        active ? 'text-zinc-300' : 'text-zinc-600 hover:text-zinc-400'
      } ${className}`}
    >
      {label}
      {active
        ? sort.dir === 'asc' ? <ChevronUp size={10} /> : <ChevronDown size={10} />
        : <ChevronsUpDown size={10} className="opacity-30" />}
    </button>
  );
}

// Powyżej tego progu lista jest wirtualizowana (w DOM są tylko widoczne wiersze).
// Krótkie listy (album, artysta) renderujemy zwyczajnie.
const VIRTUALIZE_FROM = 80;

function findScrollParent(el) {
  let node = el?.parentElement;
  while (node && node !== document.body) {
    const oy = getComputedStyle(node).overflowY;
    if (oy === 'auto' || oy === 'scroll') return node;
    node = node.parentElement;
  }
  return null;
}

export default function TrackList({ songs, currentSong, isPlaying, compact, onPlay, onFavorite, onContextMenu, emptyMessage, showSort = true, onBulkEdit, autoScrollCurrent = false, animationsEnabled = true }) {
  const { t } = useTranslation(['common', 'library']);
  const [sort, setSort] = useState({ field: null, dir: 'asc' });
  const [selected, setSelected] = useState(new Set());
  const didAutoScrollRef = useRef(false);
  const rowsRef = useRef(null);
  const [scrollEl, setScrollEl] = useState(null);
  const [scrollMargin, setScrollMargin] = useState(0);

  // Rodzic przekazuje callbacki jako nowe funkcje przy każdym renderze.
  // Trzymamy je w refie, a wiersze dostają stałe referencje, dzięki czemu
  // memo(TrackRow) faktycznie pomija wiersze, które się nie zmieniły.
  const handlersRef = useRef({ onPlay, onFavorite, onContextMenu });
  handlersRef.current = { onPlay, onFavorite, onContextMenu };

  const handleSort = (field) => {
    setSort(prev =>
      prev.field === field
        ? { field, dir: prev.dir === 'asc' ? 'desc' : 'asc' }
        : { field, dir: 'asc' }
    );
  };

  const sorted = useMemo(() => {
    if (!sort.field) return songs;
    return [...songs].sort((a, b) => {
      let va = a[sort.field] ?? '';
      let vb = b[sort.field] ?? '';
      if (sort.field === 'duration' || sort.field === 'year') {
        va = Number(va) || 0; vb = Number(vb) || 0;
        return sort.dir === 'asc' ? va - vb : vb - va;
      }
      va = String(va).toLowerCase(); vb = String(vb).toLowerCase();
      return sort.dir === 'asc' ? va.localeCompare(vb, 'pl') : vb.localeCompare(va, 'pl');
    });
  }, [songs, sort]);

  const virtualize = sorted.length >= VIRTUALIZE_FROM;

  const toggleSelect = useCallback((id) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, []);

  const handlePlay = useCallback((song) => {
    setSelected(prev => (prev.size ? new Set() : prev));
    handlersRef.current.onPlay(song);
  }, []);
  const handleFavorite = useCallback((id) => handlersRef.current.onFavorite(id), []);
  const handleContextMenu = useCallback((e, song) => handlersRef.current.onContextMenu(e, song), []);

  const clearSelection = () => setSelected(new Set());
  const selectedSongs = sorted.filter(s => selected.has(s.id));

  // ── Wirtualizacja ───────────────────────────────────────────
  useLayoutEffect(() => {
    if (!virtualize) return;
    setScrollEl(findScrollParent(rowsRef.current));
  }, [virtualize]);

  // Odległość listy od początku przewijanego kontenera (nagłówek widoku,
  // pasek zaznaczenia, inne sekcje nad listą).
  useLayoutEffect(() => {
    if (!virtualize || !scrollEl || !rowsRef.current) return;
    const update = () => {
      if (!rowsRef.current) return;
      const m = rowsRef.current.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top + scrollEl.scrollTop;
      setScrollMargin(prev => (Math.abs(prev - m) > 0.5 ? m : prev));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(scrollEl);
    if (scrollEl.firstElementChild) ro.observe(scrollEl.firstElementChild);
    return () => ro.disconnect();
  }, [virtualize, scrollEl, selected.size > 0, showSort, compact]);

  const rowEstimate = compact ? 34 : 60;
  const virtualizer = useVirtualizer({
    count: virtualize ? sorted.length : 0,
    getScrollElement: () => scrollEl,
    estimateSize: () => rowEstimate,
    overscan: 10,
    scrollMargin,
    getItemKey: i => sorted[i]?.id ?? i,
  });

  useEffect(() => {
    if (!autoScrollCurrent || !currentSong?.id || didAutoScrollRef.current) return;
    const idx = sorted.findIndex(s => s.id === currentSong.id);
    if (idx < 0) return;
    if (virtualize && !scrollEl) return; // poczekaj na kontener
    didAutoScrollRef.current = true;
    setTimeout(() => {
      if (virtualize) {
        // Przy dynamicznych wysokościach płynne przewijanie bywa niedokładne.
        virtualizer.scrollToIndex(idx, { align: 'center' });
      } else {
        rowsRef.current?.children[idx]?.scrollIntoView({
          block: 'center',
          behavior: animationsEnabled ? 'smooth' : 'auto',
        });
      }
    }, 80);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoScrollCurrent, currentSong?.id, sorted, animationsEnabled, virtualize, scrollEl]);

  if (songs.length === 0) {
    return (
      <div className="text-center text-zinc-600 py-24">
        <Music2 size={48} className="mx-auto mb-4 opacity-20" />
        <p className="text-sm">{emptyMessage || t('noTracks', { ns: 'common' })}</p>
      </div>
    );
  }

  const renderRow = (song, i) => {
    const isCurrent = currentSong?.id === song.id;
    return (
      <TrackRow
        song={song}
        index={i}
        isCurrent={isCurrent}
        isPlaying={isCurrent && isPlaying}
        compact={compact}
        selected={selected.has(song.id)}
        onPlay={handlePlay}
        onFavorite={handleFavorite}
        onContextMenu={handleContextMenu}
        onSelect={toggleSelect}
      />
    );
  };

  return (
    <div>
      {/* Pasek zaznaczenia wielu */}
      {selected.size > 0 && (
        <div className="flex items-center gap-3 px-3 py-2 mb-2 bg-zinc-900/80 border border-accent/35 rounded-xl text-xs shadow-[0_0_18px_rgba(0,0,0,0.25)]">
          <span className="accent-text font-semibold">{t('selectedCount', { ns: 'common', count: selected.size })}</span>
          <button onClick={() => onBulkEdit?.(selectedSongs)}
            className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg accent-gradient text-white font-medium">
            <Tag size={11} /> {t('editTags', { ns: 'library' })}
          </button>
          <button onClick={clearSelection} className="ml-auto text-zinc-500 hover:text-zinc-300 transition-colors">
            {t('cancel', { ns: 'common' })}
          </button>
        </div>
      )}

      {showSort && (
        <div className="flex items-center gap-3 px-3 pb-2 border-b border-zinc-800/50 mb-1">
          <div className="w-7 flex-shrink-0" />
          {!compact && <div className="w-9 flex-shrink-0" />}
          <SortHeader label={t('title', { ns: 'common' })} field="title" sort={sort} onSort={handleSort}
            className={compact ? 'w-[35%] flex-shrink-0' : 'w-[30%] flex-shrink-0'} />
          <SortHeader label={t('artist', { ns: 'common' })} field="artist" sort={sort} onSort={handleSort}
            className="hidden sm:flex w-[22%] flex-shrink-0" />
          <SortHeader label={t('album', { ns: 'common' })} field="album" sort={sort} onSort={handleSort}
            className="hidden md:flex flex-1" />
          <SortHeader label={t('year', { ns: 'common' })} field="year" sort={sort} onSort={handleSort}
            className="hidden lg:flex w-10 justify-end" />
          <SortHeader label={t('duration', { ns: 'common' })} field="duration" sort={sort} onSort={handleSort}
            className="w-9 justify-end" />
          <div className="w-14 flex-shrink-0" />
        </div>
      )}
      <p className="text-[10px] text-zinc-700 px-3 mb-1">{t('multiSelectHint', { ns: 'library' })}</p>

      {virtualize ? (
        <div ref={rowsRef} style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
          {virtualizer.getVirtualItems().map(item => (
            <div
              key={item.key}
              data-index={item.index}
              ref={virtualizer.measureElement}
              style={{
                position: 'absolute', top: 0, left: 0, width: '100%',
                transform: `translateY(${item.start - scrollMargin}px)`,
                paddingBottom: 2,
              }}
            >
              {renderRow(sorted[item.index], item.index)}
            </div>
          ))}
        </div>
      ) : (
        <div ref={rowsRef} className="space-y-0.5">
          {sorted.map((song, i) => (
            <React.Fragment key={song.id}>{renderRow(song, i)}</React.Fragment>
          ))}
        </div>
      )}
    </div>
  );
}
