import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { SettingsApp } from './Settings';
import './styles.css';

const container = document.getElementById('root');
if (!container) throw new Error('Нет элемента #root');
createRoot(container).render(
  <StrictMode>
    {location.hash === '#settings' ? <SettingsApp /> : <App />}
  </StrictMode>,
);
