import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ListOrdered, X, Volume2, GripVertical, Trash2, ChevronDown, ChevronRight, Shuffle, ListX } from 'lucide-react';
import { formatTime, getCoverSrc, COVER_PLACEHOLDER } from '../utils';

// Panel kolejki w sekcjach:
//   Odtworzone (zwinięte) · Teraz gra · Następne w kolejce (dodane ręcznie) · Dalej z listy
// Indeksy w callbackach są indeksami w całej kolejce.
export default function QueuePanel({
  queue, queueIndex, isPlaying, isShuffle, manualUpcomingCount = 0,
  onSelect, onClose, onRemove, onReorder, onClearUpcoming,
  animationsEnabled = true, isClosing = false,
}) {
  const { t } = useTranslation(['player', 'common']);
  const dragIdx = useRef(null);
  const [dragOver, setDragOver] = useState(null);
  const [showHistory, setShowHistory] = useState(false);
  const currentRef = useRef(null);
  const listRef = useRef(null);

  // Po otwarciu: bieżący utwór na górze widoku
  useEffect(() => {
    const el = currentRef.current, box = listRef.current;
    if (el && box) box.scrollTop = el.offsetTop - box.offsetTop - 8;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onDragStart = (e, idx) => {
    dragIdx.current = idx;
    e.dataTransfer.effectAllowed = 'move';
    requestAnimationFrame(() => e.target.closest('[data-row]')?.classList.add('opacity-40'));
  };
  const onDragEnd = (e) => {
    e.target.closest('[data-row]')?.classList.remove('opacity-40');
    setDragOver(null);
    dragIdx.current = null;
  };
  const onDragOver = (e, idx) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (dragIdx.current !== null && dragIdx.current !== idx) setDragOver(idx);
  };
  const onDrop = (e, idx) => {
    e.preventDefault();
    if (dragIdx.current !== null && dragIdx.current !== idx) onReorder(dragIdx.current, idx);
    setDragOver(null);
    dragIdx.current = null;
  };

  const history = queue.slice(0, Math.max(0, queueIndex));
  const current = queueIndex >= 0 ? queue[queueIndex] : null;
  const manualEnd = queueIndex + 1 + manualUpcomingCount;
  const manual = queue.slice(queueIndex + 1, manualEnd);
  const rest = queue.slice(manualEnd);
  const upcomingCount = manual.length + rest.length;

  // Funkcje renderujące (nie komponenty), żeby wiersze nie były montowane od nowa przy każdym renderze.
  const renderRow = (song, idx, variant) => {
    const isCurrent = variant === 'current';
    const played = variant === 'history';
    return (
      <div
        key={song._qid || idx}
        ref={isCurrent ? currentRef : null}
        data-row=""
        draggable={!isCurrent}
        onDragStart={e => onDragStart(e, idx)}
        onDragEnd={onDragEnd}
        onDragOver={e => onDragOver(e, idx)}
        onDrop={e => onDrop(e, idx)}
        onDoubleClick={() => !isCurrent && onSelect(song, idx)}
        className={`group flex items-center gap-2.5 mx-2 px-2 py-1.5 rounded-xl transition-colors select-none ${
          isCurrent ? 'accent-bg' : 'hover:bg-white/[0.05]'
        } ${played ? 'opacity-50 hover:opacity-90' : ''}`}
        style={{ boxShadow: dragOver === idx ? 'inset 0 2px 0 var(--accent-from)' : undefined }}
      >
        <span className={`w-3 flex-shrink-0 text-zinc-600 ${isCurrent ? 'invisible' : 'cursor-grab active:cursor-grabbing opacity-0 group-hover:opacity-100'} transition-opacity`}>
          <GripVertical size={12} />
        </span>
        <button onClick={() => !isCurrent && onSelect(song, idx)} className="relative w-9 h-9 flex-shrink-0 rounded-lg overflow-hidden border border-white/5">
          <img src={getCoverSrc(song.cover) || COVER_PLACEHOLDER(36)} onError={e => { e.target.src = COVER_PLACEHOLDER(36); }}
            alt="" className="w-full h-full object-cover" loading="lazy" />
          {isCurrent && (
            <span className="absolute inset-0 flex items-center justify-center bg-black/45">
              <Volume2 size={13} className={`accent-text ${isPlaying ? 'animate-pulse' : ''}`} />
            </span>
          )}
        </button>
        <button onClick={() => !isCurrent && onSelect(song, idx)} className="flex-1 min-w-0 text-left">
          <div className={`truncate text-xs font-medium ${isCurrent ? 'accent-text' : 'text-zinc-100'}`}>{song.title}</div>
          <div className="text-[10px] text-zinc-500 truncate">{song.artist}</div>
        </button>
        <span className="text-[10px] text-zinc-600 flex-shrink-0 tabular-nums group-hover:hidden">{formatTime(song.duration)}</span>
        {!isCurrent && (
          <button
            onClick={e => { e.stopPropagation(); onRemove(idx); }}
            className="hidden group-hover:flex flex-shrink-0 w-6 h-6 items-center justify-center rounded-md text-zinc-500 hover:text-red-400 hover:bg-red-500/10 transition-colors"
            title={t('remove', { ns: 'common' })}
          >
            <Trash2 size={12} />
          </button>
        )}
      </div>
    );
  };

  const renderTitle = (children, right) => (
    <div className="flex items-center justify-between px-4 pt-3 pb-1.5">
      <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">{children}</span>
      {right}
    </div>
  );

  return (
    <div className={`absolute right-4 bottom-28 w-[22rem] max-h-[32rem] bg-zinc-950/[0.97] border border-zinc-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col z-40 ${
      animationsEnabled ? (isClosing ? 'np-slide-up-exit' : 'np-slide-up-enter') : ''
    }`}>
      <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-800/80 flex-shrink-0">
        <div className="flex items-center gap-2 text-xs font-semibold text-zinc-200">
          <ListOrdered size={14} className="accent-text" />
          {t('queue', { ns: 'player' })}
          <span className="text-zinc-600 font-normal">· {t('queueUpcoming', { ns: 'player', count: upcomingCount })}</span>
          {isShuffle && <Shuffle size={11} className="accent-text" title={t('shuffle', { ns: 'player' })} />}
        </div>
        <div className="flex items-center gap-1">
          {upcomingCount > 0 && (
            <button onClick={onClearUpcoming} title={t('queueClear', { ns: 'player' })}
              className="flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] text-zinc-500 hover:text-zinc-200 hover:bg-white/5 transition-colors">
              <ListX size={13} /> {t('queueClear', { ns: 'player' })}
            </button>
          )}
          <button onClick={onClose} className="w-7 h-7 flex items-center justify-center rounded-lg text-zinc-500 hover:text-zinc-200 hover:bg-white/5 transition-colors">
            <X size={15} />
          </button>
        </div>
      </div>

      {queue.length === 0 ? (
        <div className="text-xs text-zinc-600 text-center py-10">{t('queueEmpty', { ns: 'player' })}</div>
      ) : (
        <div ref={listRef} className="flex-1 overflow-y-auto custom-scrollbar pb-2">
          {history.length > 0 && (
            <>
              <button onClick={() => setShowHistory(v => !v)}
                className="w-full flex items-center gap-1.5 px-4 pt-3 pb-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-600 hover:text-zinc-400 transition-colors">
                {showHistory ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                {t('queuePlayed', { ns: 'player', count: history.length })}
              </button>
              {showHistory && history.map((s, i) => renderRow(s, i, 'history'))}
            </>
          )}

          {current && (
            <>
              {renderTitle(t('queueNowPlaying', { ns: 'player' }))}
              {renderRow(current, queueIndex, 'current')}
            </>
          )}

          {manual.length > 0 && (
            <>
              {renderTitle(t('queueNextUp', { ns: 'player' }))}
              {manual.map((s, i) => renderRow(s, queueIndex + 1 + i, 'manual'))}
            </>
          )}

          {rest.length > 0 && (
            <>
              {renderTitle(isShuffle ? t('queueLaterShuffled', { ns: 'player' }) : t('queueLater', { ns: 'player' }))}
              {rest.map((s, i) => renderRow(s, manualEnd + i, 'rest'))}
            </>
          )}

          {upcomingCount === 0 && (
            <p className="px-4 py-4 text-[11px] text-zinc-600">{t('queueNothingNext', { ns: 'player' })}</p>
          )}
        </div>
      )}
    </div>
  );
}
