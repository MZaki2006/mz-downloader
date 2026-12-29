import React, { Suspense, lazy } from 'react';
import ReactDOM from 'react-dom/client';
import './styles.css';

const App = lazy(() => import('./App'));
const DownloadWindow = lazy(() => import('./DownloadWindow'));
const DownloadInfoDialog = lazy(() => import('./DownloadInfoDialog'));

const params = new URLSearchParams(window.location.search);
const winMode = params.get('window');
const taskId = params.get('taskId') || '';
const dialogId = params.get('dialogId') || '';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <Suspense fallback={<div style={{ width: '100vw', height: '100vh', background: '#0F1012' }} />}>
      {winMode === 'download' && taskId ? (
        <DownloadWindow taskId={taskId} />
      ) : winMode === 'dialog' && dialogId ? (
        <DownloadInfoDialog dialogId={dialogId} />
      ) : (
        <App />
      )}
    </Suspense>
  </React.StrictMode>
);
