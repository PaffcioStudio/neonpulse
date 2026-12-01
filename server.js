'use strict';
// ══════════════════════════════════════════════════════════════
//  NeonPulse Player – Backend Server  (Express + SQLite + SSE)
//  Port: 3001  |  API prefix: /api
//
//  Schema (oryginalna baza):
//    songs        – id TEXT (sha1), path, title, artist, album,
//                   genre, year, duration, cover, lyrics,
//                   mtime, filesize, replaygain, added_at
//    favorites    – song_id TEXT FK → songs.id
//    watched_paths – path TEXT
//    settings     – key, value
// ══════════════════════════════════════════════════════════════

const path       = require('path');
const fs         = require('fs');
const os         = require('os');
const crypto     = require('crypto');
const express    = require('express');
const bodyParser = require('body-parser');
const cors       = require('cors');

// ── Ścieżki danych ──────────────────────────────────────────────
const DATA_DIR = (() => {
  if (process.env.NEONPULSE_DATA) return process.env.NEONPULSE_DATA;
  if (process.platform === 'win32')
    return path.join(process.env.APPDATA || os.homedir(), 'neonpulse');
  if (process.platform === 'darwin')
    return path.join(os.homedir(), 'Library', 'Application Support', 'neonpulse');
  return path.join(os.homedir(), '.neonpulse');
})();

const DB_PATH             = path.join(DATA_DIR, 'library.db');
const COVERS_DIR          = path.join(DATA_DIR, 'covers');
const STATIONS_PATH       = path.join(DATA_DIR, 'stations.json'); // stacje własne + ukryte ID z manifestu
const OPENFM_CACHE_PATH   = path.join(DATA_DIR, 'openfm-stations.json'); // cache listy stacji open.fm
// Ikony stacji open.fm: komplet z GitHuba (openfm-cli/images/png) trafia do
// DATA_DIR/icons/openfm przy starcie serwera (w tle). Folder jest tylko
// dopisywany - aplikacja nigdy go nie czyści; brakujące pliki dociągane przy
// kolejnych startach, marker .complete = pobrano już wszystko.
const OPENFM_ICONS_DIR    = path.join(DATA_DIR, 'icons', 'openfm');
const OPENFM_ICONS_SOURCE = 'https://raw.githubusercontent.com/PaffcioStudio/openfm-cli/main/images/png';

fs.mkdirSync(DATA_DIR,   { recursive: true });
fs.mkdirSync(COVERS_DIR, { recursive: true });

// ── SQLite ──────────────────────────────────────────────────────
const Database = require('better-sqlite3');
const db = new Database(DB_PATH);

db.pragma('journal_mode = WAL');
db.pragma('synchronous  = NORMAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS songs (
    id          TEXT PRIMARY KEY,
    path        TEXT UNIQUE NOT NULL,
    title       TEXT NOT NULL DEFAULT 'Nieznany tytuł',
    artist      TEXT NOT NULL DEFAULT 'Nieznany artysta',
    album       TEXT NOT NULL DEFAULT 'Nieznany album',
    genre       TEXT DEFAULT 'Inne',
    year        INTEGER DEFAULT 0,
    duration    REAL DEFAULT 0,
    cover       TEXT DEFAULT '',
    lyrics      TEXT DEFAULT '',
    mtime       INTEGER DEFAULT 0,
    filesize    INTEGER DEFAULT 0,
    replaygain  REAL DEFAULT 0,
    added_at    INTEGER DEFAULT (strftime('%s','now'))
  );
  CREATE TABLE IF NOT EXISTS favorites (
    song_id TEXT PRIMARY KEY REFERENCES songs(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS watched_paths (
    path TEXT PRIMARY KEY
  );
  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT
  );
  CREATE TABLE IF NOT EXISTS playlists (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    created_at INTEGER DEFAULT (strftime('%s','now')),
    updated_at INTEGER DEFAULT (strftime('%s','now'))
  );
  CREATE TABLE IF NOT EXISTS playlist_songs (
    playlist_id TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
    song_id     TEXT NOT NULL REFERENCES songs(id)     ON DELETE CASCADE,
    position    INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (playlist_id, song_id)
  );
  CREATE INDEX IF NOT EXISTS idx_playlist_songs ON playlist_songs(playlist_id, position);
  CREATE TABLE IF NOT EXISTS play_history (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    song_id   TEXT NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
    played_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
    duration_played REAL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_play_history_song ON play_history(song_id);
  CREATE INDEX IF NOT EXISTS idx_play_history_time ON play_history(played_at);
  CREATE INDEX IF NOT EXISTS idx_artist  ON songs(artist);
  CREATE INDEX IF NOT EXISTS idx_album   ON songs(album);
  CREATE INDEX IF NOT EXISTS idx_path    ON songs(path);
`);

// ── Migracje ─────────────────────────────────────────────────────────────────
try { db.prepare('ALTER TABLE songs ADD COLUMN rating INTEGER DEFAULT 0').run(); } catch {}
try {
  db.prepare(`CREATE TABLE IF NOT EXISTS app_launches (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    launched_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
  )`).run();
} catch {}

// Rejestruj uruchomienie aplikacji
try { db.prepare(`INSERT INTO app_launches (launched_at) VALUES (strftime('%s','now'))`).run(); } catch {}

// ── Pomocnicze ──────────────────────────────────────────────────
const AUDIO_EXT = new Set([
  '.mp3','.flac','.ogg','.wav','.aac','.m4a','.opus','.wma','.ape','.aiff','.aif',
]);
const isAudio = f => AUDIO_EXT.has(path.extname(f).toLowerCase());

// Konwertuj wiersz z bazy na obiekt dla frontu
// (dołącz isFavorite jako boolean)
const favSet = new Set();
function reloadFavSet() {
  const rows = db.prepare('SELECT song_id FROM favorites').all();
  favSet.clear();
  rows.forEach(r => favSet.add(r.song_id));
}
reloadFavSet();

function dbRow(row) {
  if (!row) return null;
  return { ...row, isFavorite: favSet.has(row.id) };
}

// SHA-1 ścieżki jako id (tak jak w oryginalnej bazie)
function songId(filePath) {
  return crypto.createHash('sha1').update(filePath).digest('hex');
}

// ── Parsowanie metadanych ────────────────────────────────────────
// music-metadata 13 to moduł ESM: ładujemy go raz przez dynamiczny import.
let musicMetadataPromise = null;
function loadMusicMetadata() {
  if (!musicMetadataPromise) musicMetadataPromise = import('music-metadata');
  return musicMetadataPromise;
}

// Długość utworu. Szybki odczyt z nagłówków (bez czytania całego pliku) jest
// w tej bibliotece dokładniejszy niż pełne przeliczenie, które dla części
// plików VBR podaje za krótkie wartości. Pełne przeliczenie robimy tylko,
// gdy szybki odczyt nie dał długości albo dał nierealne > 20 min (częsty błąd
// szacowania VBR); wtedy bierzemy krótszą, sensowną wartość.
const DURATION_SUSPICIOUS_SEC = 20 * 60;
async function parseWithDuration(mm, filePath, skipCovers) {
  const meta = await mm.parseFile(filePath, { skipCovers, duration: false });
  const quick = meta.format?.duration;
  if (!quick || quick > DURATION_SUSPICIOUS_SEC) {
    try {
      const full = await mm.parseFile(filePath, { skipCovers: true, duration: true });
      const exact = full.format?.duration;
      if (exact && (!quick || (exact >= 30 && exact < quick))) meta.format.duration = exact;
    } catch {}
  }
  return meta;
}

// Pierwszy gatunek. music-metadata 13 zwraca `genres` (wcześniej `genre`)
// i przestał dzielić pojedynczą wartość TCON z ID3v2.3 po „/” („Rock/Pop” ->
// „Rock”, „Pop”). Odtwarzamy dawną regułę: dzielimy tylko, gdy ID3v2.3 ma jedną
// wartość gatunku; przy kilku wartościach bierzemy pierwszą w całości.
function firstGenre(common, native) {
  const list = (common.genres || common.genre || []).filter(g => typeof g === 'string' && g.trim());
  if (!list.length) return '';
  const v23 = Array.isArray(native?.['ID3v2.3']) && native['ID3v2.3'].some(t => t?.id === 'TCON');
  if (v23 && list.length === 1) return list[0].split('/').map(g => g.trim()).find(Boolean) || '';
  return list[0].trim();
}

async function parseFileMeta(filePath, { withCover = true } = {}) {
  let stat = { mtimeMs: 0, size: 0 };
  try { stat = fs.statSync(filePath); } catch {}

  const base = {
    title:      path.basename(filePath, path.extname(filePath)),
    artist:     'Nieznany artysta',
    album:      'Nieznany album',
    genre:      'Inne',
    year:       0,
    duration:   0,
    cover:      '',
    lyrics:     '',
    mtime:      Math.floor((stat.mtimeMs || 0) / 1000),
    filesize:   stat.size || 0,
    replaygain: 0,
    rating:     0,
  };

  const buildFromMeta = (meta, allowCover = true) => {
    const c = meta.common || {};
    let cover = '';

    if (allowCover) {
      try {
        const pic = c.picture && c.picture[0];
        if (pic?.data) {
          const hash = crypto.createHash('md5').update(pic.data).digest('hex');
          const ext  = (pic.format || 'image/jpeg').split('/')[1] || 'jpg';
          const dest = path.join(COVERS_DIR, `${hash}.${ext}`);
          if (!fs.existsSync(dest)) fs.writeFileSync(dest, pic.data);
          cover = `http://localhost:3001/covers/${hash}.${ext}`;
        }
      } catch (e) {
        // Okładka nie może zablokować dodania utworu do biblioteki.
        console.warn(`[SCAN] Nie udało się zapisać okładki ${filePath}: ${e.message}`);
      }
    }

    let replaygain = 0;
    try {
      // music-metadata 13: replayGainTrackGain (starsze wersje: replaygain_track_gain)
      const rg = c.replayGainTrackGain || c.replaygain_track_gain;
      if (rg && typeof rg.dB === 'number') replaygain = rg.dB;
    } catch {}

    // Odczyt oceny z POPM. Brak POPM oznacza 0, nigdy brak parametru SQL.
    let rating = 0;
    try {
      const native = meta.native || {};
      const id32 = Array.isArray(native['ID3v2.3']) ? native['ID3v2.3'] : [];
      const id324 = Array.isArray(native['ID3v2.4']) ? native['ID3v2.4'] : [];
      const popm = id32.find(t => t?.id === 'POPM') || id324.find(t => t?.id === 'POPM');
      const v = Number(popm?.value?.rating || 0);
      if (v >= 220) rating = 5;
      else if (v >= 168) rating = 4;
      else if (v >= 115) rating = 3;
      else if (v >= 52)  rating = 2;
      else if (v >= 1)   rating = 1;
    } catch {}

    let lyrics = '';
    try {
      const native = meta.native || {};
      const id32 = Array.isArray(native['ID3v2.3']) ? native['ID3v2.3'] : [];
      const id324 = Array.isArray(native['ID3v2.4']) ? native['ID3v2.4'] : [];
      const uslt = id32.find(t => t?.id === 'USLT') || id324.find(t => t?.id === 'USLT');
      if (uslt?.value?.text) lyrics = uslt.value.text;
      else if (Array.isArray(c.lyrics) && c.lyrics.length > 0) {
        const l = c.lyrics[0];
        if (typeof l === 'string' && l.trim()) lyrics = l;
        else if (l && typeof l.text === 'string' && l.text.trim()) lyrics = l.text;
      } else {
        const sylt = id32.find(t => t?.id === 'SYLT') || id324.find(t => t?.id === 'SYLT');
        if (sylt?.value?.text && Array.isArray(sylt.value.text)) {
          lyrics = sylt.value.text.map(e => e.text || e[0] || '').filter(Boolean).join('\n');
        }
      }
    } catch {}

    return {
      title:      c.title        || base.title,
      artist:     c.artist       || (c.artists && c.artists[0]) || base.artist,
      album:      c.album        || base.album,
      genre:      firstGenre(c, meta.native) || base.genre,
      year:       c.year         || 0,
      duration:   Number(meta.format?.duration || 0),
      cover,
      lyrics,
      mtime:      base.mtime,
      filesize:   base.filesize,
      replaygain,
      rating,
    };
  };

  try {
    const mm = await loadMusicMetadata();

    // Pierwsza próba z okładkami. Nie zakładamy jednak, że uszkodzona/egzotyczna
    // sekcja artworku może unieruchomić cały utwór.
    try {
      const meta = await parseWithDuration(mm, filePath, !withCover);
      return buildFromMeta(meta, withCover);
    } catch (firstError) {
      console.warn(`[SCAN] music-metadata (pełne tagi) odrzucił ${filePath}: ${firstError.message}`);

      // Druga próba bez artworku – najważniejsze są tagi i czas trwania.
      try {
        const meta = await parseWithDuration(mm, filePath, true);
        return buildFromMeta(meta, false);
      } catch (secondError) {
        console.warn(`[SCAN] music-metadata (bez okładki) odrzucił ${filePath}: ${secondError.message}`);
      }
    }
  } catch (e) {
    console.warn(`[SCAN] Nie można załadować music-metadata dla ${filePath}: ${e.message}`);
  }

  // Awaryjny parser MP3. Nawet gdy music-metadata nie radzi sobie z konkretnym
  // plikiem/tagiem, utwór nadal trafia do biblioteki i dostaje podstawowe ID3.
  if (path.extname(filePath).toLowerCase() === '.mp3') {
    try {
      const id3 = require('node-id3');
      const tags = id3.read(filePath) || {};
      const yearRaw = tags.year || tags.date || tags.originalReleaseYear || 0;
      const year = parseInt(String(yearRaw).slice(0, 4), 10) || 0;
      return {
        ...base,
        title:  tags.title || base.title,
        artist: tags.artist || tags.performerInfo || base.artist,
        album:  tags.album || base.album,
        genre:  tags.genre || base.genre,
        year,
        rating: 0,
      };
    } catch (e) {
      console.warn(`[SCAN] Awaryjny ID3 też nie odczytał ${filePath}: ${e.message}`);
    }
  }

  // Ostatnia deska ratunku: rekord ma komplet kluczy oczekiwanych przez SQL.
  return base;
}

// ── SSE ─────────────────────────────────────────────────────────
const sseClients = new Set();

function sseEmit(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch { sseClients.delete(res); }
  }
}

// ── Skanowanie ──────────────────────────────────────────────────
let scanRunning = false;
let scanPending = false;
let scanPendingPaths = null;

// Watcher nie uruchamia już pełnego skanu przy każdym zdarzeniu filesystemu.
// Zdarzenie add/change/unlink trafia do małej kolejki i obsługujemy tylko ten plik.
// Pełny scan jest zarezerwowany dla startu, ręcznego Rescan oraz rzadkiego
// reconcile jako zabezpieczenia na filesystemach, które potrafią zgubić event.
const queuedFileEvents = new Map();
let queuedFileTimer = null;
let fileQueueRunning = false;

const RESCAN_FALLBACK_INTERVAL_MS = 60_000;
const FILE_EVENT_DEBOUNCE_MS = 900;

function normalizeFsPath(p) {
  try { return fs.realpathSync.native(p); } catch { return path.resolve(p); }
}

function isInsideWatchedPath(filePath, watchedPaths) {
  const fp = normalizeFsPath(filePath);
  return watchedPaths.some(root => {
    const rp = normalizeFsPath(root);
    return fp === rp || fp.startsWith(rp + path.sep);
  });
}

// Asynchroniczne przejście po katalogach. Serwer działa w głównym procesie
// Electrona, więc synchroniczne readdir/stat blokowały okno przy starcie.
async function collectAudio(dir, results, visited = new Set()) {
  // Używamy stat(), a nie tylko Dirent.isDirectory()/isFile(), żeby
  // biblioteki zawierające dowiązane katalogi/pliki również były skanowane.
  // realpath + visited chroni przed pętlami typu symlink -> rodzic.
  let realDir;
  try {
    realDir = await fs.promises.realpath(dir);
    if (visited.has(realDir)) return;
    visited.add(realDir);
  } catch (e) {
    console.warn(`[SCAN] Nie można otworzyć katalogu: ${dir}: ${e.message}`);
    return;
  }

  let entries;
  try { entries = await fs.promises.readdir(realDir, { withFileTypes: true }); }
  catch (e) {
    console.warn(`[SCAN] Nie można odczytać katalogu: ${realDir}: ${e.message}`);
    return;
  }

  for (const e of entries) {
    const full = path.join(realDir, e.name);
    try {
      // Zwykłe pliki/katalogi rozpoznajemy z Dirent bez dodatkowego stat().
      if (e.isDirectory()) { await collectAudio(full, results, visited); continue; }
      if (e.isFile()) { if (isAudio(e.name)) results.push(full); continue; }
      const st = await fs.promises.stat(full); // dowiązania symboliczne
      if (st.isDirectory()) await collectAudio(full, results, visited);
      else if (st.isFile() && isAudio(e.name)) results.push(full);
    } catch (err) {
      console.warn(`[SCAN] Pomijam ${full}: ${err.message}`);
    }
  }
}

function emitCurrentSong(id, event = 'tags_updated') {
  const song = db.prepare('SELECT * FROM songs WHERE id=?').get(id);
  if (song) sseEmit(event, { id, song: dbRow(song) });
}

// Statements są przygotowane raz. Skanowanie setek plików nie wykonuje już
// prepare() dla każdego utworu.
const scanInsertStmt = db.prepare(`
  INSERT OR IGNORE INTO songs
    (id, path, title, artist, album, genre, year, duration, cover, lyrics, mtime, filesize, replaygain, rating)
  VALUES
    (@id,@path,@title,@artist,@album,@genre,@year,@duration,@cover,@lyrics,@mtime,@filesize,@replaygain,@rating)
`);

const scanUpdateStmt = db.prepare(`
  UPDATE songs SET
    title=@title, artist=@artist, album=@album, genre=@genre, year=@year,
    duration=@duration, cover=CASE WHEN @cover != '' THEN @cover ELSE cover END,
    lyrics=CASE WHEN @lyrics != '' THEN @lyrics ELSE lyrics END,
    mtime=@mtime, filesize=@filesize, replaygain=@replaygain,
    rating=CASE WHEN @rating > 0 THEN @rating ELSE rating END
  WHERE id=@id
`);

async function upsertAudioFile(filePath, reason = 'plik', watchedRoots = null) {
  const fp = normalizeFsPath(filePath);
  if (!isAudio(fp)) return { changed: false, exists: false };

  // Pełny skan podaje już znormalizowane katalogi, żeby nie czytać ich z bazy
  // i nie wołać realpath dla każdego z setek plików.
  const roots = watchedRoots || getWatchedPaths().map(normalizeFsPath);
  if (!roots.some(rp => fp === rp || fp.startsWith(rp + path.sep))) return { changed: false, exists: false };

  let stat;
  try {
    stat = await fs.promises.stat(fp);
    if (!stat.isFile()) return { changed: false, exists: false };
  } catch (e) {
    // Plik mógł zniknąć pomiędzy eventem a obsługą kolejki.
    return { changed: false, exists: false, missing: true };
  }

  const id = songId(fp);
  const mtime = Math.floor(stat.mtimeMs / 1000);
  const filesize = stat.size;
  // Szukamy po id OR po ścieżce, żeby po migracji ze starej wersji ze ścieżkami
  // symlinków nie utworzyć drugiego wpisu dla tego samego fizycznego pliku.
  const existing = db.prepare('SELECT id, path, mtime, filesize FROM songs WHERE id = ? OR path = ? LIMIT 1').get(id, fp);

  // Nic się nie zmieniło – nie parsujemy ponownie ciężkich metadanych.
  if (existing && existing.mtime === mtime && existing.filesize === filesize) {
    return { changed: false, exists: true };
  }

  try {
    const meta = await parseFileMeta(fp);
    const row = {
      id: existing?.id || id,
      path: fp,
      ...meta,
      rating: Number.isFinite(Number(meta.rating)) ? Number(meta.rating) : 0,
    };
    if (!existing) {
      scanInsertStmt.run(row);
      console.log(`[SCAN] Dodano do biblioteki (${reason}): ${fp}`);
      sseEmit('song_added', { path: fp });
      return { changed: true, exists: true, added: true };
    }

    scanUpdateStmt.run(row);
    console.log(`[SCAN] Zaktualizowano (${reason}): ${fp}`);
    emitCurrentSong(id);
    return { changed: true, exists: true, updated: true };
  } catch (e) {
    // Plik może być właśnie kopiowany albo chwilowo zablokowany. Watcher może
    // spróbować go ponownie, a fallback reconcile zrobi to również później.
    console.warn(`[SCAN] Nie udało się przetworzyć ${fp}: ${e.message}`);
    return { changed: false, exists: !!existing, error: e };
  }
}

function removeAudioFile(filePath) {
  const candidates = new Set([path.resolve(filePath), normalizeFsPath(filePath)]);
  const rows = db.prepare('SELECT id, path FROM songs').all();
  const removed = [];

  for (const row of rows) {
    const stored = normalizeFsPath(row.path);
    if (!candidates.has(stored) && !candidates.has(path.resolve(row.path))) continue;
    db.prepare('DELETE FROM songs WHERE id = ?').run(row.id);
    favSet.delete(row.id);
    removed.push(row.id);
    sseEmit('song_removed', { id: row.id });
    console.log(`[SCAN] Usunięto z biblioteki: ${row.path}`);
  }

  if (removed.length) reloadFavSet();
  return removed.length > 0;
}

async function processQueuedFileEvents() {
  if (fileQueueRunning || scanRunning || queuedFileEvents.size === 0) return;
  fileQueueRunning = true;

  try {
    while (!scanRunning && queuedFileEvents.size) {
      const entries = Array.from(queuedFileEvents.entries());
      queuedFileEvents.clear();

      let changed = false;
      for (const [fp, eventName] of entries) {
        if (eventName === 'usunięcie pliku') {
          changed = removeAudioFile(fp) || changed;
          continue;
        }

        const result = await upsertAudioFile(fp, eventName);
        changed = result.changed || changed;
      }

      if (changed) sseEmit('library_changed', {});
    }
  } finally {
    fileQueueRunning = false;
    if (!scanRunning && queuedFileEvents.size) scheduleQueuedFileProcessing();
  }
}

function scheduleQueuedFileProcessing() {
  if (queuedFileTimer) clearTimeout(queuedFileTimer);
  queuedFileTimer = setTimeout(() => {
    queuedFileTimer = null;
    processQueuedFileEvents().catch(e => console.error('[SCAN]', e));
  }, FILE_EVENT_DEBOUNCE_MS);
}

function queueFileEvent(filePath, eventName) {
  const fp = path.resolve(filePath);
  if (!isAudio(fp)) return;

  // Przy szybkim zapisie jednego pliku interesuje nas końcowy stan. add ma
  // pierwszeństwo przed change, a unlink zawsze ma pierwszeństwo przed resztą.
  const previous = queuedFileEvents.get(fp);
  if (eventName === 'usunięcie pliku' || !previous || previous !== 'nowy plik') {
    queuedFileEvents.set(fp, eventName);
  }
  scheduleQueuedFileProcessing();
}

async function scanPaths(paths, { silent = false } = {}) {
  if (scanRunning) {
    scanPending = true;
    scanPendingPaths = paths.slice();
    return;
  }

  scanRunning = true;
  scanPending = false;
  scanPendingPaths = null;

  try {
    // Ręczny/startowy scan jest pełnym skanem i jedynym miejscem, które świadomie
    // przechodzi po całej bibliotece. Watcher nie odpala go dla pojedynczych eventów.
    const watchedPaths = paths.map(normalizeFsPath).filter(p => {
      try { return fs.statSync(p).isDirectory(); } catch { return false; }
    });

    const allFiles = [];
    for (const dir of watchedPaths) await collectAudio(dir, allFiles);
    allFiles.sort();

    if (!silent) sseEmit('status', { isScanning: true, count: 0, total: allFiles.length, scanned: 0 });

    let scanned = 0;
    let changed = false;
    const batchSize = 10;

    for (let i = 0; i < allFiles.length; i += batchSize) {
      const batch = allFiles.slice(i, i + batchSize);
      const results = await Promise.all(batch.map(fp => upsertAudioFile(fp, 'pełny skan', watchedPaths)));
      if (results.some(r => r.changed)) changed = true;
      scanned += batch.length;
      if (!silent) sseEmit('status', { isScanning: true, count: scanned, total: allFiles.length, scanned });
    }

    // Usuwamy wyłącznie wpisy należące do aktualnie obserwowanych katalogów.
    const allInDb = db.prepare('SELECT id, path FROM songs').all();
    const inWatched = p => watchedPaths.some(rp => p === rp || p.startsWith(rp + path.sep));
    for (const row of allInDb) {
      if (inWatched(row.path) && !fs.existsSync(row.path)) {
        db.prepare('DELETE FROM songs WHERE id = ?').run(row.id);
        favSet.delete(row.id);
        sseEmit('song_removed', { id: row.id });
        console.log(`[SCAN] Usunięto z biblioteki: ${row.path}`);
        changed = true;
      }
    }

    reloadFavSet();
    const count = db.prepare('SELECT COUNT(*) as n FROM songs').get().n;
    if (!silent) {
      sseEmit('scan_done', { count, changed });
      sseEmit('status', { isScanning: false, count, scanned, total: allFiles.length });
    }
    if (changed) sseEmit('library_changed', {});
  } finally {
    scanRunning = false;

    // Jeżeli podczas pełnego skanu nadszedł kolejny Rescan, wykonujemy go po
    // zakończeniu bieżącego, bez równoległego mielania bazy.
    if (scanPending) {
      const nextPaths = scanPendingPaths || getWatchedPaths();
      scanPending = false;
      scanPendingPaths = null;
      setImmediate(() => scanPaths(nextPaths).catch(e => console.error('[SCAN]', e)));
    } else if (queuedFileEvents.size) {
      scheduleQueuedFileProcessing();
    }
  }
}

// ── Chokidar + rzadki fallback reconcile ────────────────────────
let watcher = null;

const POLLING_FS = /^(nfs4?|cifs|smb3?|smbfs|fuse(\..*)?|fuseblk|sshfs|9p|davfs|ceph|glusterfs|vboxsf|virtiofs)$/i;
function needsPolling(dir) {
  if (process.platform !== 'linux') return false;
  try {
    const real = normalizeFsPath(dir);
    let best = null;
    for (const line of fs.readFileSync('/proc/mounts', 'utf8').split('\n')) {
      const [, mnt, type] = line.split(' ');
      if (!mnt) continue;
      const m = mnt.replace(/\\040/g, ' ');
      if ((real === m || real.startsWith(m.endsWith('/') ? m : m + '/')) && (!best || m.length > best.m.length)) best = { m, type };
    }
    return best ? POLLING_FS.test(best.type) : false;
  } catch { return false; }
}
let reconcileTimer = null;

function scheduleLibraryScan(reason, options = {}) {
  const paths = getWatchedPaths();
  if (!paths.length) return;
  if (reason) console.log(`[SCANNER] ${reason} – synchronizuję bibliotekę`);
  scanPaths(paths, options).catch(e => console.error('[SCAN]', e));
}

function startWatcher(paths) {
  if (watcher) { try { watcher.close(); } catch {} watcher = null; }
  if (reconcileTimer) { clearInterval(reconcileTimer); reconcileTimer = null; }
  if (queuedFileTimer) { clearTimeout(queuedFileTimer); queuedFileTimer = null; }
  queuedFileEvents.clear();
  if (!paths.length) return;

  try {
    const chokidar = require('chokidar');
    // Na lokalnych systemach plików (ext4, btrfs, xfs...) inotify działa i jest
    // praktycznie darmowy. Polling (stat każdego pliku co sekundę) zostawiamy
    // tylko dla zasobów sieciowych i FUSE, gdzie powiadomienia bywają zawodne.
    const usePolling = paths.some(needsPolling);
    console.log(`[WATCHER] Tryb: ${usePolling ? 'polling' : 'inotify'}`);
    watcher = chokidar.watch(paths, {
      ignored: /(^|[\\/])node_modules([\\/]|$)/,
      persistent: true,
      followSymlinks: true,
      ignoreInitial: true,
      usePolling,
      interval: 1000,
      binaryInterval: 1000,
      awaitWriteFinish: { stabilityThreshold: 1500, pollInterval: 250 },
    });

    const onAudioChange = (fp, eventName) => {
      if (!isAudio(fp)) return;
      console.log(`[SCANNER] ${eventName}: ${fp}`);
      queueFileEvent(fp, eventName);
    };

    watcher.on('add', fp => onAudioChange(fp, 'nowy plik'));
    watcher.on('change', fp => onAudioChange(fp, 'zmiana pliku'));
    watcher.on('unlink', fp => onAudioChange(fp, 'usunięcie pliku'));
    watcher.on('error', e => console.warn('[WATCHER]', e.message));

    // Fallback zostaje celowo rzadki. Normalny przypadek obsługuje polling
    // chokidara (ok. 1 s), więc nie ma potrzeby pełnego skanu co 5 sekund.
    reconcileTimer = setInterval(() => {
      if (scanRunning || fileQueueRunning || queuedFileEvents.size) return;
      scheduleLibraryScan('okresowy reconcile', { silent: true });
    }, RESCAN_FALLBACK_INTERVAL_MS);
  } catch (e) {
    console.warn('[WATCHER]', e.message);
  }
}

// ── Ścieżki muzyczne ────────────────────────────────────────────
function getWatchedPaths() {
  return db.prepare('SELECT path FROM watched_paths').all().map(r => r.path);
}

function addWatchedPath(p) {
  db.prepare('INSERT OR IGNORE INTO watched_paths (path) VALUES (?)').run(p);
}

function removeWatchedPath(p) {
  db.prepare('DELETE FROM watched_paths WHERE path = ?').run(p);
}

// ── Express ─────────────────────────────────────────────────────
const app = express();

// ── Ochrona lokalnego API ───────────────────────────────────────
// Serwer słucha na 127.0.0.1, ale każda strona otwarta w przeglądarce może
// wysyłać zapytania na localhost. Dwie warstwy:
//  1. Origin: zapytania z obcych stron (Origin spoza aplikacji) są odrzucane,
//     zanim cokolwiek się wykona; CORS przepuszcza tylko originy aplikacji.
//  2. Token: proces główny Electrona losuje go przy starcie i dokleja jako
//     nagłówek wyłącznie do zapytań z okna aplikacji (webRequest). Bez niego
//     /api/* zwraca 403. Wyjątek: callback Last.fm otwierany w przeglądarce.
//     Przy samodzielnym `npm run server` (bez Electrona) token nie jest ustawiony.
const API_TOKEN = process.env.NEONPULSE_API_TOKEN || '';
const ALLOWED_ORIGINS = new Set([
  'null', 'file://',
  'http://localhost:5173', 'http://127.0.0.1:5173',
  'http://localhost:3001', 'http://127.0.0.1:3001',
]);
const TOKEN_EXEMPT = new Set(['/api/lastfm/callback']);

app.use(cors({ origin: (origin, cb) => cb(null, !origin || ALLOWED_ORIGINS.has(origin)) }));
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && !ALLOWED_ORIGINS.has(origin)) return res.status(403).json({ error: 'Niedozwolone źródło zapytania' });
  if (API_TOKEN && req.method !== 'OPTIONS' && req.path.startsWith('/api/') && !TOKEN_EXEMPT.has(req.path)
      && req.headers['x-neonpulse-token'] !== API_TOKEN) {
    return res.status(403).json({ error: 'Brak autoryzacji' });
  }
  next();
});
app.use(bodyParser.json());
app.use('/covers', express.static(COVERS_DIR, { maxAge: '7d' }));
app.use('/icons', express.static(path.join(__dirname, 'resources', 'icons'), { maxAge: '30d' }));


// GET /api/audio/:id
// Strumieniowanie lokalnego pliku audio przez backend zamiast file://.
// Dzięki temu renderer uruchomiony z http://localhost:5173 w dev i z file:// w buildzie
// nie blokuje odtwarzania lokalnych MP3/FLAC/OGG przez webSecurity/CSP.
const AUDIO_MIME = {
  '.mp3':  'audio/mpeg',
  '.flac': 'audio/flac',
  '.ogg':  'audio/ogg',
  '.opus': 'audio/ogg',
  '.wav':  'audio/wav',
  '.aac':  'audio/aac',
  '.m4a':  'audio/mp4',
  '.wma':  'audio/x-ms-wma',
  '.ape':  'audio/ape',
  '.aiff': 'audio/aiff',
  '.aif':  'audio/aiff',
};

function audioMime(filePath) {
  return AUDIO_MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

function streamAudioFile(req, res, filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'Plik audio nie istnieje' });
    }

    const stat = fs.statSync(filePath);
    const total = stat.size;
    const range = req.headers.range;
    const mime = audioMime(filePath);

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', mime);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (range) {
      const match = range.match(/bytes=(\d*)-(\d*)/);
      if (!match) {
        res.setHeader('Content-Range', `bytes */${total}`);
        return res.sendStatus(416);
      }

      let start = match[1] ? parseInt(match[1], 10) : 0;
      let end = match[2] ? parseInt(match[2], 10) : total - 1;

      if (!Number.isFinite(start) || start < 0) start = 0;
      if (!Number.isFinite(end) || end >= total) end = total - 1;
      if (start > end || start >= total) {
        res.setHeader('Content-Range', `bytes */${total}`);
        return res.sendStatus(416);
      }

      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
      res.setHeader('Content-Length', String(end - start + 1));
      return fs.createReadStream(filePath, { start, end }).pipe(res);
    }

    res.setHeader('Content-Length', String(total));
    return fs.createReadStream(filePath).pipe(res);
  } catch (e) {
    console.error('[audio]', e.message);
    return res.status(500).json({ error: e.message });
  }
}

app.get('/api/audio/:id', (req, res) => {
  const row = db.prepare('SELECT path FROM songs WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Nie znaleziono utworu w bibliotece' });
  return streamAudioFile(req, res, row.path);
});

// Awaryjny wariant dla obiektów bez id, np. świeżo zaimportowanych list.
// Tylko pliki audio z obserwowanych folderów, nigdy dowolna ścieżka z dysku.
app.get('/api/audio', (req, res) => {
  const filePath = normalizeFsPath(String(req.query.path || ''));
  const roots = getWatchedPaths().map(normalizeFsPath);
  if (!isAudio(filePath) || !roots.some(rp => filePath.startsWith(rp + path.sep))) {
    return res.status(403).json({ error: 'Ścieżka poza biblioteką' });
  }
  return streamAudioFile(req, res, filePath);
});

// GET /api/version
app.get('/api/version', (_req, res) => {
  const pkg = require('./package.json');
  res.json({ version: pkg.version, name: pkg.productName || pkg.name });
});

// GET /api/library
// Bez tekstów piosenek: stanowiły ok. 60% odpowiedzi, a lista ich nie potrzebuje.
// Zamiast tego znacznik hasLyrics; tekst bieżącego utworu pobiera
// /api/lyrics/embedded.
const LIBRARY_COLUMNS = db.prepare('PRAGMA table_info(songs)').all()
  .map(c => c.name).filter(n => n !== 'lyrics').join(', ');
app.get('/api/library', (_req, res) => {
  try {
    const songs = db.prepare(
      `SELECT ${LIBRARY_COLUMNS}, (length(coalesce(lyrics, '')) > 0) AS hasLyrics FROM songs ORDER BY artist, album, title`
    ).all();
    res.json(songs.map(dbRow));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/settings/paths
app.get('/api/settings/paths', (_req, res) => {
  res.json(getWatchedPaths());
});

// POST /api/settings/paths
app.post('/api/settings/paths', (req, res) => {
  const { path: p } = req.body;
  if (!p) return res.status(400).json({ error: 'brak path' });
  addWatchedPath(p);
  const paths = getWatchedPaths();
  startWatcher(paths);
  scanPaths(paths).catch(console.error);
  res.json(paths);
});

// DELETE /api/settings/paths
app.delete('/api/settings/paths', (req, res) => {
  const { path: p } = req.body;
  if (!p) return res.status(400).json({ error: 'brak path' });
  removeWatchedPath(p);
  const paths = getWatchedPaths();
  startWatcher(paths);
  res.json(paths);
});

// POST /api/library/fill-missing
// „Uzupełnij dane z plików”: ponownie czyta tagi wszystkich utworów (także
// niezmienionych), ale tylko UZUPEŁNIA braki w bazie. Niczego wypełnionego nie
// nadpisuje: ręczne zmiany z edytora (np. .m4a zapisywane tylko w bazie)
// i pobrane z internetu okładki zostają. Postęp przez SSE 'status',
// podsumowanie przez SSE 'fill_missing_done'.
let fillMissingRunning = false;
const PLACEHOLDER = { genre: ['', 'Inne'], artist: ['', 'Nieznany artysta'], album: ['', 'Nieznany album'] };
app.post('/api/library/fill-missing', (_req, res) => {
  if (fillMissingRunning || scanRunning) return res.status(409).json({ error: 'Trwa już skanowanie biblioteki' });
  fillMissingRunning = true;
  res.json({ ok: true });
  (async () => {
    const rows = db.prepare('SELECT id, path, genre, artist, album, year, duration, cover, replaygain, lyrics FROM songs').all();
    const stats = { checked: 0, updated: 0, fields: {} };
    const bump = f => { stats.fields[f] = (stats.fields[f] || 0) + 1; };
    sseEmit('status', { isScanning: true, count: 0, total: rows.length, scanned: 0 });
    for (const row of rows) {
      stats.checked++;
      if (stats.checked % 10 === 0) sseEmit('status', { isScanning: true, count: stats.checked, total: rows.length, scanned: stats.checked });
      if (!fs.existsSync(row.path)) continue;
      let m;
      try { m = await parseFileMeta(row.path, { withCover: !row.cover }); } catch { continue; }
      const set = {};
      if (m.duration > 0 && (!(row.duration >= 1) || Math.abs(m.duration - row.duration) > 1)) set.duration = m.duration;
      for (const f of ['genre', 'artist', 'album']) {
        if (PLACEHOLDER[f].includes(row[f] || '') && m[f] && !PLACEHOLDER[f].includes(m[f])) set[f] = m[f];
      }
      if (!row.year && m.year > 0) set.year = m.year;
      if (!row.cover && m.cover) set.cover = m.cover;
      if (!row.replaygain && m.replaygain) set.replaygain = m.replaygain;
      if (!row.lyrics && m.lyrics) set.lyrics = m.lyrics;
      const keys = Object.keys(set);
      if (!keys.length) continue;
      db.prepare(`UPDATE songs SET ${keys.map(k => `${k} = @${k}`).join(', ')} WHERE id = @id`).run({ ...set, id: row.id });
      keys.forEach(bump);
      stats.updated++;
      console.log(`[UZUPEŁNIANIE] ${row.path}: ${keys.join(', ')}`);
    }
    return stats;
  })().then(stats => {
    sseEmit('status', { isScanning: false, count: db.prepare('SELECT COUNT(*) as n FROM songs').get().n });
    sseEmit('fill_missing_done', stats);
    if (stats.updated) sseEmit('library_changed', {});
  }).catch(e => {
    console.error('[UZUPEŁNIANIE]', e);
    sseEmit('status', { isScanning: false });
    sseEmit('fill_missing_done', { error: e.message });
  }).finally(() => { fillMissingRunning = false; });
});

// POST /api/library/rescan
app.post('/api/library/rescan', (_req, res) => {
  scanPaths(getWatchedPaths()).catch(console.error);
  res.json({ ok: true });
});

// POST /api/favorite  – toggle
app.post('/api/favorite', (req, res) => {
  const { id } = req.body;
  if (!id) return res.status(400).json({ error: 'brak id' });
  const exists = db.prepare('SELECT song_id FROM favorites WHERE song_id = ?').get(id);
  let isFavorite;
  if (exists) {
    db.prepare('DELETE FROM favorites WHERE song_id = ?').run(id);
    favSet.delete(id);
    isFavorite = false;
  } else {
    db.prepare('INSERT OR IGNORE INTO favorites (song_id) VALUES (?)').run(id);
    favSet.add(id);
    isFavorite = true;
  }
  sseEmit('favorite_changed', { id, isFavorite });
  res.json({ id, isFavorite });
});

// POST /api/rating  – ustaw ocenę 0-5, zapisz w tagu POPM (MP3)
app.post('/api/rating', (req, res) => {
  const { id, rating } = req.body;
  if (!id) return res.status(400).json({ error: 'Brak id' });
  const r = Math.max(0, Math.min(5, Math.round(Number(rating) || 0)));
  db.prepare('UPDATE songs SET rating=? WHERE id=?').run(r, id);

  // Zapis do tagu POPM w pliku MP3
  const song = db.prepare('SELECT path FROM songs WHERE id=?').get(id);
  if (song?.path?.toLowerCase().endsWith('.mp3')) {
    try {
      const id3 = require('node-id3');
      // POPM: 0=brak, 1=1gwiazdka(1-51), 2=2(52-114), 3=3(115-167), 4=4(168-219), 5=5(220-255)
      const popularimeterMap = [0, 32, 96, 140, 192, 255];
      const popmValue = popularimeterMap[r] || 0;
      if (popmValue > 0) {
        id3.update({ popularimeter: { email: 'NeonPulse', rating: popmValue, counter: 0 } }, song.path);
      } else {
        // rating=0 – usuń tag POPM
        const tags = id3.read(song.path);
        delete tags.popularimeter;
        id3.write(tags, song.path);
      }
    } catch (e) {
      console.warn('[rating] Nie można zapisać POPM:', e.message);
    }
  }

  sseEmit('rating_changed', { id, rating: r });
  res.json({ id, rating: r });
});

// POST /api/bulk-tags  – edycja tagów wielu utworów naraz
app.post('/api/bulk-tags', async (req, res) => {
  const { ids, fields } = req.body;
  if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: 'Brak ids' });

  const allowed = ['title', 'artist', 'album', 'genre', 'year'];
  const updates = Object.fromEntries(
    Object.entries(fields || {}).filter(([k, v]) => allowed.includes(k) && v !== undefined && v !== '')
  );
  if (Object.keys(updates).length === 0) return res.status(400).json({ error: 'Brak pól do aktualizacji' });

  const cols  = Object.keys(updates).map(k => `${k}=@${k}`).join(', ');
  const stmt  = db.prepare(`UPDATE songs SET ${cols} WHERE id=@id`);
  const updateMany = db.transaction((rows) => rows.forEach(row => stmt.run(row)));

  try {
    updateMany(ids.map(id => ({ ...updates, id })));

    // Zapis tagów do pliku (tylko MP3 przez node-id3)
    const id3 = (() => { try { return require('node-id3'); } catch { return null; } })();
    if (id3) {
      const songs = db.prepare(`SELECT id, path FROM songs WHERE id IN (${ids.map(() => '?').join(',')})`)
        .all(...ids);
      for (const song of songs) {
        if (!song.path.toLowerCase().endsWith('.mp3')) continue;
        try {
          const tags = {};
          if (updates.title)  tags.title  = updates.title;
          if (updates.artist) tags.artist = updates.artist;
          if (updates.album)  tags.album  = updates.album;
          if (updates.genre)  tags.genre  = updates.genre;
          if (updates.year)   tags.year   = String(updates.year);
          id3.update(tags, song.path);
        } catch {}
      }
    }

    res.json({ ok: true, updated: ids.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});


app.get('/api/tags/lookup/:id', async (req, res) => {
  const song = db.prepare('SELECT * FROM songs WHERE id = ?').get(req.params.id);
  if (!song) return res.status(404).json({ error: 'Brak utworu' });

  const https = require('https');
  const fetchJson = (url) => new Promise((resolve, reject) => {
    const r = https.get(url, { headers: { 'User-Agent': 'NeonPulsePlayer/3.6 (https://github.com/PaffcioStudio/neonpulse)' } }, (res2) => {
      if (res2.statusCode === 301 || res2.statusCode === 302) { fetchJson(res2.headers.location).then(resolve).catch(reject); return; }
      let data = '';
      res2.on('data', c => data += c);
      res2.on('end', () => { try { resolve(JSON.parse(data)); } catch (e) { reject(e); } });
    });
    r.on('error', reject);
    r.setTimeout(8000, () => { r.destroy(); reject(new Error('timeout')); });
  });

  const results = [];

  // 1. MusicBrainz – recording po tytule+artyście
  try {
    const q = encodeURIComponent(`${song.title || ''} ${song.artist || ''}`);
    const mb = await fetchJson(`https://musicbrainz.org/ws/2/recording/?query=${q}&fmt=json&limit=5`);
    for (const rec of (mb.recordings || []).filter(r => r.score >= 50).slice(0, 5)) {
      const release = rec.releases?.[0];
      results.push({
        source: 'MusicBrainz',
        title:  rec.title || '',
        artist: rec['artist-credit']?.[0]?.artist?.name || '',
        album:  release?.title || '',
        year:   release?.date?.slice(0, 4) || '',
        genre:  rec.tags?.[0]?.name || '',
        mbid:   rec.id,
      });
    }
  } catch { /* niedostępny */ }

  // 2. iTunes – fallback, dobre dane dla popularnych artystów
  try {
    const q = encodeURIComponent(`${song.artist || ''} ${song.title || ''}`);
    const it = await fetchJson(`https://itunes.apple.com/search?term=${q}&media=music&entity=song&limit=5`);
    for (const r of (it.results || []).slice(0, 5)) {
      results.push({
        source: 'iTunes',
        title:  r.trackName || '',
        artist: r.artistName || '',
        album:  r.collectionName || '',
        year:   r.releaseDate?.slice(0, 4) || '',
        genre:  r.primaryGenreName || '',
      });
    }
  } catch { /* niedostępny */ }

  if (!results.length) return res.json({ ok: false, reason: 'Brak wyników' });
  res.json({ ok: true, results });
});

// PUT /api/tags/:id  – edycja tagów ID3 + aktualizacja SQLite
app.put('/api/tags/:id', async (req, res) => {
  const { id } = req.params;
  const { title, artist, album, year, genre } = req.body;

  const song = db.prepare('SELECT path FROM songs WHERE id = ?').get(id);
  if (!song) return res.status(404).json({ error: 'Nie znaleziono utworu' });

  const filePath = song.path;
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Plik nie istnieje' });

  const ext = path.extname(filePath).toLowerCase();

  try {
    if (ext === '.mp3') {
      // Zapis tagów ID3 dla MP3 przez node-id3
      const NodeID3 = require('node-id3');
      const tags = {};
      if (title  !== undefined) tags.title  = String(title  || '');
      if (artist !== undefined) tags.artist = String(artist || '');
      if (album  !== undefined) tags.album  = String(album  || '');
      if (year   !== undefined) tags.year   = String(year   || '');
      if (genre  !== undefined) tags.genre  = String(genre  || '');
      const result = NodeID3.update(tags, filePath);
      if (result instanceof Error) throw result;
    } else if (['.flac', '.ogg', '.m4a', '.aac', '.opus', '.wv'].includes(ext)) {
      // Dla innych formatów – tylko aktualizacja SQLite (music-metadata read-only)
      // Zapis do pliku wymaga specyficznych bibliotek; aktualizujemy bazę i emitujemy SSE
      console.log(`[TAGS] Format ${ext} – tylko aktualizacja DB, nie pliku`);
    } else {
      return res.status(415).json({ error: `Nieobsługiwany format: ${ext}` });
    }

    // Aktualizacja SQLite
    const updates = [];
    const values  = [];
    if (title  !== undefined) { updates.push('title = ?');  values.push(String(title  || '')); }
    if (artist !== undefined) { updates.push('artist = ?'); values.push(String(artist || '')); }
    if (album  !== undefined) { updates.push('album = ?');  values.push(String(album  || '')); }
    if (year   !== undefined) { updates.push('year = ?');   values.push(Number(year)  || 0); }
    if (genre  !== undefined) { updates.push('genre = ?');  values.push(String(genre  || '')); }

    if (updates.length) {
      values.push(id);
      db.prepare(`UPDATE songs SET ${updates.join(', ')} WHERE id = ?`).run(...values);
    }

    const updated = db.prepare('SELECT * FROM songs WHERE id = ?').get(id);
    sseEmit('tags_updated', { id, song: updated });
    res.json({ ok: true, song: updated });
  } catch (err) {
    console.error('[TAGS] Błąd zapisu:', err);
    res.status(500).json({ error: String(err.message || err) });
  }
});

// GET /api/lyrics?path=...  – wczytaj plik .lrc z dysku (204 gdy brak pliku, bez błędów w konsoli)
app.get('/api/lyrics', (req, res) => {
  const { path: lrcPath } = req.query;
  if (!lrcPath) return res.status(400).send('');
  try {
    if (!fs.existsSync(lrcPath)) return res.status(204).end(); // cicho – bez 404 w konsoli
    const content = fs.readFileSync(lrcPath, 'utf8');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.send(content);
  } catch {
    res.status(204).end();
  }
});

// GET /api/lyrics/embedded?songId=...  – pobierz tekst embedded z pliku (live, bez reskanowania)
app.get('/api/lyrics/embedded', async (req, res) => {
  const { songId: id } = req.query;
  if (!id) return res.status(400).json({ error: 'Brak songId' });
  const song = db.prepare('SELECT path, lyrics FROM songs WHERE id = ?').get(id);
  if (!song) return res.status(404).json({ error: 'Brak utworu' });

  // Jeśli mamy w DB – zwróć od razu
  if (song.lyrics && song.lyrics.trim()) {
    return res.json({ lyrics: song.lyrics, source: 'db' });
  }

  // Spróbuj odczytać na żywo z pliku
  try {
    const mm = await loadMusicMetadata();
    const meta = await mm.parseFile(song.path, { skipCovers: true, duration: false });
    const c = meta.common;

    let lyrics = '';

    // USLT native tag
    const uslt = meta.native?.['ID3v2.3']?.find?.(t => t.id === 'USLT')
              || meta.native?.['ID3v2.4']?.find?.(t => t.id === 'USLT');
    if (uslt?.value?.text) lyrics = uslt.value.text;

    // common.lyrics
    if (!lyrics && c.lyrics && c.lyrics.length > 0) {
      const l = c.lyrics[0];
      if (typeof l === 'string') lyrics = l;
      else if (l?.text) lyrics = l.text;
    }

    // SYLT → plain text
    if (!lyrics) {
      const sylt = meta.native?.['ID3v2.3']?.find?.(t => t.id === 'SYLT')
                || meta.native?.['ID3v2.4']?.find?.(t => t.id === 'SYLT');
      if (sylt?.value?.text && Array.isArray(sylt.value.text)) {
        lyrics = sylt.value.text.map(e => e.text || e[0] || '').filter(Boolean).join('\n');
      }
    }

    // Vorbis comment (FLAC/OGG)
    if (!lyrics) {
      const vorbis = meta.native?.vorbis;
      if (vorbis) {
        const tag = vorbis.find(t => t.id?.toLowerCase() === 'lyrics' || t.id?.toLowerCase() === 'unsyncedlyrics');
        if (tag?.value) lyrics = tag.value;
      }
    }

    // Zapisz do DB jeśli znaleziono
    if (lyrics.trim()) {
      db.prepare('UPDATE songs SET lyrics=? WHERE id=?').run(lyrics, id);
    }

    return res.json({ lyrics, source: 'file' });
  } catch (e) {
    console.error('[lyrics/embedded]', e.message);
    return res.json({ lyrics: '', source: 'error' });
  }
});

// POST /api/play  – zarejestruj odtworzenie utworu
app.post('/api/play', (req, res) => {
  const { songId, durationPlayed = 0 } = req.body;
  if (!songId) return res.status(400).json({ error: 'Brak songId' });
  try {
    db.prepare('INSERT INTO play_history (song_id, duration_played) VALUES (?, ?)').run(songId, durationPlayed);
    res.json({ ok: true });
  } catch (e) {
    console.error('[play]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// GET /api/stats/top?limit=50  – najczęściej odtwarzane
app.get('/api/stats/top', (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 50, 200);
  const rows = db.prepare(`
    SELECT s.*, COUNT(ph.id) as play_count, MAX(ph.played_at) as last_played
    FROM songs s
    JOIN play_history ph ON ph.song_id = s.id
    LEFT JOIN favorites f ON f.song_id = s.id
    GROUP BY s.id
    ORDER BY play_count DESC
    LIMIT ?
  `).all(limit);
  res.json(rows.map(r => ({ ...r, isFavorite: !!r.isFavorite || undefined })));
});

// GET /api/stats/daily?days=30  – historia dzienna (ile odtworzeń per dzień)
app.get('/api/stats/daily', (req, res) => {
  const days = Math.min(parseInt(req.query.days) || 30, 365);
  const rows = db.prepare(`
    SELECT
      date(played_at, 'unixepoch', 'localtime') as day,
      COUNT(*) as count,
      SUM(duration_played) as total_seconds
    FROM play_history
    WHERE played_at >= strftime('%s','now','-' || ? || ' days')
    GROUP BY day
    ORDER BY day ASC
  `).all(days);
  res.json(rows);
});

// GET /api/stats/unplayed?days=60  – nie słuchane od X dni
app.get('/api/stats/unplayed', (req, res) => {
  const days = parseInt(req.query.days) || 60;
  const rows = db.prepare(`
    SELECT s.*, MAX(ph.played_at) as last_played, COUNT(ph.id) as play_count
    FROM songs s
    LEFT JOIN play_history ph ON ph.song_id = s.id
    LEFT JOIN favorites f ON f.song_id = s.id
    GROUP BY s.id
    HAVING last_played IS NULL OR last_played < strftime('%s','now','-' || ? || ' days')
    ORDER BY last_played ASC NULLS FIRST
    LIMIT 200
  `).all(days);
  res.json(rows.map(r => ({ ...r, isFavorite: r.isFavorite ? true : undefined })));
});

// GET /api/stats/summary  – ogólne podsumowanie
app.get('/api/stats/summary', (_req, res) => {
  const totalPlays    = db.prepare('SELECT COUNT(*) as n FROM play_history').get().n;
  const totalTime     = db.prepare('SELECT SUM(duration_played) as s FROM play_history').get().s || 0;
  const uniqueSongs   = db.prepare('SELECT COUNT(DISTINCT song_id) as n FROM play_history').get().n;
  const todayPlays    = db.prepare("SELECT COUNT(*) as n FROM play_history WHERE played_at >= strftime('%s','now','start of day')").get().n;
  const thisWeek      = db.prepare("SELECT COUNT(*) as n FROM play_history WHERE played_at >= strftime('%s','now','-7 days')").get().n;
  const totalSize     = db.prepare('SELECT SUM(filesize) as s FROM songs WHERE filesize > 0').get().s || 0;
  const launchesToday = db.prepare("SELECT COUNT(*) as n FROM app_launches WHERE launched_at >= strftime('%s','now','start of day')").get().n;
  const favoritesCount = db.prepare('SELECT COUNT(*) as n FROM favorites').get().n;
  // Średnia sesja = łączny czas odtwarzania / liczba unikalnych dni
  const daysWithPlays = db.prepare("SELECT COUNT(DISTINCT date(played_at,'unixepoch','localtime')) as n FROM play_history").get().n || 1;
  const avgSessionLength = Math.round(totalTime / daysWithPlays);
  res.json({ totalPlays, totalTime, uniqueSongs, todayPlays, thisWeek, totalSize, launchesToday, favoritesCount, avgSessionLength });
});

// GET /api/stats/artists?limit=25  – top artyści wg liczby odtworzeń
app.get('/api/stats/artists', (req, res) => {
  const limit = Math.min(100, parseInt(req.query.limit) || 25);
  const rows = db.prepare(`
    SELECT s.artist, COUNT(ph.id) as play_count, SUM(ph.duration_played) as total_time,
           COUNT(DISTINCT s.id) as track_count,
           (SELECT s2.cover FROM songs s2 WHERE s2.artist = s.artist AND s2.cover != '' ORDER BY s2.added_at DESC LIMIT 1) as cover
    FROM play_history ph
    JOIN songs s ON ph.song_id = s.id
    WHERE s.artist IS NOT NULL AND s.artist != '' AND s.artist != 'Nieznany artysta'
    GROUP BY s.artist
    ORDER BY play_count DESC
    LIMIT ?
  `).all(limit);
  res.json(rows);
});

// GET /api/stats/albums?limit=25  – top albumy wg liczby odtworzeń
app.get('/api/stats/albums', (req, res) => {
  const limit = Math.min(100, parseInt(req.query.limit) || 25);
  const rows = db.prepare(`
    SELECT s.album, s.artist, COUNT(ph.id) as play_count,
           SUM(ph.duration_played) as total_time,
           MAX(s.cover) as cover
    FROM play_history ph
    JOIN songs s ON ph.song_id = s.id
    WHERE s.album IS NOT NULL AND s.album != '' AND s.album != 'Nieznany album'
    GROUP BY s.album, s.artist
    ORDER BY play_count DESC
    LIMIT ?
  `).all(limit);
  res.json(rows);
});

// ── Last.fm Scrobbling ───────────────────────────────────────────────────────

function lastfmSign(params, secret) {
  // 'format' i 'callback' są wykluczone z podpisu wg Last.fm API
  const filtered = Object.fromEntries(Object.entries(params).filter(([k]) => k !== 'format' && k !== 'callback'));
  const str = Object.keys(filtered).sort().map(k => k + filtered[k]).join('') + secret;
  return crypto.createHash('md5').update(str, 'utf8').digest('hex');
}

async function lastfmCall(params, secret) {
  // format=json dodajemy PO obliczeniu podpisu (nie wchodzi do api_sig)
  const { format: _fmt, ...signParams } = params;
  const signed = { ...signParams, api_sig: lastfmSign(signParams, secret), format: 'json' };
  const body = new URLSearchParams(signed).toString();
  const https = require('https');
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'ws.audioscrobbler.com',
      path: '/2.0/',
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'NeonPulsePlayer/3.6' },
    }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => { try { resolve(JSON.parse(data)); } catch { resolve({}); } });
    });
    req.on('error', reject);
    req.setTimeout(8000, () => { req.destroy(); reject(new Error('timeout')); });
    req.write(body);
    req.end();
  });
}

// GET /api/lastfm/callback  – Last.fm redirect po autoryzacji
app.get('/api/lastfm/callback', async (req, res) => {
  const { token } = req.query;
  if (!token) {
    return res.status(400).send('<html><body style="font-family:sans-serif;text-align:center;padding:60px"><h2>Brak tokenu Last.fm</h2><p>Spróbuj ponownie.</p></body></html>');
  }
  const cfg = JSON.parse(db.prepare("SELECT value FROM settings WHERE key='lastfm'").get()?.value || 'null');
  if (!cfg?.apiKey || !cfg?.apiSecret) {
    return res.status(400).send('<html><body style="font-family:sans-serif;text-align:center;padding:60px"><h2>Brak konfiguracji Last.fm</h2><p>Najpierw zapisz API Key i API Secret w ustawieniach NeonPulse.</p></body></html>');
  }
  try {
    const data = await lastfmCall({ method: 'auth.getSession', api_key: cfg.apiKey, token, format: 'json' }, cfg.apiSecret);
    if (data.session) {
      const newCfg = { ...cfg, sessionKey: data.session.key, username: data.session.name };
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('lastfm', ?)").run(JSON.stringify(newCfg));
      sseEmit('lastfm_connected', { username: data.session.name });
      return res.send(`<html><head><style>body{font-family:sans-serif;text-align:center;padding:60px;background:#111;color:#eee}h2{color:#d63f3f}p{color:#aaa}</style></head><body><h2>✓ Połączono z Last.fm</h2><p>Zalogowano jako <strong>${data.session.name}</strong>.</p><p>Możesz zamknąć tę zakładkę i wrócić do NeonPulse.</p><script>setTimeout(()=>window.close(),3000)</script></body></html>`);
    } else {
      return res.status(400).send(`<html><body style="font-family:sans-serif;text-align:center;padding:60px;background:#111;color:#eee"><h2>Błąd Last.fm</h2><p>${data.message || 'Nie udało się uzyskać sesji'}</p></body></html>`);
    }
  } catch (e) {
    return res.status(500).send(`<html><body style="font-family:sans-serif;text-align:center;padding:60px;background:#111;color:#eee"><h2>Błąd połączenia</h2><p>${e.message}</p></body></html>`);
  }
});

// POST /api/lastfm/auth  – utwórz sesję przez token
app.post('/api/lastfm/auth', async (req, res) => {
  const { token } = req.body;
  const cfg = JSON.parse(db.prepare("SELECT value FROM settings WHERE key='lastfm'").get()?.value || 'null');
  if (!cfg?.apiKey || !cfg?.apiSecret) return res.status(400).json({ error: 'Brak konfiguracji Last.fm' });
  if (!token) return res.status(400).json({ error: 'Brak tokenu' });
  try {
    const data = await lastfmCall({ method: 'auth.getSession', api_key: cfg.apiKey, token, format: 'json' }, cfg.apiSecret);
    if (data.session) {
      const newCfg = { ...cfg, sessionKey: data.session.key, username: data.session.name };
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('lastfm', ?)").run(JSON.stringify(newCfg));
      res.json({ ok: true, username: data.session.name });
    } else {
      res.status(400).json({ error: data.error ? data.message : 'Nie udało się uzyskać sesji' });
    }
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/lastfm/scrobble  – wyślij scrobble
app.post('/api/lastfm/scrobble', async (req, res) => {
  const { artist, title, album, duration, timestamp } = req.body;
  const cfg = JSON.parse(db.prepare("SELECT value FROM settings WHERE key='lastfm'").get()?.value || 'null');
  if (!cfg?.sessionKey) return res.status(400).json({ error: 'Brak sesji Last.fm' });
  if (!artist || !title) return res.status(400).json({ error: 'Brak metadanych' });
  try {
    const params = {
      method: 'track.scrobble',
      api_key: cfg.apiKey,
      sk: cfg.sessionKey,
      'artist[0]': artist,
      'track[0]': title,
      'timestamp[0]': String(timestamp || Math.floor(Date.now() / 1000)),
      format: 'json',
    };
    if (album) params['album[0]'] = album;
    if (duration) params['duration[0]'] = String(Math.floor(duration));
    const data = await lastfmCall(params, cfg.apiSecret);
    res.json({ ok: !data.error, data });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/lastfm/nowplaying  – aktualizuj "teraz gra"
app.post('/api/lastfm/nowplaying', async (req, res) => {
  const { artist, title, album, duration } = req.body;
  const cfg = JSON.parse(db.prepare("SELECT value FROM settings WHERE key='lastfm'").get()?.value || 'null');
  if (!cfg?.sessionKey) return res.status(204).end();
  try {
    const params = {
      method: 'track.updateNowPlaying',
      api_key: cfg.apiKey,
      sk: cfg.sessionKey,
      artist, track: title,
      format: 'json',
    };
    if (album) params.album = album;
    if (duration) params.duration = String(Math.floor(duration));
    await lastfmCall(params, cfg.apiSecret);
    res.json({ ok: true });
  } catch { res.status(204).end(); }
});

// GET /api/lastfm/config  – pobierz aktualną konfigurację (bez secretu)
app.get('/api/lastfm/config', (_req, res) => {
  const raw = db.prepare("SELECT value FROM settings WHERE key='lastfm'").get()?.value;
  if (!raw) return res.json({ configured: false });
  const cfg = JSON.parse(raw);
  res.json({ configured: true, apiKey: cfg.apiKey, username: cfg.username || null, hasSession: !!cfg.sessionKey });
});

// POST /api/lastfm/config  – zapisz konfigurację (apiKey + apiSecret)
app.post('/api/lastfm/config', (req, res) => {
  const { apiKey, apiSecret } = req.body;
  if (!apiKey || !apiSecret) return res.status(400).json({ error: 'Brak apiKey lub apiSecret' });
  const existing = JSON.parse(db.prepare("SELECT value FROM settings WHERE key='lastfm'").get()?.value || '{}');
  const cfg = { ...existing, apiKey, apiSecret, sessionKey: existing.sessionKey || null, username: existing.username || null };
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('lastfm', ?)").run(JSON.stringify(cfg));
  res.json({ ok: true });
});

// DELETE /api/lastfm/config  – wyloguj
app.delete('/api/lastfm/config', (_req, res) => {
  db.prepare("DELETE FROM settings WHERE key='lastfm'").run();
  res.json({ ok: true });
});

function parseVersionParts(version) {
  if (!version) return null;
  const match = String(version).trim().match(/^v?(\d+(?:\.\d+){0,3})/i);
  if (!match) return null;
  return match[1].split('.').map(n => Number.parseInt(n, 10));
}

function isVersionNewer(latest, current) {
  const latestParts = parseVersionParts(latest);
  const currentParts = parseVersionParts(current);
  if (!latestParts || !currentParts) return false;

  const length = Math.max(latestParts.length, currentParts.length);
  for (let i = 0; i < length; i++) {
    const latestPart = latestParts[i] || 0;
    const currentPart = currentParts[i] || 0;
    if (latestPart > currentPart) return true;
    if (latestPart < currentPart) return false;
  }
  return false;
}

// GET /api/update/check  – sprawdź czy jest nowa wersja na GitHub
app.get('/api/update/check', async (req, res) => {
  const pkg = require('./package.json');
  const current = pkg.version;
  try {
    const https = require('https');
    // Najnowsze wydanie (/releases/latest), niezależnie od nazwy tagu. Wcześniej
    // czytaliśmy stały tag "release", który przestał być aktualizowany, przez co
    // nowsze wydania z własnym tagiem (np. 3.6.3) nie były wykrywane.
    const data = await new Promise((resolve, reject) => {
      const r = https.get(
        'https://api.github.com/repos/PaffcioStudio/neonpulse/releases/latest',
        { headers: { 'User-Agent': `NeonPulsePlayer/${current}` } },
        resp => {
          let d = '';
          resp.on('data', c => d += c);
          resp.on('end', () => { try { resolve(JSON.parse(d)); } catch { resolve({}); } });
        }
      );
      r.on('error', reject);
      r.setTimeout(8000, () => { r.destroy(); reject(new Error('timeout')); });
    });

    // Wersja z tytułu wydania lub z tagu (np. "3.7.2" albo "v3.7.2")
    const pickVersion = v => { const m = String(v || '').match(/\d+\.\d+\.\d+/); return m ? m[0] : null; };
    const latest = pickVersion(data.name) || pickVersion(data.tag_name);
    const hasUpdate = isVersionNewer(latest, current);

    // Pliki z najnowszego wydania (adres /releases/latest/download/... jest stały)
    const assets = Array.isArray(data.assets) ? data.assets : [];
    const assetUrl = (name) => assets.find(a => a.name === name)?.browser_download_url
      || `https://github.com/PaffcioStudio/neonpulse/releases/latest/download/${name}`;
    const downloads = {
      appimage: assetUrl('NeonPulse.AppImage'),
      deb:      assetUrl('neonpulse-player_amd64.deb'),
    };

    res.json({
      current,
      latest:    latest || current,
      hasUpdate: !!hasUpdate,
      pageUrl:   data.html_url || null,
      downloads,
    });
  } catch (e) {
    res.json({ current, latest: null, hasUpdate: false, error: e.message });
  }
});

// ── Playlist API (DB-backed) ─────────────────────────────────────────────────

// GET /api/playlists
app.get('/api/playlists', (_req, res) => {
  const pls = db.prepare('SELECT * FROM playlists ORDER BY created_at ASC').all();
  const result = pls.map(pl => {
    const songIds = db.prepare('SELECT song_id FROM playlist_songs WHERE playlist_id=? ORDER BY position ASC').all(pl.id).map(r => r.song_id);
    return { ...pl, songIds };
  });
  res.json(result);
});

// POST /api/playlists  – utwórz
app.post('/api/playlists', (req, res) => {
  const { id, name, songIds = [] } = req.body;
  if (!name) return res.status(400).json({ error: 'Brak nazwy' });
  const plId = id || `pl-${Date.now()}`;
  // Utwory, których nie ma już w bibliotece (np. usunięte z dysku), pomijamy:
  // wcześniej klucz obcy przerywał zapytanie błędem 500 i zostawała pusta playlista.
  const exists = db.prepare('SELECT 1 FROM songs WHERE id = ?');
  const ins = db.prepare('INSERT OR IGNORE INTO playlist_songs (playlist_id, song_id, position) VALUES (?, ?, ?)');
  let skipped = 0;
  try {
    db.transaction(() => {
      db.prepare('INSERT OR IGNORE INTO playlists (id, name) VALUES (?, ?)').run(plId, name);
      let pos = 0;
      for (const sid of Array.isArray(songIds) ? songIds : []) {
        if (!exists.get(sid)) { skipped++; continue; }
        ins.run(plId, sid, pos++);
      }
    })();
  } catch (e) {
    console.error('[playlists] Nie utworzono playlisty:', e.message);
    return res.status(500).json({ error: e.message });
  }
  res.json({ ok: true, id: plId, skipped });
});

// PUT /api/playlists/:id  – zmień nazwę
app.put('/api/playlists/:id', (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: 'Brak nazwy' });
  db.prepare("UPDATE playlists SET name=?, updated_at=strftime('%s','now') WHERE id=?").run(name, req.params.id);
  res.json({ ok: true });
});

// DELETE /api/playlists/:id  – usuń
app.delete('/api/playlists/:id', (req, res) => {
  db.prepare('DELETE FROM playlists WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

// POST /api/playlists/:id/songs  – dodaj utwór
app.post('/api/playlists/:id/songs', (req, res) => {
  const { songId } = req.body;
  if (!songId) return res.status(400).json({ error: 'Brak songId' });
  // Klucz obcy: playlista i utwór muszą istnieć (inaczej wcześniej był błąd 500)
  if (!db.prepare('SELECT 1 FROM playlists WHERE id = ?').get(req.params.id)) return res.status(404).json({ error: 'Brak playlisty' });
  if (!db.prepare('SELECT 1 FROM songs WHERE id = ?').get(songId)) return res.status(404).json({ error: 'Brak utworu w bibliotece' });
  const maxPos = db.prepare('SELECT MAX(position) as m FROM playlist_songs WHERE playlist_id=?').get(req.params.id)?.m ?? -1;
  db.prepare('INSERT OR IGNORE INTO playlist_songs (playlist_id, song_id, position) VALUES (?, ?, ?)').run(req.params.id, songId, maxPos + 1);
  db.prepare("UPDATE playlists SET updated_at=strftime('%s','now') WHERE id=?").run(req.params.id);
  res.json({ ok: true });
});

// DELETE /api/playlists/:id/songs/:songId  – usuń utwór z playlisty
app.delete('/api/playlists/:id/songs/:songId', (req, res) => {
  db.prepare('DELETE FROM playlist_songs WHERE playlist_id=? AND song_id=?').run(req.params.id, req.params.songId);
  res.json({ ok: true });
});

// POST /api/playlists/:id/reorder  – zmień kolejność
app.post('/api/playlists/:id/reorder', (req, res) => {
  const { songIds } = req.body;
  if (!Array.isArray(songIds)) return res.status(400).json({ error: 'Brak songIds' });
  const upd = db.prepare('UPDATE playlist_songs SET position=? WHERE playlist_id=? AND song_id=?');
  const tx  = db.transaction(() => { songIds.forEach((sid, i) => upd.run(i, req.params.id, sid)); });
  tx();
  res.json({ ok: true });
});

// ── Radio API (manifest wbudowany + stacje użytkownika) ──────────────────────
//
// Manifest wbudowany: resources/stations/manifest.json (poza asar dzięki
// extraResources – edytowalny po instalacji bez rebuildu). Zawiera stacje
// predefiniowane przez autora aplikacji.
//
// Stacje użytkownika + lista ukrytych ID z manifestu: DATA_DIR/stations.json
// (analogicznie do app-settings.json w electron-main.js, ale osobny plik
// żeby nie mieszać z ustawieniami playera).
//
// Specjalny typ "lanbeats" – wsparcie dla własnego serwera LanBeats (LAN-owe
// radio autora). Traktowany jak zwykła stacja pod względem streamu (MP3 przez
// /stream), ale front dociąga metadane now-playing z endpointu /status zamiast
// polegać wyłącznie na tagach ICY. Nigdy nie pojawia się w manifeście ani w UI
// jako osobna kategoria – to zwykła stacja z type:"lanbeats" dodana ręcznie.

function manifestPath() {
  // W dev: __dirname/resources/stations/manifest.json
  // W paczce: process.resourcesPath/stations/manifest.json (extraResources)
  const packaged = process.resourcesPath
    ? path.join(process.resourcesPath, 'stations', 'manifest.json')
    : null;
  if (packaged && fs.existsSync(packaged)) return packaged;
  return path.join(__dirname, 'resources', 'stations', 'manifest.json');
}

function loadManifestStations() {
  try {
    const raw = fs.readFileSync(manifestPath(), 'utf8');
    const data = JSON.parse(raw);
    if (!Array.isArray(data.stations)) return [];
    return data.stations
      .filter(s => s && s.id && s.name && s.url)
      .map(s => ({
        id: String(s.id),
        name: String(s.name),
        url: String(s.url),
        genre: s.genre ? String(s.genre) : '',
        type: s.type === 'lanbeats' ? 'lanbeats' : 'icecast',
        favicon: s.favicon ? String(s.favicon) : '',
        source: 'manifest',
        // Alternatywne oddziały/mirrory tej samej stacji (np. rozszczepienia
        // regionalne sieci radiowych - ten sam program z lokalnymi wstawkami,
        // czasem inny, stabilniejszy CDN). Każdy wariant: { id, label, url }.
        // Wybór użytkownika trzymany osobno w stations.json (manifestVariantSelections),
        // manifest sam jest tylko listą możliwości, nieedytowaną przez appkę.
        variants: Array.isArray(s.variants)
          ? s.variants
              .filter(v => v && v.id && v.label && v.url)
              .map(v => ({ id: String(v.id), label: String(v.label), url: String(v.url) }))
          : [],
      }));
  } catch {
    return [];
  }
}

function loadUserStations() {
  try {
    const raw = fs.readFileSync(STATIONS_PATH, 'utf8');
    const data = JSON.parse(raw);
    return {
      stations: Array.isArray(data.stations) ? data.stations : [],
      hiddenManifestIds: Array.isArray(data.hiddenManifestIds) ? data.hiddenManifestIds : [],
      // Cache ikonek dociągniętych automatycznie dla stacji z manifestu, które
      // same nie mają favicon ustawionego. Klucz = id stacji z manifestu,
      // wartość = URL ikonki. Osobno od manifestu, bo manifest to plik
      // "źródłowy" edytowalny przez autora, nie miejsce na dane sesyjne.
      manifestFaviconCache: (data.manifestFaviconCache && typeof data.manifestFaviconCache === 'object')
        ? data.manifestFaviconCache : {},
      // Wybrany wariant (np. oddział regionalny) dla stacji z manifestu, które
      // mają pole "variants". Klucz = id stacji, wartość = id wariantu.
      // Brak wpisu = użyj domyślnego url ze stacji (pierwszy/główny oddział).
      manifestVariantSelections: (data.manifestVariantSelections && typeof data.manifestVariantSelections === 'object')
        ? data.manifestVariantSelections : {},
    };
  } catch {
    return { stations: [], hiddenManifestIds: [], manifestFaviconCache: {}, manifestVariantSelections: {} };
  }
}

function saveUserStations(data) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STATIONS_PATH, JSON.stringify(data, null, 2));
}

// GET /api/stations – połączona lista: manifest (bez ukrytych) + własne
// Zastosuj wybrany wariant (jeśli jest) do stacji z manifestu: podmienia url
// na ten z wybranego wariantu i dołącza activeVariantId, żeby frontend mógł
// podświetlić właściwą pozycję w selektorze miasta/oddziału.
function applyVariantSelection(station, manifestVariantSelections) {
  if (!station.variants || station.variants.length === 0) return station;
  const selectedId = manifestVariantSelections[station.id];
  const selected = selectedId ? station.variants.find(v => v.id === selectedId) : null;
  return {
    ...station,
    url: selected ? selected.url : station.url,
    activeVariantId: selected ? selected.id : null, // null = domyślny/główny oddział
  };
}

// ─── Ikony stacji open.fm ────────────────────────────────────────────────────
// Postęp pobierania wystawiamy przez /api/stations/openfm/icons/status dla
// toastu we froncie; same pliki serwuje /api/stations/openfm/icon/<plik>.

function openfmIconsListPath() {
  // W dev: __dirname/resources/stations/openfm-icons.json
  // W paczce: process.resourcesPath/stations/openfm-icons.json (extraResources)
  const packaged = process.resourcesPath
    ? path.join(process.resourcesPath, 'stations', 'openfm-icons.json')
    : null;
  if (packaged && fs.existsSync(packaged)) return packaged;
  return path.join(__dirname, 'resources', 'stations', 'openfm-icons.json');
}

const openfmIconState = { running: false, done: 0, total: 0, failed: [], complete: false };

function openfmIconManifest() {
  try {
    const list = JSON.parse(fs.readFileSync(openfmIconsListPath(), 'utf8'));
    if (Array.isArray(list) && list.length) return list.map(String);
  } catch {}
  return null;
}

function slugIconCandidates(slug) {
  const safe = String(slug || '').toLowerCase().replace(/[^a-z0-9-]/g, '');
  if (!safe) return [];
  return [`${safe}.jpg`, `${safe}.jpeg`, `${safe}.png`];
}

function findOpenfmIconFile(slug) {
  for (const cand of slugIconCandidates(slug)) {
    try {
      const p = path.join(OPENFM_ICONS_DIR, cand);
      if (fs.statSync(p).size > 0) return cand;
    } catch {}
  }
  return null;
}

function openfmIconUrl(file) {
  return `http://127.0.0.1:${PORT}/api/stations/openfm/icon/${encodeURIComponent(file)}`;
}

async function downloadOpenfmIcons() {
  const files = openfmIconManifest();
  if (!files || !files.length) {
    console.warn('[openfm-icons] brak listy plików ikon (openfm-icons.json) - pomijam');
    return;
  }
  fs.mkdirSync(OPENFM_ICONS_DIR, { recursive: true });

  // Komplet pobrany wcześniej (marker + wszystkie pliki obecne) -> nic nie robimy
  try {
    const marker = fs.readFileSync(path.join(OPENFM_ICONS_DIR, '.complete'), 'utf8').trim();
    const allThere = files.every(f => {
      try { return fs.statSync(path.join(OPENFM_ICONS_DIR, f)).size > 0; } catch { return false; }
    });
    if (marker === String(files.length) && allThere) {
      Object.assign(openfmIconState, { running: false, done: files.length, total: files.length, failed: [], complete: true });
      console.log('[openfm-icons] komplet ikon już w cache - pomijam pobieranie');
      return;
    }
  } catch {}

  const missing = files.filter(f => {
    try { return fs.statSync(path.join(OPENFM_ICONS_DIR, f)).size <= 0; } catch { return true; }
  });
  Object.assign(openfmIconState, { running: true, total: files.length, done: files.length - missing.length, failed: [], complete: false });

  if (missing.length === 0) {
    fs.writeFileSync(path.join(OPENFM_ICONS_DIR, '.complete'), String(files.length));
    Object.assign(openfmIconState, { running: false, complete: true });
    return;
  }

  console.log(`[openfm-icons] pobieranie ikon: brakuje ${missing.length}/${files.length}`);
  const https = require('https');
  const downloadOne = (file) => new Promise((resolve) => {
    const url  = `${OPENFM_ICONS_SOURCE}/${encodeURIComponent(file)}`;
    const dest = path.join(OPENFM_ICONS_DIR, file);
    const tmp  = `${dest}.part`;
    const cleanup = () => { try { fs.unlinkSync(tmp); } catch {} };
    const req = https.get(url, { timeout: 20000, headers: { 'User-Agent': 'NeonPulse-Player/3.6' } }, (res) => {
      if (res.statusCode !== 200) { res.resume(); cleanup(); return resolve(false); }
      const out = fs.createWriteStream(tmp);
      res.pipe(out);
      out.on('finish', () => { try { fs.renameSync(tmp, dest); resolve(true); } catch { cleanup(); resolve(false); } });
      out.on('error', () => { cleanup(); resolve(false); });
    });
    req.on('timeout', () => { req.destroy(); cleanup(); resolve(false); });
    req.on('error', () => { cleanup(); resolve(false); });
  });

  // Mały pool równoległości - 151 plików po kolei trwałoby za długo
  let idx = 0;
  const worker = async () => {
    while (idx < missing.length) {
      const file = missing[idx++];
      const ok = await downloadOne(file);
      if (ok) openfmIconState.done += 1; else openfmIconState.failed.push(file);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);

  openfmIconState.running = false;
  if (openfmIconState.failed.length === 0) {
    fs.writeFileSync(path.join(OPENFM_ICONS_DIR, '.complete'), String(files.length));
    openfmIconState.complete = true;
    console.log(`[openfm-icons] komplet (${files.length}) w cache`);
  } else {
    console.warn(`[openfm-icons] nieudane pobrania: ${openfmIconState.failed.join(', ')} - retry przy następnym starcie serwera`);
  }
}

app.get('/api/stations', (_req, res) => {
  const manifestStations = loadManifestStations();
  const { stations: userStations, hiddenManifestIds, manifestFaviconCache, manifestVariantSelections } = loadUserStations();

  // Wstrzyknij lokalną ikonę z cache open.fm, jeśli stacja jeszcze jej nie ma:
  // openfm po slugu, manifest/pozostałe po id, na końcu po spłaszczonym name.
  // Dla stacji open.fm bez pliku lokalnego - logoUrl z cache scrape'a open.fm
  // (część stacji nie ma ikony w openfm-cli, np. trance).
  const openfmLogos = openfmLogosBySlug();
  const withIcon = (s) => {
    if (s.favicon) return s;
    const candidates = [];
    if (s.type === 'openfm' && s.slug) candidates.push(s.slug);
    if (s.id) candidates.push(s.id);
    if (s.name) candidates.push(String(s.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''));
    for (const cand of candidates) {
      const file = findOpenfmIconFile(cand);
      if (file) return { ...s, favicon: openfmIconUrl(file) };
    }
    if (s.type === 'openfm' && s.slug && openfmLogos[s.slug]) {
      return { ...s, favicon: openfmLogos[s.slug] };
    }
    return s;
  };

  const visibleManifest = manifestStations
    .filter(s => !hiddenManifestIds.includes(s.id))
    .map(s => withIcon(applyVariantSelection({ ...s, favicon: s.favicon || manifestFaviconCache[s.id] || '', isHidden: false }, manifestVariantSelections)));

  const ownStations = userStations.map(s => withIcon({ ...s, source: 'user', isHidden: false }));

  res.json({
    stations: [...visibleManifest, ...ownStations],
    hiddenManifestIds,
  });
});

// GET /api/stations/openfm/icons/status – postęp pobierania ikon (polling toastu)
app.get('/api/stations/openfm/icons/status', (_req, res) => {
  res.json({ ...openfmIconState });
});

// GET /api/stations/openfm/icon/<plik> – serwuje ikonę z cache (nowe pliki .png; obsługa starszych .jpg/.jpeg pozostaje)
app.get('/api/stations/openfm/icon/:file', (req, res) => {
  const file = String(req.params.file || '');
  if (!/^[a-z0-9-]+(\.jpg|\.jpeg|\.png)$/i.test(file)) return res.status(400).end();
  const p = path.join(OPENFM_ICONS_DIR, file);
  try {
    if (fs.statSync(p).size > 0) {
      res.set('Cache-Control', 'public, max-age=604800');
      return res.sendFile(p);
    }
  } catch {}
  res.status(404).end();
});

// POST /api/stations/auto-fetch-favicons – jednorazowo dociągnij ikonki dla
// stacji z manifestu, które ich nie mają, przez Radio-Browser. Wołane przez
// front raz na sesję (np. przy wejściu w zakładkę Radio) - wyniki cache'owane
// w stations.json, więc kolejne wywołania pomijają już znalezione stacje.
app.post('/api/stations/auto-fetch-favicons', async (_req, res) => {
  const manifestStations = loadManifestStations();
  const data = loadUserStations();
  const missing = manifestStations.filter(s => !s.favicon && !data.manifestFaviconCache[s.id]);

  if (missing.length === 0) return res.json({ updated: 0 });

  const https = require('https');
  const fetchOne = (name) => new Promise((resolve) => {
    const target = `https://de1.api.radio-browser.info/json/stations/byname/${encodeURIComponent(name)}?limit=3&hidebroken=true&order=votes&reverse=true`;
    const r = https.get(target, { timeout: 4000, headers: { 'User-Agent': 'NeonPulse-Player/1.0' } }, (r2) => {
      let body = '';
      r2.on('data', c => body += c);
      r2.on('end', () => {
        try {
          const list = JSON.parse(body);
          const withIcon = Array.isArray(list) ? list.find(s => s.favicon && s.favicon.trim()) : null;
          resolve(withIcon?.favicon || null);
        } catch { resolve(null); }
      });
    });
    r.on('error', () => resolve(null));
    r.on('timeout', () => { r.destroy(); resolve(null); });
  });

  let updated = 0;
  for (const station of missing) {
    const favicon = await fetchOne(station.name);
    if (favicon) {
      data.manifestFaviconCache[station.id] = favicon;
      updated++;
    }
  }
  if (updated > 0) saveUserStations(data);
  res.json({ updated });
});

// GET /api/stations/hidden – pełne dane ukrytych stacji manifestu (do listy "Ukryte" w UI)
app.get('/api/stations/hidden', (_req, res) => {
  const manifestStations = loadManifestStations();
  const { hiddenManifestIds, manifestFaviconCache, manifestVariantSelections } = loadUserStations();
  const hidden = manifestStations
    .filter(s => hiddenManifestIds.includes(s.id))
    .map(s => applyVariantSelection({ ...s, favicon: s.favicon || manifestFaviconCache[s.id] || '', isHidden: true }, manifestVariantSelections));
  res.json({ stations: hidden });
});

// POST /api/stations – dodaj własną stację { name, url, genre?, favicon?, type? }
app.post('/api/stations', (req, res) => {
  const { name, url, genre, favicon, type, slug } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: 'Brak nazwy stacji' });
  const isOpenfm = type === 'openfm';
  if (isOpenfm && (!slug || !slug.trim())) return res.status(400).json({ error: 'Brak slug stacji open.fm' });
  if (!isOpenfm && (!url || !url.trim())) return res.status(400).json({ error: 'Brak adresu URL stacji' });

  const data = loadUserStations();
  const station = {
    id: `st-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    name: name.trim(),
    // Stacje open.fm nie mają stałego URL (token wygasa) - url tu jest tylko
    // placeholderem/etykietą, useRadioPlayer dla type:"openfm" czyta zawsze
    // "slug" i dociąga świeży URL z backendu tuż przed odtworzeniem.
    url: isOpenfm ? '' : url.trim(),
    slug: isOpenfm ? slug.trim() : undefined,
    genre: (genre || '').trim(),
    favicon: (favicon || '').trim(),
    type: type === 'lanbeats' ? 'lanbeats' : isOpenfm ? 'openfm' : 'icecast',
    addedAt: Date.now(),
  };
  data.stations.push(station);
  saveUserStations(data);
  res.json({ ok: true, station });
});

// PUT /api/stations/:id – edytuj własną stację
app.put('/api/stations/:id', (req, res) => {
  const { name, url, genre, favicon } = req.body || {};
  const data = loadUserStations();
  const idx = data.stations.findIndex(s => s.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Nie znaleziono stacji' });

  if (name !== undefined)    data.stations[idx].name    = String(name).trim();
  if (url !== undefined)     data.stations[idx].url     = String(url).trim();
  if (genre !== undefined)   data.stations[idx].genre   = String(genre).trim();
  if (favicon !== undefined) data.stations[idx].favicon = String(favicon).trim();

  saveUserStations(data);
  res.json({ ok: true, station: data.stations[idx] });
});

// DELETE /api/stations/:id – usuń własną stację
app.delete('/api/stations/:id', (req, res) => {
  const data = loadUserStations();
  const before = data.stations.length;
  data.stations = data.stations.filter(s => s.id !== req.params.id);
  if (data.stations.length === before) return res.status(404).json({ error: 'Nie znaleziono stacji' });
  saveUserStations(data);
  res.json({ ok: true });
});

// POST /api/stations/:id/hide – ukryj stację z manifestu (nie da się usunąć, tylko ukryć)
app.post('/api/stations/:id/hide', (req, res) => {
  const data = loadUserStations();
  if (!data.hiddenManifestIds.includes(req.params.id)) data.hiddenManifestIds.push(req.params.id);
  saveUserStations(data);
  res.json({ ok: true });
});

// POST /api/stations/:id/unhide – przywróć ukrytą stację z manifestu
app.post('/api/stations/:id/unhide', (req, res) => {
  const data = loadUserStations();
  data.hiddenManifestIds = data.hiddenManifestIds.filter(id => id !== req.params.id);
  saveUserStations(data);
  res.json({ ok: true });
});

// POST /api/stations/:id/variant – wybierz oddział/wariant stacji z manifestu
// (np. "Gdańsk" zamiast domyślnego "Poznań" dla Radia Złote Przeboje).
// { variantId: "..." } albo { variantId: null } żeby wrócić do domyślnego.
app.post('/api/stations/:id/variant', (req, res) => {
  const { variantId } = req.body || {};
  const manifestStations = loadManifestStations();
  const station = manifestStations.find(s => s.id === req.params.id);
  if (!station) return res.status(404).json({ error: 'Nie znaleziono stacji' });

  if (variantId && !station.variants.some(v => v.id === variantId)) {
    return res.status(400).json({ error: `Stacja nie ma wariantu "${variantId}"` });
  }

  const data = loadUserStations();
  if (variantId) data.manifestVariantSelections[req.params.id] = variantId;
  else delete data.manifestVariantSelections[req.params.id];
  saveUserStations(data);
  res.json({ ok: true });
});

// POST /api/stations/import – import z pliku M3U/M3U8/XML (XSPF) – linki streamów
app.post('/api/stations/import', (req, res) => {
  const { content, filename } = req.body || {};
  if (!content) return res.status(400).json({ error: 'Brak zawartości' });

  const ext = (filename || '').split('.').pop().toLowerCase();
  const parsed = []; // { name, url }

  if (ext === 'm3u' || ext === 'm3u8') {
    const lines = content.split(/\r?\n/).map(l => l.trim());
    let pendingName = null;
    for (const line of lines) {
      if (!line) continue;
      if (line.startsWith('#EXTINF:')) {
        const comma = line.indexOf(',');
        pendingName = comma !== -1 ? line.slice(comma + 1).trim() : null;
        continue;
      }
      if (line.startsWith('#')) continue;
      parsed.push({ name: pendingName || line, url: line });
      pendingName = null;
    }
  } else if (ext === 'xml' || ext === 'xspf') {
    // XSPF: <track><location>URL</location><title>NAZWA</title></track>
    const trackBlocks = content.match(/<track>[\s\S]*?<\/track>/gi) || [];
    for (const block of trackBlocks) {
      const locMatch   = block.match(/<location>(.*?)<\/location>/i);
      const titleMatch = block.match(/<title>(.*?)<\/title>/i);
      if (locMatch) {
        parsed.push({
          url: locMatch[1].trim(),
          name: titleMatch ? titleMatch[1].trim() : locMatch[1].trim(),
        });
      }
    }
    // Fallback – gołe <location> bez <track> (niektóre generatory)
    if (parsed.length === 0) {
      const locs = content.match(/<location>(.*?)<\/location>/gi) || [];
      for (const l of locs) {
        const url = l.replace(/<\/?location>/gi, '').trim();
        if (url) parsed.push({ name: url, url });
      }
    }
  } else {
    return res.status(415).json({ error: 'Nieobsługiwany format. Użyj M3U, M3U8 lub XML/XSPF.' });
  }

  if (parsed.length === 0) return res.status(422).json({ error: 'Nie znaleziono żadnych stacji w pliku' });

  const data = loadUserStations();
  const added = parsed.map(p => {
    const station = {
      id: `st-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      name: p.name || p.url,
      url: p.url,
      genre: '',
      favicon: '',
      type: 'icecast',
      addedAt: Date.now(),
    };
    data.stations.push(station);
    return station;
  });
  saveUserStations(data);
  res.json({ ok: true, added, count: added.length });
});

// GET /api/stations/lookup-favicon?name=X – szuka ikonki stacji w bazie
// Radio-Browser (community-driven katalog stacji internetowych, radio-browser.info).
// Zwraca kilka trafień z favicon, żeby użytkownik mógł wybrać właściwe -
// nazwy stacji bywają niejednoznaczne (kilka rozgłośni o podobnej nazwie
// w różnych krajach). Proxy przez backend, żeby ominąć CORS w rendererze.
app.get('/api/stations/lookup-favicon', async (req, res) => {
  const name = (req.query.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Brak parametru name' });
  try {
    const target = `https://de1.api.radio-browser.info/json/stations/byname/${encodeURIComponent(name)}?limit=8&hidebroken=true&order=votes&reverse=true`;
    const https = require('https');
    const body = await new Promise((resolve, reject) => {
      const r = https.get(target, {
        timeout: 5000,
        headers: { 'User-Agent': 'NeonPulse-Player/1.0' },
      }, (r2) => {
        let data = '';
        r2.on('data', c => data += c);
        r2.on('end', () => resolve(data));
      });
      r.on('error', reject);
      r.on('timeout', () => { r.destroy(); reject(new Error('timeout')); });
    });
    const stations = JSON.parse(body);
    const results = (Array.isArray(stations) ? stations : [])
      .filter(s => s.favicon && s.favicon.trim())
      .map(s => ({
        name: s.name,
        favicon: s.favicon,
        country: s.countrycode || '',
        tags: s.tags || '',
      }))
      .slice(0, 6);
    res.json({ results });
  } catch (e) {
    res.status(502).json({ error: 'Nie udało się połączyć z Radio-Browser', detail: e.message });
  }
});

// ── open.fm – dynamiczne tokeny streamu ───────────────────────────────────
//
// open.fm chroni swoje strumienie podpisanymi, wygasającymi URL-ami (token
// w query stringu, ważny prawdopodobnie kilkadziesiąt minut - dokładny czas
// nieudokumentowany, więc traktujemy każdy URL jako jednorazowy). Dlatego
// stacje open.fm w NeonPulse to nie zwykły stały "url", tylko "slug" +
// type:"openfm" - świeży URL jest pobierany dynamicznie tuż przed każdym
// odtworzeniem (patrz POST /api/stations/openfm/token poniżej), zamiast być
// zapisany raz w manifeście czy w stations.json, gdzie szybko by się
// zdezaktualizował.
//
// Lista dostępnych stacji (slug + nazwa) jest scrape'owana z open.fm i
// cache'owana lokalnie na 7 dni - identyczna logika jak w oryginalnym
// skrypcie bash (openfm-play.sh), tylko przeniesiona do backendu.
const OPENFM_UA = 'Mozilla/5.0 (X11; Linux x86_64; rv:153.0) Gecko/20100101 Firefox/153.0';
const OPENFM_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// Jednorazowa próba "samonaprawy" cache o logoUrl na cały czas życia procesu -
// bez tego offline ogniwo otwarcia przeglądarki wisiałoby 8s na nieudanym fetchu.
let openfmLogoHealTried = false;

function loadOpenfmCache() {
  try {
    const raw = JSON.parse(fs.readFileSync(OPENFM_CACHE_PATH, 'utf8'));
    if (!Array.isArray(raw.stations) || !raw.fetchedAt) return null;
    if (Date.now() - raw.fetchedAt > OPENFM_MAX_AGE_MS) return null;
    return raw.stations;
  } catch {
    return null;
  }
}

function saveOpenfmCache(stations) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(OPENFM_CACHE_PATH, JSON.stringify({ fetchedAt: Date.now(), stations }, null, 2));
}

// slug → logoUrl prosto z cache, BEZ limitu TTL. Ikona nie "przedawnia się"
// jak lista stacji, a inject ikon ma działać też zanim przeglądarka open.fm
// odświeży cache świeżym scrape'em.
function openfmLogosBySlug() {
  try {
    const raw = JSON.parse(fs.readFileSync(OPENFM_CACHE_PATH, 'utf8'));
    if (!Array.isArray(raw.stations)) return {};
    return Object.fromEntries(
      raw.stations.filter(s => s?.slug && s?.logoUrl).map(s => [s.slug, s.logoUrl])
    );
  } catch {
    return {};
  }
}

// Uzupełnij każdą stację katalogu o favicon: najpierw lokalny plik z cache
// openfm-cli (działa offline), a gdy go nie ma - logoUrl prosto z CDN open.fm.
function decorateOpenfmIcons(stations) {
  const logos = openfmLogosBySlug();
  return stations.map(s => {
    if (s.favicon) return s;
    const local = findOpenfmIconFile(s.slug);
    if (local) return { ...s, favicon: openfmIconUrl(local) };
    const remote = s.logoUrl || logos[s.slug];
    return remote ? { ...s, favicon: remote } : s;
  });
}

function httpsGetText(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const https = require('https');
    const r = https.get(url, { timeout: 8000, headers }, (r2) => {
      let body = '';
      r2.on('data', c => body += c);
      r2.on('end', () => resolve(body));
    });
    r.on('error', reject);
    r.on('timeout', () => { r.destroy(); reject(new Error('timeout')); });
  });
}

async function fetchOpenfmStations() {
  const html = await httpsGetText('https://open.fm/stacje-muzyczne/trance', { 'User-Agent': OPENFM_UA });
  // Ten sam wzorzec co w openfm-play.sh: "id":N,"name":"X","slug":"Y"
  const re = /"id":(\d+),"name":"((?:[^"\\]|\\.)*)","slug":"([^"]*)"/g;
  // Logo stacji ("logoUrl" na CDN open.fm) siedzi w tym samym obiekcie JSON co
  // slug. Część stacji nie ma swojego pliku w cache z openfm-cli (np. trance,
  // 500-hits), więc logoUrl to jedyne źródło ikony dla nich.
  const logoRe = /"slug":"([^"]+)"[^{}]*?"logoUrl":"([^"]+)"/g;
  const seen = new Map();
  let m;
  while ((m = re.exec(html)) !== null) {
    const [, id, rawName, slug] = m;
    if (!slug || seen.has(slug)) continue;
    let name = rawName;
    try { name = JSON.parse(`"${rawName}"`); } catch {}
    seen.set(slug, { slug, id, name });
  }
  while ((m = logoRe.exec(html)) !== null) {
    const hit = seen.get(m[1]);
    if (hit) hit.logoUrl = m[2];
  }
  return [...seen.values()];
}

// GET /api/stations/openfm/list – lista stacji open.fm (cache 7 dni, jak w skrypcie bash)
app.get('/api/stations/openfm/list', async (req, res) => {
  const force = req.query.refresh === '1';
  if (!force) {
    const cached = loadOpenfmCache();
    if (cached) {
      // Cache sprzed dodania logoUrl (stacje bez ikon w openfm-cli nigdy by ich
      // nie dostaly) - dociagnij raz swieza liste, zamiast czekac do wygasniecia TTL.
      if (cached.some(s => !s.logoUrl) && !openfmLogoHealTried) {
        openfmLogoHealTried = true;
        try {
          const fresh = await fetchOpenfmStations();
          if (fresh.length >= 10) { saveOpenfmCache(fresh); return res.json({ stations: decorateOpenfmIcons(fresh), cached: false }); }
        } catch { /* zostaje stary cache */ }
      }
      return res.json({ stations: decorateOpenfmIcons(cached), cached: true });
    }
  }
  try {
    const stations = await fetchOpenfmStations();
    if (stations.length < 10) throw new Error('Podejrzanie mało stacji, coś poszło nie tak przy pobieraniu');
    saveOpenfmCache(stations);
    res.json({ stations: decorateOpenfmIcons(stations), cached: false });
  } catch (e) {
    // Fallback: jeśli świeże pobranie padło, spróbuj oddać nawet przeterminowany cache
    // zamiast zostawić użytkownika z pustą listą.
    try {
      const raw = JSON.parse(fs.readFileSync(OPENFM_CACHE_PATH, 'utf8'));
      if (Array.isArray(raw.stations) && raw.stations.length) {
        return res.json({ stations: decorateOpenfmIcons(raw.stations), cached: true, stale: true });
      }
    } catch {}
    res.status(502).json({ error: 'Nie udało się pobrać listy stacji open.fm', detail: e.message });
  }
});

// POST /api/stations/openfm/token – świeży, podpisany URL streamu dla danej stacji.
// Wołane przez front tuż przed KAŻDYM odtworzeniem (nie cache'owane) - token
// wygasa, więc stary URL prędzej czy później przestanie działać.
app.post('/api/stations/openfm/token', async (req, res) => {
  const { slug } = req.body || {};
  if (!slug) return res.status(400).json({ error: 'Brak parametru slug' });

  let stationId = null;
  let stationName = slug;
  const cached = loadOpenfmCache();
  const found = cached?.find(s => s.slug === slug);
  if (found) { stationId = found.id; stationName = found.name; }
  else {
    // Cache pusty/nie ma tej stacji - dociągnij świeżą listę zanim się poddamy
    try {
      const fresh = await fetchOpenfmStations();
      saveOpenfmCache(fresh);
      const f2 = fresh.find(s => s.slug === slug);
      if (f2) { stationId = f2.id; stationName = f2.name; }
    } catch { /* spadnie do 404 poniżej */ }
  }
  if (!stationId) return res.status(404).json({ error: `Nie znaleziono stacji open.fm o slug "${slug}"` });

  try {
    const code = `OFM${stationId}`;
    const fp = `https://stream-cdn-1.open.fm/${code}/ngrp:standard/playlist.m3u8`;
    const body = await httpsGetText(`https://open.fm/api/user/token?fp=${encodeURIComponent(fp)}`, {
      'User-Agent': OPENFM_UA,
      'Referer': 'https://open.fm/',
    });
    const match = body.match(/https:\/\/stream-cdn[^"]*/);
    if (!match) throw new Error('Odpowiedź open.fm nie zawierała URL streamu');
    res.json({ url: match[0], name: stationName, code });
  } catch (e) {
    res.status(502).json({ error: 'Nie udało się pobrać tokenu streamu open.fm', detail: e.message });
  }
});

// GET /api/stations/lanbeats-status – proxy do /status LanBeats, żeby uniknąć CORS
// w rendererze. Parametr base = pełny adres serwera LanBeats (np. http://host:17650).
app.get('/api/stations/lanbeats-status', async (req, res) => {
  const base = req.query.base;
  if (!base) return res.status(400).json({ error: 'Brak parametru base' });
  try {
    const target = new URL('/status', base).toString();
    const lib = target.startsWith('https') ? require('https') : require('http');
    const data = await new Promise((resolve, reject) => {
      const r = lib.get(target, { timeout: 4000 }, (r2) => {
        let body = '';
        r2.on('data', c => body += c);
        r2.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
      });
      r.on('error', reject);
      r.on('timeout', () => { r.destroy(); reject(new Error('timeout')); });
    });
    res.json(data);
  } catch (e) {
    res.status(502).json({ error: 'Serwer LanBeats niedostępny', detail: e.message });
  }
});

// GET /api/missing  – znajdź martwe wpisy (plik nie istnieje na dysku)
app.get('/api/missing', (_req, res) => {
  const songs = db.prepare('SELECT id, path, title, artist FROM songs').all();
  const missing = songs.filter(s => !fs.existsSync(s.path));
  res.json(missing);
});

// DELETE /api/missing  – usuń zaznaczone martwe wpisy z DB
app.delete('/api/missing', (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || ids.length === 0)
    return res.status(400).json({ error: 'Brak ids' });
  const del    = db.prepare('DELETE FROM songs WHERE id = ?');
  const delFav = db.prepare('DELETE FROM favorites WHERE song_id = ?');
  let removed = 0;
  const tx = db.transaction(() => {
    for (const id of ids) {
      delFav.run(id);
      const r = del.run(id);
      removed += r.changes;
      sseEmit('song_removed', { id });
    }
  });
  tx();
  res.json({ ok: true, removed });
});

// GET /api/duplicates  – wykryj duplikaty (ten sam tytuł+artysta lub ten sam rozmiar pliku)
app.get('/api/duplicates', (_req, res) => {
  // Grupuj po (lower(title), lower(artist)) – pomijaj puste tytuły
  const byMeta = db.prepare(`
    SELECT lower(trim(title)) as t, lower(trim(artist)) as a, COUNT(*) as cnt
    FROM songs
    WHERE trim(title) != '' AND trim(artist) != ''
    GROUP BY t, a
    HAVING cnt > 1
  `).all();

  const groups = [];
  for (const row of byMeta) {
    const songs = db.prepare(
      `SELECT id, path, title, artist, album, year, duration, filesize, cover
       FROM songs WHERE lower(trim(title))=? AND lower(trim(artist))=? ORDER BY added_at`
    ).all(row.t, row.a);
    if (songs.length > 1) groups.push({ key: `${row.t} – ${row.a}`, songs });
  }
  res.json(groups);
});

// DELETE /api/duplicates  – usuń wybrane duplikaty
app.delete('/api/duplicates', (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || ids.length === 0)
    return res.status(400).json({ error: 'Brak ids' });
  const getSong = db.prepare('SELECT path FROM songs WHERE id = ?');
  const del    = db.prepare('DELETE FROM songs WHERE id = ?');
  const delFav = db.prepare('DELETE FROM favorites WHERE song_id = ?');
  let removed = 0;
  const tx = db.transaction(() => {
    for (const id of ids) {
      const song = getSong.get(id);
      delFav.run(id);
      const r = del.run(id);
      if (r.changes > 0) {
        removed += 1;
        sseEmit('song_removed', { id });
        if (song?.path) {
          try { fs.unlinkSync(song.path); } catch (e) {
            console.warn('[duplicates] Nie mozna usunac pliku:', song.path, e.message);
          }
        }
      }
    }
  });
  tx();
  res.json({ ok: true, removed });
});

// POST /api/covers/fetch/:id  – pobierz okładkę z MusicBrainz + fallback iTunes
app.post('/api/covers/fetch/:id', async (req, res) => {
  const { id } = req.params;
  const song = db.prepare('SELECT * FROM songs WHERE id = ?').get(id);
  if (!song) return res.status(404).json({ error: 'Brak utworu' });

  const artist = song.artist || '';
  const album  = song.album  || '';
  const title  = song.title  || '';

  const https = require('https');
  const http  = require('http');

  const fetchJson = (url) => new Promise((resolve, reject) => {
    const lib = url.startsWith('https') ? https : http;
    const r2 = lib.get(url, { headers: { 'User-Agent': 'NeonPulsePlayer/3.6 (https://github.com/PaffcioStudio/neonpulse)' } }, (r) => {
      if (r.statusCode === 301 || r.statusCode === 302) {
        fetchJson(r.headers.location).then(resolve).catch(reject); return;
      }
      let data = '';
      r.on('data', c => data += c);
      r.on('end', () => { try { resolve(JSON.parse(data)); } catch (e) { reject(e); } });
    });
    r2.on('error', reject);
    r2.setTimeout(8000, () => { r2.destroy(); reject(new Error('timeout')); });
  });

  const fetchBinary = (url) => new Promise((resolve, reject) => {
    const lib = url.startsWith('https') ? https : http;
    const r2 = lib.get(url, { headers: { 'User-Agent': 'NeonPulsePlayer/3.6 (https://github.com/PaffcioStudio/neonpulse)' } }, (r) => {
      if (r.statusCode === 301 || r.statusCode === 302) {
        fetchBinary(r.headers.location).then(resolve).catch(reject); return;
      }
      const chunks = [];
      r.on('data', c => chunks.push(c));
      r.on('end', () => resolve({ data: Buffer.concat(chunks), contentType: r.headers['content-type'] || 'image/jpeg' }));
    });
    r2.on('error', reject);
    r2.setTimeout(12000, () => { r2.destroy(); reject(new Error('timeout')); });
  });

  const saveCover = async (imageUrl) => {
    const { data, contentType } = await fetchBinary(imageUrl);
    if (data.length < 1000) throw new Error('Plik obrazu za mały');
    const ext  = (contentType.split('/')[1] || 'jpg').replace('jpeg', 'jpg').split(';')[0];
    const hash = crypto.createHash('md5').update(data).digest('hex');
    const dest = path.join(COVERS_DIR, `${hash}.${ext}`);
    if (!fs.existsSync(dest)) fs.writeFileSync(dest, data);
    return `http://localhost:3001/covers/${hash}.${ext}`;
  };

  try {
    let coverUrl = null;

    // 1. MusicBrainz – szukaj po albumie+artyście
    if (!coverUrl && album && artist) {
      try {
        const q = encodeURIComponent(`release:${album} AND artist:${artist}`);
        const mbData = await fetchJson(`https://musicbrainz.org/ws/2/release/?query=${q}&fmt=json&limit=5`);
        const releases = (mbData.releases || []).filter(r => r.score >= 60);
        for (const release of releases) {
          try {
            const caa = await fetchJson(`https://coverartarchive.org/release/${release.id}`);
            const front = (caa.images || []).find(i => i.front) || caa.images?.[0];
            if (front?.image) { coverUrl = front.image; break; }
          } catch { /* brak okładki dla tego release */ }
        }
      } catch { /* MusicBrainz niedostępny */ }
    }

    // 2. MusicBrainz – szukaj po tytule+artyście (dla singli)
    if (!coverUrl && title && artist) {
      try {
        const q = encodeURIComponent(`recording:${title} AND artist:${artist}`);
        const mbRec = await fetchJson(`https://musicbrainz.org/ws/2/recording/?query=${q}&fmt=json&limit=3`);
        const recordings = (mbRec.recordings || []).filter(r => r.score >= 60);
        for (const rec of recordings) {
          for (const release of (rec.releases || []).slice(0, 3)) {
            try {
              const caa = await fetchJson(`https://coverartarchive.org/release/${release.id}`);
              const front = (caa.images || []).find(i => i.front) || caa.images?.[0];
              if (front?.image) { coverUrl = front.image; break; }
            } catch { /* brak */ }
          }
          if (coverUrl) break;
        }
      } catch { /* MusicBrainz niedostępny */ }
    }

    // 3. Fallback – iTunes Search API
    if (!coverUrl) {
      try {
        const q = encodeURIComponent(`${artist} ${album || title}`);
        const itunes = await fetchJson(`https://itunes.apple.com/search?term=${q}&media=music&entity=album&limit=5`);
        const result = (itunes.results || [])[0];
        if (result?.artworkUrl100) {
          coverUrl = result.artworkUrl100.replace('100x100bb', '600x600bb');
        }
      } catch { /* iTunes niedostępny */ }
    }

    if (!coverUrl) return res.json({ ok: false, reason: 'Nie znaleziono okładki w MusicBrainz ani iTunes' });

    const cover = await saveCover(coverUrl);
    db.prepare('UPDATE songs SET cover=? WHERE id=?').run(cover, id);
    sseEmit('tags_updated', { id, song: db.prepare('SELECT * FROM songs WHERE id=?').get(id) });
    res.json({ ok: true, cover });
  } catch (err) {
    console.error('[COVERS]', err.message);
    res.status(500).json({ ok: false, reason: err.message });
  }
});

// POST /api/playlists/import  – import M3U/PLS/XSPF
app.post('/api/playlists/import', (req, res) => {
  const { content, filename } = req.body;
  if (!content) return res.status(400).json({ error: 'Brak zawartości' });

  const ext = (filename || '').split('.').pop().toLowerCase();
  let paths = [];

  if (ext === 'm3u' || ext === 'm3u8') {
    paths = content.split(/\r?\n/)
      .map(l => l.trim())
      .filter(l => l && !l.startsWith('#'));
  } else if (ext === 'pls') {
    paths = content.split(/\r?\n/)
      .filter(l => /^File\d+=/i.test(l))
      .map(l => l.replace(/^File\d+=/i, '').trim());
  } else if (ext === 'xspf') {
    const matches = content.match(/<location>(.*?)<\/location>/gi) || [];
    paths = matches.map(m => m.replace(/<\/?location>/gi, '').replace(/^file:\/\//, '').trim());
  } else {
    return res.status(415).json({ error: 'Nieobsługiwany format. Użyj M3U, PLS lub XSPF.' });
  }

  // Mapuj ścieżki na id w bazie
  const songIds = [];
  const missing = [];
  for (const p of paths) {
    const id = songId(p);
    const exists = db.prepare('SELECT id FROM songs WHERE id = ?').get(id);
    if (exists) songIds.push(id);
    else missing.push(p);
  }

  res.json({
    ok: true,
    songIds,
    missing,
    name: (filename || 'importowana').replace(/\.[^.]+$/, ''),
  });
});

// GET /api/playlists/export  – eksport M3U
app.get('/api/playlists/export', (req, res) => {
  const { ids, name } = req.query;
  if (!ids) return res.status(400).json({ error: 'Brak ids' });

  const idList = ids.split(',').map(s => s.trim()).filter(Boolean);
  const songs = idList.map(id => db.prepare('SELECT path, title, artist, duration FROM songs WHERE id=?').get(id)).filter(Boolean);

  let m3u = '#EXTM3U\n';
  for (const s of songs) {
    const dur = Math.round(s.duration || -1);
    m3u += `#EXTINF:${dur},${s.artist || ''} - ${s.title || ''}\n${s.path}\n`;
  }

  const safeName = (name || 'playlist').replace(/[^\w\s-]/g, '').trim() || 'playlist';
  res.setHeader('Content-Type', 'audio/x-mpegurl; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}.m3u"`);
  res.send(m3u);
});

// GET /api/events  (SSE)
app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type',      'text/event-stream');
  res.setHeader('Cache-Control',     'no-cache');
  res.setHeader('Connection',        'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  res.write(': connected\n\n');

  sseClients.add(res);
  const ping = setInterval(() => {
    try { res.write(': ping\n\n'); } catch { clearInterval(ping); }
  }, 25_000);
  req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
});

// ── Start ────────────────────────────────────────────────────────
const PORT = 3001;
app.listen(PORT, '127.0.0.1', () => {
  console.log(`[SERVER] Uruchomiony, port ${PORT}`);
  const paths = getWatchedPaths();
  if (paths.length) {
    startWatcher(paths);
    // Zawsze synchronizujemy bibliotekę przy starcie. Nie wolno uzależniać
    // pierwszego skanu od tego, czy baza jest pusta — inaczej nowy plik dodany
    // do istniejącej biblioteki może pozostać niewidoczny.
    scheduleLibraryScan('start aplikacji');
  }
  // Ikony stacji open.fm w tle (toast we froncie pokazuje postęp)
  downloadOpenfmIcons().catch(e => console.warn('[openfm-icons]', e.message));
});

module.exports = app;
