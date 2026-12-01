import { useEffect, useState } from 'react';

// Zwraca true, gdy przez `timeoutMs` nie było aktywności (ruch myszą,
// klik, klawisz, kółko). Dowolna aktywność od razu zwraca false.
//
// Chromium potrafi wysłać sztuczny `mousemove` bez ruchu kursora, gdy pod
// nim zmienia się układ strony (np. gdy chowamy panele). Taki event
// zignorowany po porównaniu pozycji, inaczej interfejs od razu by wracał.
export function useIdle(enabled, timeoutMs) {
  const [idle, setIdle] = useState(false);

  useEffect(() => {
    if (!enabled) { setIdle(false); return undefined; }

    let timer = null;
    let lastX = null;
    let lastY = null;

    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        // Nie chowaj interfejsu, gdy użytkownik pisze w polu tekstowym.
        const el = document.activeElement;
        if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) { arm(); return; }
        setIdle(true);
      }, timeoutMs);
    };
    const wake = () => { setIdle(false); arm(); };
    const onMove = (e) => {
      if (e.screenX === lastX && e.screenY === lastY) return;
      lastX = e.screenX; lastY = e.screenY;
      wake();
    };

    const opts = { capture: true, passive: true };
    window.addEventListener('mousemove', onMove, opts);
    const others = ['mousedown', 'keydown', 'wheel', 'touchstart'];
    others.forEach(ev => window.addEventListener(ev, wake, opts));
    arm();

    return () => {
      clearTimeout(timer);
      window.removeEventListener('mousemove', onMove, opts);
      others.forEach(ev => window.removeEventListener(ev, wake, opts));
    };
  }, [enabled, timeoutMs]);

  return enabled && idle;
}
