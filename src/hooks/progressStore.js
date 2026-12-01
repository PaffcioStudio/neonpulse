import { useSyncExternalStore } from 'react';

// Pozycja odtwarzania (sekundy) poza stanem Reacta.
// `timeupdate` odpala ok. 4 razy na sekundę. Gdy pozycja była stanem w usePlayer,
// każdy tick renderował cały MusicPlayer razem z długimi listami utworów,
// co dawało mikroprzycięcia przy przewijaniu. Teraz renderują się wyłącznie
// komponenty, które naprawdę pokazują postęp (useProgress).

let value = 0;
const listeners = new Set();

export const progressStore = {
  get: () => value,
  set(next) {
    if (next === value || !Number.isFinite(next)) return;
    value = next;
    listeners.forEach(fn => fn());
  },
  subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
};

export function useProgress() {
  return useSyncExternalStore(progressStore.subscribe, progressStore.get);
}
