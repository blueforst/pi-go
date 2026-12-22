import React from 'react';
import ReactDOM from 'react-dom/client';
import { initNativeBridge } from './lib/platform';
import { App } from './App';
import './styles/dsh.css';

initNativeBridge();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
