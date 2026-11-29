import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { purgeStaleServiceWorkersAndReload } from './utils/chunkRecovery';
import './index.css';

window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault();
  void purgeStaleServiceWorkersAndReload(false);
});

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);
