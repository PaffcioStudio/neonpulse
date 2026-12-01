import { useEffect, useState } from 'react';
import { ipcRenderer } from '../ipc';

// Stan okna z procesu głównego: czy okno faktycznie używa własnej belki
// (decyduje ustawienie z chwili uruchomienia) i czy jest zmaksymalizowane.
export function useWindowFrame() {
  const [state, setState] = useState({ customFrame: false, maximized: false, fullscreen: false, ready: false });

  useEffect(() => {
    let alive = true;
    ipcRenderer.invoke('win:get-state')
      .then(s => { if (alive && s) setState({ ...s, ready: true }); })
      .catch(() => {});
    const onState = (_, s) => setState(prev => ({ ...prev, ...s }));
    ipcRenderer.on('win:state', onState);
    return () => { alive = false; ipcRenderer.removeListener('win:state', onState); };
  }, []);

  return state;
}

export const windowActions = {
  minimize: () => ipcRenderer.send('win:minimize'),
  toggleMaximize: () => ipcRenderer.send('win:toggle-maximize'),
  close: () => ipcRenderer.send('win:close'),
  toggleFullscreen: () => ipcRenderer.send('win:toggle-fullscreen'),
  setFullscreen: (on) => ipcRenderer.send('win:set-fullscreen', !!on),
  relaunch: () => ipcRenderer.send('app:relaunch'),
};
