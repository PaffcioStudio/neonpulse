// === ELECTRON MAIN – NeonPulse Player ===

// Wyłącz sandbox jako pierwsze - musi być przed jakąkolwiek inicjalizacją
process.env.ELECTRON_NO_SANDBOX = '1';
process.env.LIBVA_DRIVER_NAME = process.env.LIBVA_DRIVER_NAME || 'dummy';

// KRYTYCZNE: te flagi MUSZĄ być ustawione przed require('electron')
// Na NVIDIA + Wayland proces GPU crashuje z "Unable to initialize SkSurface"
// appendSwitch() po require() działa za późno dla flag GPU
// Jedyne niezawodne rozwiązanie: ustaw je przez argv zanim Node załaduje moduły
const { app } = require('electron');

// ─── Jeden katalog danych: ~/.neonpulse ──────────────────────
// Biblioteka, okładki i stacje od dawna są w ~/.neonpulse (server.js). Dane
// Electrona (ustawienia okna, localStorage z ustawieniami i kolejką, cache)
// lądowały w ~/.config/NeonPulse Player (.deb) albo ~/.config/NeonPulse (dev).
// Teraz wszystko trafia do ~/.neonpulse/app. Musi to być ustawione przed
// requestSingleInstanceLock() i przed gotowością aplikacji.
(function setupUserData() {
  const fs = require('fs');
  const path = require('path');
  const os = require('os');
  const dataDir = process.env.NEONPULSE_DATA ||
    (process.platform === 'win32'
      ? path.join(process.env.APPDATA || os.homedir(), 'neonpulse')
      : process.platform === 'darwin'
        ? path.join(os.homedir(), 'Library', 'Application Support', 'neonpulse')
        : path.join(os.homedir(), '.neonpulse'));
  const userData = path.join(dataDir, 'app');

  // Jednorazowa migracja: kopiujemy (nie przenosimy) stary katalog, więc
  // w razie problemu stare dane zostają nietknięte. Pierwszeństwo ma wersja
  // z .deb, bo w niej są codzienne ustawienia.
  if (!fs.existsSync(userData)) {
    const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
    const candidates = ['NeonPulse Player', 'NeonPulse', 'neonpulse-player']
      .map(n => path.join(configHome, n))
      .filter(d => fs.existsSync(path.join(d, 'Local Storage')) || fs.existsSync(path.join(d, 'app-settings.json')));
    // Cache i pliki blokad Chromium odtworzą się same; nie kopiujemy ich.
    const SKIP = new Set(['Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache',
      'Crashpad', 'Dictionaries', 'blob_storage', 'SingletonLock', 'SingletonSocket', 'SingletonCookie',
      'DevToolsActivePort', 'lockfile']);
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      if (candidates.length) {
        const src = candidates[0];
        const tmp = userData + '.migrating';
        fs.rmSync(tmp, { recursive: true, force: true });
        fs.cpSync(src, tmp, {
          recursive: true,
          dereference: false,
          filter: (from) => !SKIP.has(path.basename(from)) || path.dirname(from) !== src,
        });
        // Atomowo: dopiero kompletna kopia staje się katalogiem danych
        fs.renameSync(tmp, userData);
        fs.writeFileSync(path.join(userData, 'MIGRATED_FROM.txt'),
          `Dane skopiowane z: ${src}\nData: ${new Date().toISOString()}\nStary katalog można usunąć po sprawdzeniu, że ustawienia działają.\n`);
        console.log(`[DATA] Migracja danych aplikacji: ${src} -> ${userData}`);
      }
    } catch (e) {
      console.error('[DATA] Migracja nie powiodła się, start z czystymi ustawieniami:', e.message);
    }
  }

  fs.mkdirSync(userData, { recursive: true });
  app.setPath('userData', userData);
  app.setPath('sessionData', userData);
  app.setPath('crashDumps', path.join(userData, 'Crashpad'));
})();

// ─── Renderowanie: GPU albo CPU z bezpiecznikiem ─────────────
// Tryby (Ustawienia → Ogólne → Zaawansowane):
//   auto – GPU, ale gdy proces GPU się wysypie albo poprzedni start z GPU nie
//          dobiegł końca, aplikacja sama przechodzi na CPU i to zapamiętuje,
//   gpu  – zawsze GPU (bez automatycznego przełączania),
//   cpu  – zawsze renderowanie programowe (dawne --disable-gpu).
// Stan w ~/.neonpulse/app/gpu-state.json. Flagi muszą być ustawione przed ready.
const GPU_STATE_FILE = require('path').join(app.getPath('userData'), 'gpu-state.json');
const gpuState = (() => {
  const def = { mode: 'auto', autoDisabled: false, reason: '', pendingStart: false, fellBackAt: 0 };
  try { return { ...def, ...JSON.parse(require('fs').readFileSync(GPU_STATE_FILE, 'utf8')) }; } catch { return def; }
})();
function saveGpuState() {
  try { require('fs').writeFileSync(GPU_STATE_FILE, JSON.stringify(gpuState, null, 2)); } catch (e) { console.warn('[GPU] Nie zapisano stanu:', e.message); }
}
// Bezpiecznik startowy: flaga pendingStart jest ustawiana przed startem z GPU
// i kasowana, gdy okno działa stabilnie kilka sekund. Jeśli przy kolejnym
// starcie nadal jest ustawiona, poprzedni start z GPU się nie udał (zawieszenie,
// czarne okno zamknięte przez użytkownika, awaria całego procesu).
if (gpuState.mode === 'auto' && !gpuState.autoDisabled && gpuState.pendingStart) {
  gpuState.autoDisabled = true;
  gpuState.reason = 'poprzedni start z GPU nie zakończył się poprawnie';
  gpuState.fellBackAt = Date.now();
}
const useGpu = gpuState.mode === 'gpu' || (gpuState.mode === 'auto' && !gpuState.autoDisabled);
if (useGpu) {
  gpuState.pendingStart = gpuState.mode === 'auto';
} else {
  gpuState.pendingStart = false;
  app.commandLine.appendSwitch('disable-gpu');
  app.commandLine.appendSwitch('disable-software-rasterizer');
}
saveGpuState();
console.log(`[GPU] Tryb: ${gpuState.mode}, renderowanie: ${useGpu ? 'GPU' : 'CPU'}${gpuState.autoDisabled ? ` (bezpiecznik: ${gpuState.reason})` : ''}`);

app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('disable-gpu-sandbox');
app.commandLine.appendSwitch('disable-dev-shm-usage');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// Wyłącz wbudowaną sesję multimediów Chromium, żeby KDE nie widziało drugiego,
// pustego odtwarzacza obok naszego ręcznie kontrolowanego MPRIS.
app.commandLine.appendSwitch('disable-features', 'HardwareMediaKeyHandling,MediaSessionService');

// Wayland
const isWayland = !!(process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland');
if (isWayland) {
  app.commandLine.appendSwitch('ozone-platform', 'wayland');
  app.commandLine.appendSwitch('enable-features', 'WaylandWindowDecorations');
} else {
  app.commandLine.appendSwitch('ozone-platform', 'x11');
}

const { BrowserWindow, ipcMain, dialog, Tray, Menu, nativeImage, globalShortcut, shell, session } = require('electron');
const path = require('path');
const crypto = require('crypto');

// ─── Pojedyncza instancja ─────────────────────────────────────
// Druga kopia nie wystartuje poprawnie (port 3001, nazwa MPRIS), więc zamiast
// tego pokazujemy okno już działającej instancji.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
  process.exit(0);
}
app.on('second-instance', () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
});

// ─── Token lokalnego API ──────────────────────────────────────
// Losowany przy każdym starcie, przekazywany serwerowi (ten sam proces) przez
// env i doklejany tylko do zapytań z okna aplikacji. Patrz server.js.
const API_TOKEN = crypto.randomBytes(24).toString('hex');
process.env.NEONPULSE_API_TOKEN = API_TOKEN;
const os   = require('os');
const fs   = require('fs');
const { pathToFileURL } = require('url');

// Ścieżka do katalogu okładek – identyczna logika jak w server.js
// Potrzebna do konwersji http://localhost/covers/... → file:///...  dla MPRIS artUrl
const NEONPULSE_DATA_DIR = process.env.NEONPULSE_DATA ||
  (process.platform === 'win32'
    ? path.join(process.env.APPDATA || os.homedir(), 'neonpulse')
    : process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Application Support', 'neonpulse')
      : path.join(os.homedir(), '.neonpulse'));
const NEONPULSE_COVERS_DIR = path.join(NEONPULSE_DATA_DIR, 'covers');
const NEONPULSE_OPENFM_ICONS_DIR = path.join(NEONPULSE_DATA_DIR, 'icons', 'openfm');

// Zamień http://localhost:PORT/covers/file.jpg → file:///~/.neonpulse/covers/file.jpg
// KDE Plasma widget nie pobiera okładek z localhost (loopback blokowany),
// ale file:// działa bez problemu. Zewnętrzne http(s) URL-e (np. favicony
// stacji radiowych z Radio-Browser) NIE mają tego problemu - KDE/GNOME
// pobierają je normalnie przez sieć, więc te przepuszczamy bez zmian.
function toFileArtUrl(url) {
  if (!url) return '';

  // Ikony Open.fm są serwowane przez lokalne API, ale MPRIS/KDE nie pobiera
  // obrazów z localhost. Wskaż bezpośrednio plik w cache aplikacji.
  const openfmMatch = url.match(/\/api\/stations\/openfm\/icon\/([^/?#]+)/i);
  if (openfmMatch) {
    let filename;
    try { filename = decodeURIComponent(openfmMatch[1]); } catch { return ''; }
    if (!/^[a-z0-9-]+\.(?:png|jpe?g)$/i.test(filename)) return '';
    const iconPath = path.join(NEONPULSE_OPENFM_ICONS_DIR, filename);
    try {
      if (fs.statSync(iconPath).isFile() && fs.statSync(iconPath).size > 0) {
        return pathToFileURL(iconPath).href;
      }
    } catch {}
    return '';
  }

  const m = url.match(/\/covers\/([^/?#]+)$/);
  if (m) return `file://${NEONPULSE_COVERS_DIR}/${m[1]}`;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)([:/]|$)/i.test(url)) return ''; // loopback – odpuść
  if (url.startsWith('http')) return url; // zewnętrzny URL (favicony stacji itp.) – przepuść
  if (!url.startsWith('file://')) return `file://${url}`;
  return url;
}

// ─── Backend server (inline – nie fork!) ─────────────────────
// fork() używa systemowego Node.js, który nie może załadować
// natywnych modułów (better-sqlite3) skompilowanych pod Electron.
// Ładujemy server.js bezpośrednio w tym samym procesie Electron.
async function startServer() {
  try {
    const serverPath = path.join(__dirname, 'server.js');
    require(serverPath);
    // Poczekaj aż serwer faktycznie zacznie nasłuchiwać (max 10s)
    const http = require('http');
    await new Promise((resolve, reject) => {
      let attempts = 0;
      const check = () => {
        const req = http.request({ hostname: '127.0.0.1', port: 3001, path: '/api/version', method: 'GET', headers: { 'X-NeonPulse-Token': API_TOKEN } }, (res) => {
          res.resume();
          resolve();
        });
        req.on('error', () => {
          attempts++;
          if (attempts > 50) return reject(new Error('Serwer nie wystartował w 10s'));
          setTimeout(check, 200);
        });
        req.end();
      };
      check();
    });
    console.log('[SERVER] Uruchomiony i gotowy, port 3001');
  } catch (e) {
    console.error('[SERVER] BŁĄD KRYTYCZNY - serwer nie wystartował:', e);
  }
}

app.on('will-quit', () => {
  // Tylko gdy faktycznie coś zarejestrowano: na Waylandzie każde odwołanie do
  // globalShortcut może zaczepić portal systemowy (błędy D-Bus przy zamykaniu).
  if (mediaShortcutsRegistered) { try { globalShortcut.unregisterAll(); } catch {} }
});

// ─── Globalna ochrona przed EPIPE z dbus-next / mpris-service ─
// Na Wayland D-Bus gniazdo może się zerwać gdy KDE przeładowuje
// Plasma albo zamknął się Media Player widget. dbus-next rzuca
// "Error: write EPIPE" jako uncaughtException – bez przechwycenia
// Electron wyświetla dialog błędu i może się wysypać.
process.on('uncaughtException', (err) => {
  if (err.code === 'EPIPE' || err.message?.includes('EPIPE')) {
    console.warn('[DBUS] EPIPE – D-Bus gniazdo zerwane, ponawiam MPRIS za 2s...');
    mprisAvailable = false;
    if (mprisPlayer) {
      try { mprisPlayer._bus.disconnect(); } catch {}
      mprisPlayer = null;
    }
    // D-Bus daemon automatycznie zwalnia nazwę gdy klient się rozłącza.
    // 2s wystarczą żeby daemon przetworzył rozłączenie przed nową rejestracją.
    setTimeout(() => tryInitMPRIS(), 2000);
    return;
  }
  console.error('[MAIN] Nieobsłużony wyjątek:', err);
});

process.on('unhandledRejection', (reason) => {
  const msg = reason?.message || String(reason);
  if (msg.includes('EPIPE')) {
    console.warn('[DBUS] unhandledRejection EPIPE – ignoruję');
    return;
  }
  console.error('[MAIN] Nieobsłużona obietnica:', reason);
});

app.setName('NeonPulse Player');


// ─── Wayland / X11 – już ustawione na górze pliku przed require('electron') ──

// ─── GPU / sandbox – już ustawione na górze pliku przed require('electron') ──

let mainWindow;
let tray;
let mprisPlayer;
let mprisAvailable = false;
let currentPlayerState = { isPlaying: false, title: '', artist: '', volume: 1.0 };
let currentPlaybackPosition = 0; // aktualna pozycja w sekundach (aktualizowana przez IPC)
let appSettings = {
  minimizeToTray: true,
  startMinimized: false,
  showTrayControls: true,
  mprisEnabled: true,
  // Własna belka okna (frameless). Zmiana działa po restarcie aplikacji,
  // bo ramki nie da się przełączyć w istniejącym BrowserWindow.
  customTitleBar: true,
};
let windowUsesCustomFrame = true; // stan faktycznie użyty przy tworzeniu okna

function appSettingsPath() {
  return path.join(app.getPath('userData'), 'app-settings.json');
}

function loadAppSettings() {
  try {
    const raw = fs.readFileSync(appSettingsPath(), 'utf8');
    appSettings = { ...appSettings, ...JSON.parse(raw) };
  } catch {}
}

function saveAppSettings() {
  try {
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    fs.writeFileSync(appSettingsPath(), JSON.stringify(appSettings, null, 2));
  } catch (e) {
    console.warn('[SETTINGS] Nie zapisano app-settings:', e.message);
  }
}

// ─── MPRIS ────────────────────────────────────────────────────
async function tryInitMPRIS() {
  if (process.platform !== 'linux') return;
  if (!appSettings.mprisEnabled) return;

  // Prawdziwe zamknięcie poprzedniej instancji:
  // _bus.disconnect() zamyka gniazdo Unix do D-Bus – nazwa jest zwalniana
  // automatycznie przez D-Bus daemon gdy klient się rozłącza.
  // Samo mprisPlayer.quit() NIE ISTNIEJE jako metoda – to tylko event D-Bus.
  // releaseName() nie wystarczy bo _bus wciąż żyje i może re-zarejestrować.
  if (mprisPlayer) {
    mprisAvailable = false;
    try { mprisPlayer._bus.disconnect(); } catch {}
    mprisPlayer = null;
    // Poczekaj aż D-Bus daemon przetworzy rozłączenie i zwolni nazwę
    await new Promise(r => setTimeout(r, 500));
  }

  try {
    const mpris = require('mpris-service');
    mprisPlayer = mpris({
      name:                'neonpulse',
      identity:            'NeonPulse Player',
      supportedInterfaces: ['player'],
      desktopEntry:        'pl.paffcio.neonpulse',
    });
    mprisPlayer.canPlay = mprisPlayer.canPause = mprisPlayer.canGoNext =
      mprisPlayer.canGoPrevious = mprisPlayer.canSeek = mprisPlayer.canControl = true;
    mprisPlayer.playbackStatus = 'Stopped';
    mprisAvailable = true;

    mprisPlayer.getPosition = () => Math.floor(currentPlaybackPosition * 1_000_000);

    const send = (cmd) => { if (mainWindow) mainWindow.webContents.send('player:command', cmd); };
    mprisPlayer.on('play',        () => send('play'));
    mprisPlayer.on('pause',       () => send('pause'));
    mprisPlayer.on('playpause',   () => send('playpause'));
    mprisPlayer.on('next',        () => send('next'));
    mprisPlayer.on('previous',    () => send('previous'));

    mprisPlayer.on('seek', (offsetUs) => {
      const newPos = currentPlaybackPosition + (offsetUs / 1_000_000);
      if (mainWindow) mainWindow.webContents.send('app:seek-to', Math.max(0, newPos));
    });

    mprisPlayer.on('position', ({ position }) => {
      const newPos = position / 1_000_000;
      if (mainWindow) mainWindow.webContents.send('app:seek-to', Math.max(0, newPos));
    });

    if (mprisPlayer.serviceName?.includes('.instance')) {
      console.warn('[MPRIS] UWAGA: zarejestrowano jako', mprisPlayer.serviceName,
        '– stara instancja wciąż żyje na D-Bus! Uruchom: killall neonpulse-player');
    } else {
      console.log('[MPRIS] OK –', mprisPlayer.serviceName);
    }
  } catch (e) { console.warn('[MPRIS] Niedostępny:', e.message); }
}

// ─── TRAY MENU ────────────────────────────────────────────────
// Tłumaczenia dla menu traya - domyślnie PL, można zaktualizować przez IPC
let trayTranslations = {
  play: 'Odtwarzaj',
  pause: 'Pauza',
  previous: 'Poprzedni',
  next: 'Następny',
  showHide: 'Pokaż / Ukryj',
  quit: 'Wyjdź'
};

// Aktualizuj tłumaczenia traya z frontendu
ipcMain.on('set-tray-translations', (event, translations) => {
  trayTranslations = { ...trayTranslations, ...translations };
  updateTrayMenu(true);
});

// Ikony pozycji menu (resources/icons/tray, generowane przez
// scripts/tray-icons-gen). createFromPath sam dobiera wariant @2x.
const trayIconCache = {};
function trayIcon(name) {
  if (name in trayIconCache) return trayIconCache[name];
  const base = app.isPackaged
    ? path.join(process.resourcesPath, 'icons', 'tray')
    : path.join(__dirname, 'resources', 'icons', 'tray');
  let img;
  try { img = nativeImage.createFromPath(path.join(base, `${name}.png`)); } catch {}
  trayIconCache[name] = img && !img.isEmpty() ? img : undefined;
  return trayIconCache[name];
}

function buildTrayMenu(showControls) {
  const template = [];

  if (currentPlayerState.title) {
    template.push({ label: currentPlayerState.title, enabled: false, icon: trayIcon('music') });
    if (currentPlayerState.artist) template.push({ label: currentPlayerState.artist, enabled: false, icon: trayIcon('artist') });
    template.push({ type: 'separator' });
  }

  if (showControls) {
    const playLabel = currentPlayerState.isPlaying ? trayTranslations.pause : trayTranslations.play;
    template.push(
      { label: playLabel,   icon: trayIcon(currentPlayerState.isPlaying ? 'pause' : 'play'), click: () => sendCmd('playpause') },
      { label: trayTranslations.previous, icon: trayIcon('previous'), click: () => sendCmd('previous')  },
      { label: trayTranslations.next,     icon: trayIcon('next'),     click: () => sendCmd('next')      },
      { type: 'separator' }
    );
  }

  template.push(
    { label: trayTranslations.showHide, icon: trayIcon('window'), click: () => toggleWindow() },
    { type: 'separator' },
    { label: trayTranslations.quit, icon: trayIcon('quit'), click: () => { app.isQuitting = true; app.quit(); } }
  );

  return Menu.buildFromTemplate(template);
}

function sendCmd(cmd) { if (mainWindow) mainWindow.webContents.send('player:command', cmd); }
function toggleWindow() {
  if (!mainWindow) return;
  mainWindow.isVisible() ? mainWindow.hide() : mainWindow.show();
}

function updateTrayMenu(showControls) {
  if (!tray) return;
  tray.setContextMenu(buildTrayMenu(showControls ?? true));
}

const mediaKeys = {
  'MediaPlayPause':    'playpause',
  'MediaNextTrack':    'next',
  'MediaPreviousTrack':'previous',
  'MediaStop':         'pause',
};

function registerMediaShortcuts() {
  Object.entries(mediaKeys).forEach(([key, cmd]) => {
    try { globalShortcut.register(key, () => sendCmd(cmd)); } catch {}
  });
}

// Klawisze multimedialne przez globalShortcut tylko jako zapas: gdy MPRIS nie
// działa i sesja to X11. Przy aktywnym MPRIS środowisko (KDE/GNOME) samo
// przekazuje klawisze do odtwarzacza, a podwójna obsługa potrafiła np. dwa razy
// przełączyć play/pauza. Na Waylandzie Electron 45 rejestruje skróty przez
// portal systemowy, który przy każdym starcie pokazywał okno z prośbą o zgodę.
let mediaShortcutsRegistered = false;
function updateMediaShortcuts() {
  const want = !isWayland && !mprisAvailable;
  if (want && !mediaShortcutsRegistered) { registerMediaShortcuts(); mediaShortcutsRegistered = true; }
  else if (!want && mediaShortcutsRegistered) { unregisterMediaShortcuts(); mediaShortcutsRegistered = false; }
}

function unregisterMediaShortcuts() {
  Object.keys(mediaKeys).forEach(key => {
    try { globalShortcut.unregister(key); } catch {}
  });
}

// ─── OKNO ─────────────────────────────────────────────────────
function createWindow() {
  let windowIcon;
  try {
    const iconBase = app.isPackaged
      ? path.join(process.resourcesPath, 'icons')
      : path.join(__dirname, 'resources/icons');
    windowIcon = nativeImage.createFromPath(path.join(iconBase, '256x256.png'));
  } catch {}

  const isDev = !app.isPackaged;
  windowUsesCustomFrame = appSettings.customTitleBar !== false;

  mainWindow = new BrowserWindow({
    width:  1366, height: 900,
    minWidth: 920, minHeight: 600,
    title: 'NeonPulse Player',
    backgroundColor: '#000000',
    autoHideMenuBar: true,
    frame: !windowUsesCustomFrame,
    icon: windowIcon,
    // Nie pokazuj okna dopóki strona się nie załaduje – eliminuje biały ekran
    show: false,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });

  // ─── Logi z procesu renderera ────────────────────────────────
  // Electron 35+: jeden argument z obiektem szczegółów (argumenty pozycyjne są przestarzałe).
  mainWindow.webContents.on('console-message', (details) => {
    const { message, lineNumber: line, sourceId } = details;
    const lvl = typeof details.level === 'string' ? details.level : (['verbose', 'info', 'warn', 'error'][details.level] || 'info');
    console.log(`[RENDERER:${lvl.toUpperCase()}] ${message} (${sourceId}:${line})`);
  });

  mainWindow.webContents.on('did-fail-load', (_, errCode, errDesc, url) => {
    console.error(`[WINDOW] did-fail-load: ${errDesc} (${errCode}) url=${url}`);
    if (isDev) {
      console.error('[WINDOW] Vite jeszcze nie wystartował? Retry za 2s...');
      setTimeout(() => {
        if (mainWindow) mainWindow.loadURL('http://localhost:5173');
      }, 2000);
    }
  });

  mainWindow.webContents.on('did-start-loading', () => {
    console.log('[WINDOW] Ładowanie strony...');
  });

  // Na Waylandzie ukryte okno często nie rysuje klatki, więc 'ready-to-show'
  // odpalało dopiero po awaryjnym zegarze 5 s (stąd długi start wersji .deb).
  // Pokazujemy okno od razu po załadowaniu strony; czarne backgroundColor
  // zapobiega białemu mignięciu.
  const showWhenLoaded = () => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible() && !appSettings.startMinimized) {
      mainWindow.show();
      mainWindow.focus();
    }
  };
  mainWindow.webContents.on('did-finish-load', () => {
    console.log('[WINDOW] Strona załadowana.');
    showWhenLoaded();
    gpuPageLoaded = true;
    // Bezpiecznik GPU: po kilku sekundach stabilnej pracy start uznajemy za udany.
    if (useGpu && gpuState.pendingStart) {
      setTimeout(() => {
        if (gpuState.pendingStart && !gpuCrashed) {
          gpuState.pendingStart = false;
          saveGpuState();
          console.log('[GPU] Start z GPU potwierdzony.');
        }
      }, 8000);
    }
  });

  mainWindow.webContents.on('dom-ready', () => {
    console.log('[WINDOW] DOM gotowy.');
    // DevTools – otwórz automatycznie w trybie dev (możesz też użyć Ctrl+Shift+I)
    if (isDev) {
      mainWindow.webContents.openDevTools({ mode: 'detach' });
      console.log('[WINDOW] DevTools otwarte (tryb dev).');
    }
  });

  // ready-to-show jest bardziej niezawodne niż dom-ready dla pokazania okna
  // szczególnie na Wayland, gdzie renderowanie ukrytego okna bywa opóźnione
  mainWindow.once('ready-to-show', () => {
    console.log('[WINDOW] ready-to-show.');
    showWhenLoaded();
  });

  // Fallback: jeśli ready-to-show nie odpali w 5s (bug Wayland), pokaż okno na siłę
  const showFallback = setTimeout(() => {
    if (mainWindow && !mainWindow.isVisible() && !appSettings.startMinimized) {
      console.warn('[WINDOW] Fallback show po 5s (ready-to-show nie odpalił).');
      mainWindow.show();
    }
  }, 5000);

  mainWindow.webContents.on('unresponsive', () => {
    console.error('[WINDOW] Renderer nie odpowiada!');
  });

  mainWindow.webContents.on('render-process-gone', (_, details) => {
    console.error('[WINDOW] Renderer process gone:', JSON.stringify(details));
  });

  if (isDev) {
    console.log('[WINDOW] Tryb dev – ładuję http://localhost:5173');
    mainWindow.loadURL('http://localhost:5173');
  } else {
    // Serwer jest już gotowy (startServer czeka na jego odpowiedź),
    // więc dawne sztywne opóźnienie 1,5 s nie było potrzebne.
    console.log('[WINDOW] Tryb produkcyjny – ładuję dist/index.html');
    mainWindow.loadFile(path.join(__dirname, 'dist/index.html'));
  }

  // Skróty lokalne dla okna (zamiast globalShortcut, który przechwytywał
  // Ctrl+Shift+I i F5 w całym systemie, także w innych programach).
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = (input.key || '').toLowerCase();
    if (input.control && input.shift && key === 'i') {
      event.preventDefault();
      mainWindow.webContents.toggleDevTools();
    } else if (isDev && key === 'f5') {
      event.preventDefault();
      mainWindow.webContents.reload();
    }
  });

  mainWindow.on('close', (e) => {
    clearTimeout(showFallback);
    if (!app.isQuitting && appSettings.minimizeToTray) {
      e.preventDefault();
      mainWindow.hide();
    } else {
      mainWindow.webContents.send('app:before-quit');
    }
  });
  const sendWindowState = () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('win:state', { maximized: mainWindow.isMaximized(), fullscreen: mainWindow.isFullScreen() });
    }
  };
  ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen', 'restore'].forEach(ev => mainWindow.on(ev, sendWindowState));

  mainWindow.on('closed', () => { mainWindow = null; });
}

// ─── TRAY ─────────────────────────────────────────────────────
function createTray() {
  let icon;
  try {
    const iconBase = app.isPackaged
      ? path.join(process.resourcesPath, 'icons')
      : path.join(__dirname, 'resources/icons');
    icon = nativeImage.createFromPath(path.join(iconBase, '32x32.png'));
  } catch { icon = nativeImage.createEmpty(); }

  tray = new Tray(icon);
  tray.setToolTip('NeonPulse Player');
  updateTrayMenu(true);

  // Lewy klik
  tray.on('click', () => toggleWindow());

  // Środkowy klik - pause/play
  // Na X11 działa natywnie; na Wayland Electron nie otrzymuje tego zdarzenia (ograniczenie protokołu)
  tray.on('middle-click', () => sendCmd('playpause'));

  // Scroll - głośność
  // Na X11 działa; na Wayland zablokowane przez compositor
  tray.on('scroll', (_event, direction, delta) => {
    const d = (delta && delta.y) ? (delta.y > 0 ? 0.05 : -0.05) : (direction === 'up' ? 0.05 : -0.05);
    if (mainWindow) mainWindow.webContents.send('player:volume-delta', d);
  });
}

// ─── GPU: awaria procesu GPU w trybie auto -> przejście na CPU ─
let gpuCrashed = false;
let gpuPageLoaded = false;
// Normalne zamknięcie po załadowaniu strony to udany start z GPU, nawet jeśli
// trwał krócej niż okres potwierdzenia. Za nieudany uznajemy tylko zawieszenie
// przed załadowaniem strony, zabicie procesu albo awarię GPU.
app.on('will-quit', () => {
  if (gpuState.pendingStart && gpuPageLoaded && !gpuCrashed) {
    gpuState.pendingStart = false;
    saveGpuState();
  }
});
app.on('child-process-gone', (_e, details) => {
  if (details.type !== 'GPU') return;
  if (app.isQuitting || ['clean-exit', 'killed'].includes(details.reason)) return;
  gpuCrashed = true;
  console.error(`[GPU] Proces GPU zakończył się: ${details.reason} (kod ${details.exitCode})`);
  if (gpuState.mode !== 'auto' || !useGpu) return;
  gpuState.autoDisabled = true;
  gpuState.pendingStart = false;
  gpuState.reason = `awaria procesu GPU (${details.reason})`;
  gpuState.fellBackAt = Date.now();
  saveGpuState();
  console.warn('[GPU] Bezpiecznik: ponowne uruchomienie w trybie CPU.');
  app.relaunch();
  app.isQuitting = true;
  app.exit(0);
});

ipcMain.handle('gpu:get', () => {
  let status = {};
  try { status = app.getGPUFeatureStatus(); } catch {}
  // Faktyczny stan z Chromium: flaga --disable-gpu podana przy uruchomieniu
  // (np. stary wrapper) wyłącza GPU niezależnie od ustawienia.
  const compositing = status.gpu_compositing || '';
  return {
    mode: gpuState.mode,
    active: compositing.startsWith('enabled') ? 'gpu' : 'cpu',
    forcedByArgs: process.argv.includes('--disable-gpu'),
    compositing,
    autoDisabled: gpuState.autoDisabled,
    reason: gpuState.reason,
    fellBackAt: gpuState.fellBackAt,
  };
});
ipcMain.handle('gpu:set-mode', (_e, mode) => {
  if (!['auto', 'gpu', 'cpu'].includes(mode)) return false;
  gpuState.mode = mode;
  // Ręczny wybór (także ponowne „auto”) daje GPU kolejną szansę.
  gpuState.autoDisabled = false;
  gpuState.reason = '';
  gpuState.pendingStart = false;
  saveGpuState();
  return true;
});

// ─── IPC ──────────────────────────────────────────────────────
ipcMain.on('player:position', (_, posUs) => {
  currentPlaybackPosition = posUs / 1_000_000; // zapisz w sekundach
  if (!mprisAvailable || !mprisPlayer) return;
  try { mprisPlayer.position = posUs; } catch {}
});

ipcMain.on('player:update', (_, data) => {
  const { title, artist, album, cover, duration, position, isPlaying, showTrayControls, volume } = data;
  currentPlayerState = { isPlaying, title: title||'', artist: artist||'', volume: volume??1 };

  if (tray) {
    tray.setToolTip(title ? `NeonPulse – ${title}` : 'NeonPulse Player');
    updateTrayMenu(showTrayControls !== false);
  }

  if (!mprisAvailable || !mprisPlayer) return;
  try {
    // artUrl musi być file:// URI – KDE Plasma nie pobiera okładek z localhost
    let artUrl = toFileArtUrl(cover);

    mprisPlayer.metadata = {
      'mpris:trackid': mprisPlayer.objectPath('track/0'),
      'mpris:length':  Math.max(0, Math.floor((duration||0) * 1_000_000)),
      'mpris:artUrl':  artUrl,
      'xesam:title':   title  || '',
      'xesam:album':   album  || '',
      'xesam:artist':  [artist || ''],
    };
    mprisPlayer.position = Math.max(0, Math.floor((position||0) * 1_000_000));

    // Wymuś aktualizację playbackStatus nawet jeśli mpris-service myśli że się nie zmieniło.
    // Bez tego KDE nie odświeża ikonki play/pauza gdy zmiana przychodzi przez IPC z renderera.
    const newStatus = isPlaying ? 'Playing' : 'Paused';
    if (mprisPlayer.playbackStatus !== newStatus) {
      mprisPlayer.playbackStatus = newStatus;
    } else {
      // Wymuś PropertiesChanged emit przez tymczasową zmianę i powrót
      mprisPlayer.playbackStatus = isPlaying ? 'Paused' : 'Playing';
      setImmediate(() => {
        if (mprisPlayer) mprisPlayer.playbackStatus = newStatus;
      });
    }

    mprisPlayer.volume = Math.max(0, Math.min(1, volume ?? 1));
  } catch (e) { console.error('[MPRIS]', e.message); }
});

ipcMain.on('app:settings', (_, s) => {
  const prevMpris = appSettings.mprisEnabled;
  appSettings = { ...appSettings, ...s };
  delete appSettings.startup;
  saveAppSettings();
  if (s.startup && appSettings.startMinimized && appSettings.minimizeToTray && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.hide();
  }
  if (prevMpris !== appSettings.mprisEnabled) {
    if (!appSettings.mprisEnabled) {
      mprisAvailable = false;
      if (mprisPlayer) {
        try { mprisPlayer._bus.disconnect(); } catch {}
        mprisPlayer = null;
      }
      updateMediaShortcuts();
    } else {
      tryInitMPRIS().finally(updateMediaShortcuts);
    }
  }
});

ipcMain.handle('get-platform', () => ({ platform: process.platform, isWayland }));

// ─── Własna belka okna ────────────────────────────────────────
ipcMain.handle('win:get-state', () => ({
  customFrame: windowUsesCustomFrame,
  maximized: !!mainWindow?.isMaximized(),
  fullscreen: !!mainWindow?.isFullScreen(),
}));
ipcMain.on('win:minimize', () => { mainWindow?.minimize(); });
ipcMain.on('win:toggle-maximize', () => {
  if (!mainWindow) return;
  if (mainWindow.isMaximized()) mainWindow.unmaximize(); else mainWindow.maximize();
});
// Pełny ekran (dwuklik w wizualizację): okno zasłania także pasek zadań.
ipcMain.on('win:toggle-fullscreen', () => {
  if (mainWindow) mainWindow.setFullScreen(!mainWindow.isFullScreen());
});
ipcMain.on('win:set-fullscreen', (_, on) => {
  if (mainWindow && mainWindow.isFullScreen() !== !!on) mainWindow.setFullScreen(!!on);
});
// close() przechodzi przez handler 'close', więc respektuje „Minimalizuj do traya”.
ipcMain.on('win:close', () => { mainWindow?.close(); });
ipcMain.on('app:relaunch', () => {
  app.relaunch();
  app.isQuitting = true;
  app.quit();
});

ipcMain.handle('get-app-icon', () => {
  const path = require('path');
  const fs   = require('fs');
const { pathToFileURL } = require('url');
  // W środowisku packaged ikony są w resourcesPath/icons/
  // W środowisku dev są w resources/icons/
  const candidates = [
    path.join(process.resourcesPath || '', 'icons', 'neonpulse-player.png'),
    path.join(__dirname, 'resources', 'icons', 'neonpulse-player.png'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      const data = fs.readFileSync(p).toString('base64');
      return `data:image/png;base64,${data}`;
    }
  }
  return null;
});

// Tylko adresy WWW i poczta: renderer nie może kazać systemowi otworzyć
// dowolnego protokołu (file:, smb:, własne schematy aplikacji itp.).
ipcMain.handle('open-external', (_, url) => {
  try {
    const u = new URL(String(url));
    if (!['http:', 'https:', 'mailto:'].includes(u.protocol)) {
      console.warn('[open-external] Odrzucono adres:', u.protocol);
      return false;
    }
    shell.openExternal(u.href);
    return true;
  } catch {
    return false;
  }
});

ipcMain.handle('open-path', (_, filePath) => {
  // Pokaż plik w eksploratorze (Nautilus, Dolphin itp.)
  shell.showItemInFolder(filePath);
});

ipcMain.handle('select-folder', async () => {
  if (!mainWindow) return null;
  const r = await dialog.showOpenDialog(mainWindow, { title:'Wybierz folder z muzyką', properties:['openDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});

// ─── START ────────────────────────────────────────────────────
app.whenReady().then(async () => {
  console.log('[APP] Electron gotowy, uruchamiam...');
  console.log(`[APP] Wayland: ${isWayland}, packaged: ${app.isPackaged}`);
  console.log(`[APP] userData: ${app.getPath('userData')}`);
  loadAppSettings();
  // Bez domyślnego (ukrytego) menu Electrona: jego akcelerator Ctrl+A
  // „Zaznacz wszystko” zaznaczał cały interfejs, a Alt pokazywał pasek menu.
  // Kopiuj/wklej/zaznacz w polach tekstowych Chromium obsługuje natywnie.
  Menu.setApplicationMenu(null);

  // Token API tylko dla zapytań z okna aplikacji (także audio, obrazy, SSE).
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ['http://127.0.0.1:3001/*', 'http://localhost:3001/*', 'http://localhost:5173/api/*', 'http://127.0.0.1:5173/api/*'] },
    (details, callback) => {
      details.requestHeaders['X-NeonPulse-Token'] = API_TOKEN;
      callback({ requestHeaders: details.requestHeaders });
    },
  );

  await startServer();
  createWindow();
  createTray();
  // Klawisze multimedialne: przez MPRIS, a globalShortcut tylko awaryjnie (patrz updateMediaShortcuts)
  tryInitMPRIS().finally(updateMediaShortcuts);

  // Ctrl+Shift+I i F5 (dev) obsługuje teraz before-input-event w createWindow().

  app.on('activate', () => { if (!mainWindow) createWindow(); else mainWindow.show(); });
});

app.on('window-all-closed',  () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit',        () => {
  app.isQuitting = true;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('app:before-quit');
  }
});
