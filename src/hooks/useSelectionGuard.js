import { useEffect } from 'react';

// Domyślnie interfejs nie pozwala zaznaczać tekstu (patrz index.css).
// Wyjątki: pola edycji oraz elementy z klasą .selectable (tytuł, wykonawca,
// album, teksty piosenek). Ten hook dodatkowo:
//  - blokuje Ctrl+A poza polami tekstowymi (zamiast zaznaczać cały interfejs),
//  - Esc zawsze czyści zaznaczenie,
//  - kliknięcie lewym przyciskiem w dowolne miejsce UI poza zaznaczalnym
//    tekstem czyści zaznaczenie.

const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';
const SELECTABLE_SELECTOR = `.selectable, ${EDITABLE_SELECTOR}`;

function isEditable(el) {
  return !!el && typeof el.matches === 'function' && el.matches(EDITABLE_SELECTOR);
}

export function clearTextSelection() {
  const sel = window.getSelection?.();
  if (sel && sel.rangeCount > 0 && !sel.isCollapsed) sel.removeAllRanges();
}

export function useSelectionGuard() {
  useEffect(() => {
    const onKeyDown = (e) => {
      const isSelectAll = (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === 'KeyA';
      if (isSelectAll) {
        // W polu tekstowym Ctrl+A działa normalnie (zaznacza jego zawartość).
        if (isEditable(document.activeElement)) return;
        e.preventDefault();
        clearTextSelection();
        return;
      }
      if (e.key === 'Escape') clearTextSelection();
    };

    const onMouseDown = (e) => {
      if (e.button !== 0) return; // prawy klik zostawia zaznaczenie (np. do skopiowania)
      const target = e.target;
      if (target instanceof Element && target.closest(SELECTABLE_SELECTOR)) return;
      clearTextSelection();
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('mousedown', onMouseDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('mousedown', onMouseDown, true);
    };
  }, []);
}
