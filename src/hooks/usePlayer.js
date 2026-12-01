import { useState, useEffect, useRef, useCallback, useReducer, useMemo } from 'react';
import { getCoverSrc } from '../utils';
import { ipcRenderer } from '../ipc';
import { progressStore } from './progressStore';
import { queueReducer, initialQueueState } from './queueModel';

export const REPEAT_MODES = { OFF: 'off', ALL: 'all', ONE: 'one' };

const STORAGE_KEYS = {
  volume:    'neonpulse_volume',
  queue:     'neonpulse_queue',
  lastSong:  'neonpulse_last_song',
  lastPos:   'neonpulse_last_pos',
  queueIdx:  'neonpulse_queue_idx',
};

function load(key, fallback) {
  try { const v = localStorage.getItem(key); return v !== null ? JSON.parse(v) : fallback; }
  catch { return fallback; }
}
function save(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch {}
}

const CROSSFADE_SEC = 2;
const PRELOAD_SEC = 12;     // na ile sekund przed końcem wczytać następny utwór
const MAX_ERRORS_IN_ROW = 5; // tyle nieodtwarzalnych plików z rzędu = stop

const API_URL = (typeof window !== 'undefined' && window.location?.protocol === 'http:')
  ? '/api'
  : 'http://localhost:3001/api';

function getAudioSrc(song) {
  if (!song) return '';
  const version = encodeURIComponent(song.mtime || song.filesize || '');
  if (song.id) return `${API_URL}/audio/${encodeURIComponent(song.id)}?v=${version}`;
  if (song.path) return `${API_URL}/audio?path=${encodeURIComponent(song.path)}&v=${version}`;
  return '';
}

function toAbsoluteUrl(url) {
  try { return new URL(url, window.location.href).href; }
  catch { return url; }
}

function releaseElement(el) {
  try { el.pause(); } catch {}
  el.removeAttribute('src');
  try { el.load(); } catch {}
}

// ─── Silnik odtwarzania ──────────────────────────────────────────
// Dwa elementy <audio>: aktywny gra, drugi służy do wczytania następnego
// utworu z wyprzedzeniem (gapless) albo do płynnego przejścia (crossfade).
// Po przejściu role się zamieniają; `audioRef.current` zawsze wskazuje
// element aktywny. Oba elementy przechodzą przez ten sam łańcuch Web Audio
// (ReplayGain -> EQ -> analizator), więc EQ działa także w trakcie crossfade.
export function usePlayer(settings, onError) {
  const rememberVol = settings?.rememberVolume !== false;
  const initVol     = rememberVol ? load(STORAGE_KEYS.volume, 100) : 100;

  const [qs, dispatch] = useReducer(queueReducer, initialQueueState);
  const { queue, index: queueIndex } = qs;
  const currentSong = queueIndex >= 0 ? queue[queueIndex] || null : null;
  const currentKey = currentSong?._qid || null;

  const [isPlaying,   setIsPlaying]   = useState(false);
  const [volume,      setVolume]      = useState(initVol);
  const [isMuted,     setIsMuted]     = useState(false);
  const [repeatMode,  setRepeatMode]  = useState(REPEAT_MODES.OFF);
  const [isShuffle,   setIsShuffleState] = useState(!!settings?.defaultShuffle);

  const elementsRef   = useRef(null);
  if (!elementsRef.current) elementsRef.current = [new Audio(), new Audio()];
  const audioRef      = useRef(elementsRef.current[0]); // aktywny element
  const audioCtxRef   = useRef(null);
  const analyserRef   = useRef(null);
  const eqFiltersRef  = useRef([]);
  const gainNodeRef   = useRef(null);

  const preloadRef    = useRef(null); // { qid, el } następny utwór wczytany na drugim elemencie
  const fadeRef       = useRef(null); // { from, to, timer, qid } trwający crossfade
  const errorsRef     = useRef(0);

  const EQ_FREQS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];

  // Aktualne wartości dla callbacków zdarzeń audio (bez ponownej rejestracji)
  const stateRef = useRef(qs);           stateRef.current = qs;
  const settingsRef = useRef(settings);  settingsRef.current = settings;
  const volumeRef = useRef(initVol);     volumeRef.current = volume;
  const isMutedRef = useRef(false);      isMutedRef.current = isMuted;
  const repeatRef = useRef(REPEAT_MODES.OFF); repeatRef.current = repeatMode;
  const shuffleRef = useRef(isShuffle);
  const isPlayingRef = useRef(false);    isPlayingRef.current = isPlaying;
  const onErrorRef = useRef(onError);    onErrorRef.current = onError;

  const targetVolume = () => (isMutedRef.current ? 0 : volumeRef.current / 100);
  const inactiveEl = () => elementsRef.current.find(el => el !== audioRef.current);
  const nextIndex = () => {
    const { queue: q, index } = stateRef.current;
    return index + 1 < q.length ? index + 1 : -1;
  };

  // ─── Audio Context ───────────────────────────────────────────
  // Tworzony przy pierwszym play() (wymaga gestu użytkownika).
  function ensureAudioCtx() {
    if (audioCtxRef.current) return audioCtxRef.current;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    audioCtxRef.current = ctx;
    analyserRef.current = ctx.createAnalyser();
    analyserRef.current.fftSize = 256;
    analyserRef.current.smoothingTimeConstant = 0.75;

    eqFiltersRef.current = EQ_FREQS.map((freq, i) => {
      const f = ctx.createBiquadFilter();
      f.type = (i === 0) ? 'lowshelf' : (i === EQ_FREQS.length - 1) ? 'highshelf' : 'peaking';
      f.frequency.value = freq;
      f.gain.value = 0;
      f.Q.value = 1.4;
      return f;
    });
    try {
      const gains = JSON.parse(localStorage.getItem('neonpulse_eq_gains') || 'null');
      if (Array.isArray(gains) && gains.length === 10) {
        gains.forEach((g, i) => { if (eqFiltersRef.current[i]) eqFiltersRef.current[i].gain.value = g; });
      }
    } catch {}

    try {
      gainNodeRef.current = ctx.createGain();
      gainNodeRef.current.gain.value = 1.0;
      // oba elementy -> gain (ReplayGain) -> eq[0..9] -> analyser -> głośniki
      for (const el of elementsRef.current) ctx.createMediaElementSource(el).connect(gainNodeRef.current);
      let node = gainNodeRef.current;
      for (const f of eqFiltersRef.current) { node.connect(f); node = f; }
      node.connect(analyserRef.current);
      analyserRef.current.connect(ctx.destination);
    } catch (e) { console.warn('[AUDIO] Web Audio', e); }
    return ctx;
  }

  const resumeCtx = () => {
    const ctx = ensureAudioCtx();
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  };

  const applyReplayGain = (song) => {
    if (!gainNodeRef.current || !song) return;
    const g = gainNodeRef.current.gain;
    g.cancelScheduledValues(audioCtxRef.current.currentTime);
    if (!settingsRef.current?.replayGainEnabled) { g.value = 1.0; return; }
    // dB -> liniowo, max 4.0 żeby uniknąć przesterowania
    g.value = Math.min(4.0, Math.pow(10, (song.replaygain ?? 0) / 20));
  };

  const applyFadeIn = () => {
    if (!gainNodeRef.current || !audioCtxRef.current || !settingsRef.current?.fadeInOnPlay) return;
    const ctx = audioCtxRef.current;
    const g = gainNodeRef.current.gain;
    const target = g.value;
    g.setValueAtTime(0, ctx.currentTime);
    g.linearRampToValueAtTime(target, ctx.currentTime + 0.8);
  };

  // ─── Crossfade / preload: sprzątanie ─────────────────────────
  const cancelFade = useCallback(() => {
    const f = fadeRef.current;
    if (!f) return;
    clearInterval(f.timer);
    releaseElement(f.from);
    f.to.volume = targetVolume();
    fadeRef.current = null;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const dropPreload = () => {
    const p = preloadRef.current;
    if (!p) return;
    if (p.el !== audioRef.current && !(fadeRef.current && fadeRef.current.to === p.el)) releaseElement(p.el);
    preloadRef.current = null;
  };

  // ─── Przejścia między utworami ───────────────────────────────
  // reason: 'ended' | 'next' | 'error'
  const advance = useCallback((reason) => {
    const { queue: q, index } = stateRef.current;
    if (!q.length) return;
    if (index + 1 < q.length) {
      dispatch({ type: 'JUMP', index: index + 1 });
      setIsPlaying(true);
      return;
    }
    if (repeatRef.current === REPEAT_MODES.ALL) {
      dispatch({ type: 'WRAP', shuffle: shuffleRef.current });
      setIsPlaying(true);
      return;
    }
    // Koniec kolejki bez powtarzania
    if (reason !== 'next') setIsPlaying(false);
  }, []);

  const handleNext = useCallback(() => {
    errorsRef.current = 0;
    cancelFade();
    advance('next');
  }, [advance, cancelFade]);

  const handlePrev = useCallback(() => {
    errorsRef.current = 0;
    cancelFade();
    const a = audioRef.current;
    const { queue: q, index } = stateRef.current;
    if (a.currentTime > 3 || !q.length) { a.currentTime = 0; return; }
    if (index > 0) dispatch({ type: 'JUMP', index: index - 1 });
    else if (repeatRef.current === REPEAT_MODES.ALL) dispatch({ type: 'JUMP', index: q.length - 1 });
    else { a.currentTime = 0; return; }
    setIsPlaying(true);
  }, [cancelFade]);

  const handleNextRef = useRef(handleNext); handleNextRef.current = handleNext;
  const handlePrevRef = useRef(handlePrev); handlePrevRef.current = handlePrev;

  // ─── Zdarzenia elementów audio ───────────────────────────────
  useEffect(() => {
    const els = elementsRef.current;
    els.forEach(el => { el.preload = 'auto'; });
    audioRef.current.volume = initVol / 100;

    const maybePreload = (a) => {
      const s = settingsRef.current;
      if (!s?.gaplessPlayback && !s?.crossfade) return;
      if (repeatRef.current === REPEAT_MODES.ONE) return;
      const remaining = a.duration - a.currentTime;
      if (!(remaining <= PRELOAD_SEC)) return;
      const ni = nextIndex();
      if (ni < 0) return;
      const next = stateRef.current.queue[ni];
      if (preloadRef.current?.qid === next._qid) return;
      dropPreload();
      const el = inactiveEl();
      el.src = getAudioSrc(next);
      el.volume = 0;
      el.load();
      preloadRef.current = { qid: next._qid, el };
    };

    const maybeCrossfade = (a) => {
      if (!settingsRef.current?.crossfade || fadeRef.current) return;
      if (repeatRef.current === REPEAT_MODES.ONE) return;
      const remaining = a.duration - a.currentTime;
      if (!(remaining <= CROSSFADE_SEC + 0.3)) return;
      const ni = nextIndex();
      if (ni < 0) return;
      const next = stateRef.current.queue[ni];
      if (preloadRef.current?.qid !== next._qid) {
        dropPreload();
        const el = inactiveEl();
        el.src = getAudioSrc(next);
        el.load();
        preloadRef.current = { qid: next._qid, el };
      }
      const from = a;
      const to = preloadRef.current.el;
      to.volume = 0;
      to.currentTime = 0;
      to.play().catch(() => {});
      const steps = 30;
      let i = 0;
      const startVol = from.volume;
      const timer = setInterval(() => {
        i++;
        const r = i / steps;
        from.volume = Math.max(0, startVol * (1 - r));
        to.volume = targetVolume() * r;
        if (i >= steps) {
          clearInterval(timer);
          releaseElement(from);
          to.volume = targetVolume();
          fadeRef.current = null;
        }
      }, (CROSSFADE_SEC * 1000) / steps);
      fadeRef.current = { from, to, timer, qid: next._qid };
      // Przełącz stan od razu: efekt zmiany utworu zobaczy gotowy element.
      dispatch({ type: 'JUMP', index: ni });
    };

    const onTimeUpdate = (e) => {
      const a = e.target;
      if (a !== audioRef.current) return;
      progressStore.set(a.currentTime);
      const s = settingsRef.current;
      if ((s?.autoPlayLast || s?.rememberQueue) && Math.floor(a.currentTime) % 5 === 0) {
        save(STORAGE_KEYS.lastPos, a.currentTime);
      }
      if (!Number.isFinite(a.duration) || a.paused) return;
      maybePreload(a);
      maybeCrossfade(a);
    };
    const onPlaying = (e) => { if (e.target === audioRef.current) errorsRef.current = 0; };
    const onEnded = (e) => {
      if (e.target !== audioRef.current) return;
      if (repeatRef.current === REPEAT_MODES.ONE) {
        e.target.currentTime = 0;
        e.target.play().catch(() => {});
        return;
      }
      advance('ended');
    };
    const onAudioError = (e) => {
      const el = e.target;
      if (!el.getAttribute('src')) return; // zwolniony element
      if (el !== audioRef.current) {
        if (preloadRef.current?.el === el) preloadRef.current = null; // nie udało się wczytać z wyprzedzeniem
        return;
      }
      const song = stateRef.current.queue[stateRef.current.index];
      onErrorRef.current?.(song?.title || song?.path?.split('/').pop() || '?');
      errorsRef.current += 1;
      const limit = Math.min(MAX_ERRORS_IN_ROW, stateRef.current.queue.length);
      if (errorsRef.current >= limit) {
        // Zabezpieczenie przed nieskończoną pętlą (np. repeat ONE albo same brakujące pliki)
        setIsPlaying(false);
        return;
      }
      advance('error');
    };

    els.forEach(el => {
      el.addEventListener('timeupdate', onTimeUpdate);
      el.addEventListener('playing', onPlaying);
      el.addEventListener('ended', onEnded);
      el.addEventListener('error', onAudioError);
    });

    // Pozycja dla MPRIS (KDE/GNOME) co 1 s
    const ticker = setInterval(() => {
      const a = audioRef.current;
      if (!a.paused && a.currentTime > 0) {
        ipcRenderer.send('player:position', Math.floor(a.currentTime * 1_000_000));
      }
    }, 1000);

    return () => {
      els.forEach(el => {
        el.removeEventListener('timeupdate', onTimeUpdate);
        el.removeEventListener('playing', onPlaying);
        el.removeEventListener('ended', onEnded);
        el.removeEventListener('error', onAudioError);
      });
      clearInterval(ticker);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ─── Zapis przy zamknięciu ───────────────────────────────────
  useEffect(() => {
    const onUnload = () => {
      const { queue: q, index } = stateRef.current;
      if (q.length > 0) {
        save(STORAGE_KEYS.queue, q.map(s => s.id));
        save(STORAGE_KEYS.queueIdx, index);
      }
      if (!audioRef.current.paused) save(STORAGE_KEYS.lastPos, audioRef.current.currentTime);
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, []);

  // ─── Głośność ────────────────────────────────────────────────
  useEffect(() => {
    if (!fadeRef.current) audioRef.current.volume = isMuted ? 0 : volume / 100;
    if (settingsRef.current?.rememberVolume !== false) save(STORAGE_KEYS.volume, volume);
  }, [volume, isMuted]);

  // ─── Zapamiętanie kolejki ────────────────────────────────────
  useEffect(() => {
    if ((settings?.rememberQueue || settings?.autoPlayLast) && queue.length > 0) {
      save(STORAGE_KEYS.queue, queue.map(s => s.id));
      save(STORAGE_KEYS.queueIdx, queueIndex);
    }
  }, [queue, queueIndex, settings?.rememberQueue, settings?.autoPlayLast]);

  const sendPlayerUpdate = (song, playing) => {
    if (!song) return;
    ipcRenderer.send('player:update', {
      title: song.title, artist: song.artist,
      album: song.album, cover: getCoverSrc(song.cover) || '',
      duration: song.duration, position: audioRef.current.currentTime, isPlaying: playing,
      volume: isMutedRef.current ? 0 : volumeRef.current / 100,
    });
  };

  // ─── Zmiana bieżącego utworu ─────────────────────────────────
  useEffect(() => {
    if (!currentSong) return;
    const fade = fadeRef.current;
    const pre = preloadRef.current;
    let startedFresh = true;

    if (fade && fade.qid === currentKey) {
      // Crossfade już gra nowy utwór na drugim elemencie: tylko zamiana ról.
      audioRef.current = fade.to;
      preloadRef.current = null;
      startedFresh = false;
    } else {
      cancelFade();
      if (pre && pre.qid === currentKey) {
        // Gapless: następny utwór jest już wczytany, zamieniamy elementy.
        const old = audioRef.current;
        audioRef.current = pre.el;
        preloadRef.current = null;
        releaseElement(old);
        audioRef.current.currentTime = 0;
      } else {
        dropPreload();
        const a = audioRef.current;
        const url = getAudioSrc(currentSong);
        if (decodeURI(a.src || '') !== decodeURI(toAbsoluteUrl(url))) {
          a.src = url;
          a.load();
        }
      }
      audioRef.current.volume = targetVolume();
    }

    const a = audioRef.current;
    if (settings?.autoPlayLast || settings?.rememberQueue) {
      const lastId  = load(STORAGE_KEYS.lastSong, null);
      const lastPos = load(STORAGE_KEYS.lastPos,  0);
      if (startedFresh && lastId === currentSong.id && lastPos > 0 && a.currentTime < 1) a.currentTime = lastPos;
      save(STORAGE_KEYS.lastSong, currentSong.id);
      save(STORAGE_KEYS.lastPos,  0);
    }

    if (isPlayingRef.current) {
      resumeCtx();
      applyReplayGain(currentSong);
      if (startedFresh) applyFadeIn();
      a.play().catch(e => console.error('[PLAY]', e));
    }
    sendPlayerUpdate(currentSong, isPlayingRef.current);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentKey]);

  // Zmiana metadanych bieżącego wpisu (tagi, okładka, ulubione) -> MPRIS/tray
  useEffect(() => {
    if (currentSong) sendPlayerUpdate(currentSong, isPlayingRef.current);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentSong?.title, currentSong?.artist, currentSong?.album, currentSong?.cover]);

  // ─── Play / pauza ────────────────────────────────────────────
  useEffect(() => {
    const a = audioRef.current;
    if (isPlaying) {
      if (!a.getAttribute('src')) return;
      resumeCtx();
      if (currentSong) applyReplayGain(currentSong);
      a.play().catch(() => {});
    } else {
      cancelFade();
      a.pause();
    }
    sendPlayerUpdate(currentSong, isPlaying);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPlaying]);

  // ─── IPC: komendy z MPRIS / traya / klawiszy multimedialnych ──
  useEffect(() => {
    const handler = (_, cmd) => {
      switch (cmd) {
        case 'play':      setIsPlaying(true);    break;
        case 'pause':     setIsPlaying(false);   break;
        case 'playpause': setIsPlaying(p => !p); break;
        case 'next':      handleNextRef.current();  break;
        case 'previous':  handlePrevRef.current();  break;
        default: break;
      }
    };
    ipcRenderer.on('player:command', handler);
    return () => ipcRenderer.removeListener('player:command', handler);
  }, []);

  useEffect(() => {
    const handler = (_, delta) => {
      setIsMuted(false);
      setVolume(v => Math.max(0, Math.min(100, v + Math.round(delta * 100))));
    };
    ipcRenderer.on('player:volume-delta', handler);
    return () => ipcRenderer.removeListener('player:volume-delta', handler);
  }, []);

  useEffect(() => {
    const handler = (_, seconds) => {
      if (!Number.isNaN(seconds)) {
        cancelFade();
        audioRef.current.currentTime = seconds;
        progressStore.set(seconds);
      }
    };
    ipcRenderer.on('app:seek-to', handler);
    return () => ipcRenderer.removeListener('app:seek-to', handler);
  }, [cancelFade]);

  // ─── API kolejki ─────────────────────────────────────────────
  const setIsShuffle = useCallback((valOrFn) => {
    const next = typeof valOrFn === 'function' ? valOrFn(shuffleRef.current) : !!valOrFn;
    if (next === shuffleRef.current) return;
    shuffleRef.current = next; // od razu, żeby playFromList w tym samym kliknięciu to widział
    setIsShuffleState(next);
    dropPreload();
    dispatch({ type: 'SET_SHUFFLE', on: next });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const playFromList = useCallback((song, list) => {
    if (!song) return;
    errorsRef.current = 0;
    const base = Array.isArray(list) && list.some(s => s.id === song.id) ? list : [song, ...(list || [])];
    dispatch({ type: 'SET_LIST', list: base, songId: song.id, shuffle: shuffleRef.current });
    setIsPlaying(true);
  }, []);

  const jumpTo = useCallback((idx) => {
    errorsRef.current = 0;
    dispatch({ type: 'JUMP', index: idx });
    setIsPlaying(true);
  }, []);

  const addToQueue = useCallback((song) => {
    const empty = stateRef.current.queue.length === 0;
    dispatch({ type: 'ADD', song });
    if (empty) setIsPlaying(true);
  }, []);

  const playNextInQueue = useCallback((song) => {
    const empty = stateRef.current.queue.length === 0;
    dispatch({ type: 'PLAY_NEXT', song });
    if (empty) setIsPlaying(true);
  }, []);

  const removeFromQueue = useCallback((idx) => {
    const { queue: q, index } = stateRef.current;
    if (idx === index && q.length === 1) setIsPlaying(false);
    dropPreload();
    dispatch({ type: 'REMOVE', index: idx });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const reorderQueue = useCallback((from, to) => {
    dropPreload();
    dispatch({ type: 'MOVE', from, to });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const clearUpcoming = useCallback(() => {
    dropPreload();
    dispatch({ type: 'CLEAR_UPCOMING' });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Zgodność ze starym API (przywracanie sesji, aktualizacja ulubionych/tagów)
  const setQueue = useCallback((valOrFn) => {
    if (typeof valOrFn === 'function') dispatch({ type: 'MAP_QUEUE', fn: valOrFn });
    else dispatch({ type: 'RESTORE', songs: valOrFn || [], index: stateRef.current.index });
  }, []);
  const setQueueIndex = useCallback((i) => dispatch({ type: 'JUMP', index: i }), []);
  const setCurrentSong = useCallback((valOrFn) => {
    if (typeof valOrFn === 'function') { dispatch({ type: 'PATCH_CURRENT', fn: valOrFn }); return; }
    if (!valOrFn) return;
    const { queue: q, index } = stateRef.current;
    if (q[index]?.id === valOrFn.id) { dispatch({ type: 'PATCH_CURRENT', fn: valOrFn }); return; }
    const found = q.findIndex(s => s.id === valOrFn.id);
    if (found >= 0) dispatch({ type: 'JUMP', index: found });
    else playFromList(valOrFn, [valOrFn]);
  }, [playFromList]);

  const handlePlayPause = useCallback((displayList) => {
    if (!stateRef.current.queue.length && displayList?.length > 0) { playFromList(displayList[0], displayList); return; }
    setIsPlaying(p => !p);
  }, [playFromList]);

  const cycleRepeat = useCallback(() =>
    setRepeatMode(m => m === REPEAT_MODES.OFF ? REPEAT_MODES.ALL : m === REPEAT_MODES.ALL ? REPEAT_MODES.ONE : REPEAT_MODES.OFF), []);

  const seekTo = useCallback((ratio) => {
    const a = audioRef.current;
    const dur = a.duration;
    if (!Number.isFinite(dur)) return;
    cancelFade();
    const newPos = Math.max(0, Math.min(1, ratio)) * dur;
    a.currentTime = newPos;
    progressStore.set(newPos);
    ipcRenderer.send('player:position', Math.floor(newPos * 1_000_000));
    ipcRenderer.send('player:seeked',   Math.floor(newPos * 1_000_000));
  }, [cancelFade]);

  const handleVolumeScroll = useCallback((e) => {
    e.preventDefault();
    const delta = e.deltaY < 0 ? 5 : -5;
    setIsMuted(false);
    setVolume(v => Math.max(0, Math.min(100, v + delta)));
  }, []);

  const setEqGain = useCallback((bandIndex, gainDb) => {
    const f = eqFiltersRef.current[bandIndex];
    if (f) f.gain.value = gainDb;
  }, []);

  // Granica bloku ręcznie dodanych utworów (sekcje w panelu kolejki)
  const manualUpcomingCount = useMemo(() => {
    let n = 0;
    for (let i = queueIndex + 1; i < queue.length && queue[i]._manual; i++) n++;
    return n;
  }, [queue, queueIndex]);

  const api = {
    currentSong, setCurrentSong,
    isPlaying, setIsPlaying,
    getProgress: progressStore.get, setProgress: progressStore.set,
    volume, setVolume,
    isMuted, setIsMuted,
    repeatMode, cycleRepeat,
    isShuffle, setIsShuffle,
    queue, setQueue,
    queueIndex, setQueueIndex,
    manualUpcomingCount,
    audioRef, analyserRef, eqFiltersRef, EQ_FREQS,
    playFromList, addToQueue, playNextInQueue, removeFromQueue, reorderQueue, clearUpcoming, jumpTo,
    handlePlayPause, handleNext, handlePrev,
    seekTo, handleVolumeScroll,
    setEqGain,
  };
  // Tylko w trybie deweloperskim: dostęp z DevTools do testów silnika.
  if (import.meta.env?.DEV) window.__npPlayer = api;
  return api;
}
