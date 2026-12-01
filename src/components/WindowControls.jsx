import React from 'react';
import { useTranslation } from 'react-i18next';
import { windowActions } from '../hooks/useWindowFrame';

// Ikony rysowane ręcznie (1px linie), żeby wyglądały ostro w rozmiarze 10px.
const Icon = {
  minimize: (
    <svg width="10" height="10" viewBox="0 0 10 10"><path d="M1 5h8" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" /></svg>
  ),
  maximize: (
    <svg width="10" height="10" viewBox="0 0 10 10"><rect x="1.5" y="1.5" width="7" height="7" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.2" /></svg>
  ),
  restore: (
    <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.2">
      <rect x="1.2" y="3" width="5.8" height="5.8" rx="1.2" />
      <path d="M3.2 3V2.4a1.2 1.2 0 0 1 1.2-1.2h3.2a1.2 1.2 0 0 1 1.2 1.2v3.2a1.2 1.2 0 0 1-1.2 1.2H7" />
    </svg>
  ),
  close: (
    <svg width="10" height="10" viewBox="0 0 10 10"><path d="M2 2l6 6M8 2l-6 6" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" /></svg>
  ),
};

function Btn({ onClick, title, danger, children }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-label={title}
      className={`app-no-drag w-8 h-8 flex items-center justify-center rounded-full text-zinc-400 transition-colors ${
        danger ? 'hover:bg-red-500/90 hover:text-white' : 'hover:bg-white/10 hover:text-white'
      }`}
    >
      {children}
    </button>
  );
}

export default function WindowControls({ maximized }) {
  const { t } = useTranslation('common');
  return (
    <div className="app-no-drag flex items-center gap-1 pl-3 ml-3 border-l border-white/[0.06]">
      <Btn onClick={windowActions.minimize} title={t('windowMinimize')}>{Icon.minimize}</Btn>
      <Btn onClick={windowActions.toggleMaximize} title={maximized ? t('windowRestore') : t('windowMaximize')}>
        {maximized ? Icon.restore : Icon.maximize}
      </Btn>
      <Btn onClick={windowActions.close} title={t('windowClose')} danger>{Icon.close}</Btn>
    </div>
  );
}
