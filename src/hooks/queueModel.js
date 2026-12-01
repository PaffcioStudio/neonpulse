// ─── Model kolejki ──────────────────────────────────────────────
// Czysta logika (reducer), bez audio i efektów ubocznych.
//
// Zasada: tablica `queue` to dokładnie kolejność odtwarzania, którą widać
// w panelu. „Następny” to zawsze index + 1. Shuffle nie losuje w locie,
// tylko tasuje nadchodzące utwory w kolejce, więc panel zawsze pokazuje
// to, co faktycznie zagra.
//
// Każdy wpis to kopia utworu z unikalnym `_qid` (ten sam utwór może być
// w kolejce kilka razy). `_manual` oznacza utwór dodany ręcznie
// („Odtwórz jako następny” / „Dodaj do kolejki”); takie utwory grają przed
// resztą listy i nie są tasowane.

import { shuffleArray } from '../utils';

let qidSeq = 0;
export function toEntry(song, manual = false) {
  qidSeq += 1;
  const e = { ...song, _qid: `q${Date.now().toString(36)}${qidSeq}` };
  if (manual) e._manual = true; else delete e._manual;
  return e;
}

export const initialQueueState = { queue: [], index: -1, original: null };

const clampIndex = (i, len) => (len === 0 ? -1 : Math.max(0, Math.min(i, len - 1)));

// Ręcznie dodane utwory tuż za bieżącym (blok „Następne w kolejce”).
export function manualBlockEnd(queue, index) {
  let end = index + 1;
  while (end < queue.length && queue[end]._manual) end++;
  return end; // indeks pierwszego wpisu po bloku
}

function shuffleUpcoming(queue, index) {
  const head = queue.slice(0, index + 1);
  const end = manualBlockEnd(queue, index);
  const manual = queue.slice(index + 1, end);
  const rest = shuffleArray(queue.slice(end));
  return [...head, ...manual, ...rest];
}

export function queueReducer(state, action) {
  switch (action.type) {
    case 'SET_LIST': {
      // Nowy kontekst odtwarzania (lista, album, ulubione...).
      const entries = action.list.map(s => toEntry(s));
      let start = Math.max(0, entries.findIndex(e => e.id === action.songId));
      if (!action.shuffle) return { queue: entries, index: start, original: entries };
      const current = entries[start];
      const others = shuffleArray(entries.filter((_, i) => i !== start));
      return { queue: [current, ...others], index: 0, original: entries };
    }

    case 'RESTORE': {
      const entries = action.songs.map(s => toEntry(s));
      return { queue: entries, index: clampIndex(action.index ?? 0, entries.length), original: entries };
    }

    case 'MAP_QUEUE': {
      // Zgodność ze starym setQueue(prev => prev.map(...)), np. zmiana ulubionych.
      const next = action.fn(state.queue);
      if (!Array.isArray(next)) return state;
      const queue = next.map(s => (s._qid ? s : toEntry(s)));
      const original = state.original
        ? state.original.map(o => queue.find(q => q._qid === o._qid) || o)
        : null;
      return { ...state, queue, original, index: clampIndex(state.index, queue.length) };
    }

    case 'PATCH_CURRENT': {
      if (state.index < 0) return state;
      const cur = state.queue[state.index];
      const patched = typeof action.fn === 'function' ? action.fn(cur) : { ...cur, ...action.fn };
      if (!patched || patched === cur) return state;
      const queue = state.queue.slice();
      queue[state.index] = { ...patched, _qid: cur._qid, _manual: cur._manual };
      if (!cur._manual) delete queue[state.index]._manual;
      return { ...state, queue };
    }

    case 'JUMP':
      if (action.index < 0 || action.index >= state.queue.length) return state;
      return { ...state, index: action.index };

    case 'WRAP': {
      // Repeat ALL: po ostatnim utworze od początku (przy shuffle w nowej kolejności).
      if (!state.queue.length) return state;
      const queue = action.shuffle ? shuffleArray(state.queue) : state.queue;
      return { ...state, queue, index: 0 };
    }

    case 'PLAY_NEXT': {
      const entry = toEntry(action.song, true);
      if (state.index < 0) return { queue: [entry], index: 0, original: [entry] };
      const queue = state.queue.slice();
      queue.splice(state.index + 1, 0, entry);
      return { ...state, queue };
    }

    case 'ADD': {
      const entry = toEntry(action.song, true);
      if (state.index < 0) return { queue: [entry], index: 0, original: [entry] };
      const queue = state.queue.slice();
      queue.splice(manualBlockEnd(queue, state.index), 0, entry);
      return { ...state, queue };
    }

    case 'REMOVE': {
      const at = action.index;
      if (at < 0 || at >= state.queue.length) return state;
      const queue = state.queue.filter((_, i) => i !== at);
      let index = state.index;
      if (at < index) index -= 1;
      // Usunięto bieżący: indeks wskazuje teraz na kolejny utwór.
      return { ...state, queue, index: clampIndex(index, queue.length) };
    }

    case 'MOVE': {
      const { from, to } = action;
      if (from === to || from < 0 || to < 0 || from >= state.queue.length || to >= state.queue.length) return state;
      const queue = state.queue.slice();
      const [moved] = queue.splice(from, 1);
      queue.splice(to, 0, moved);
      let index = state.index;
      if (from === index) index = to;
      else if (from < index && to >= index) index -= 1;
      else if (from > index && to <= index) index += 1;
      return { ...state, queue, index };
    }

    case 'CLEAR_UPCOMING':
      if (state.index < 0) return state;
      return { ...state, queue: state.queue.slice(0, state.index + 1) };

    case 'CLEAR':
      return initialQueueState;

    case 'SET_SHUFFLE': {
      if (state.index < 0) return state;
      if (action.on) return { ...state, queue: shuffleUpcoming(state.queue, state.index) };
      // Wyłączenie: dalej według oryginalnej kolejności listy, od bieżącego utworu.
      const cur = state.queue[state.index];
      const pos = state.original ? state.original.findIndex(e => e._qid === cur._qid) : -1;
      if (pos < 0) return state;
      const head = state.queue.slice(0, state.index + 1);
      const end = manualBlockEnd(state.queue, state.index);
      const manual = state.queue.slice(state.index + 1, end);
      const taken = new Set([...head, ...manual].map(e => e._qid));
      const byQid = new Map(state.queue.map(e => [e._qid, e])); // aktualne wersje wpisów
      const rest = state.original.slice(pos + 1)
        .filter(e => !taken.has(e._qid) && byQid.has(e._qid))
        .map(e => byQid.get(e._qid));
      return { ...state, queue: [...head, ...manual, ...rest] };
    }

    default:
      return state;
  }
}
