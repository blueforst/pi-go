import { isImeKey } from '../lib/keyboard';
import { useEffect, useState } from 'react';
import { useAppFields } from '../store/useAppFields';
import { DirectoryPicker } from './sheets/DirectoryPicker';
import { ExtensionRequest } from './sheets/ExtensionRequest';
import { FeatureMenu } from './sheets/FeatureMenu';
import { PairingSheet } from './sheets/PairingSheet';
import { DiagramSheet } from './sheets/DiagramSheet';

export function Sheets() {
  const { activeSheet, setActiveSheet, motionLevel, pendingUiRequests, respondExtensionUi, activeHostId } = useAppFields(
    'activeSheet', 'setActiveSheet', 'motionLevel', 'pendingUiRequests', 'respondExtensionUi', 'activeHostId'
  );
  const [renderedSheet, setRenderedSheet] = useState(activeSheet);
  const [closing, setClosing] = useState(false);
  const activeExtReq = pendingUiRequests[0] ?? null;

  useEffect(() => {
    if (activeSheet) {
      setRenderedSheet(activeSheet);
      setClosing(false);
      return;
    }
    if (!renderedSheet) return;
    const exitMs = motionLevel === 'reduced' ? 0 : motionLevel === 'lively' ? 230 : 190;
    if (exitMs === 0) {
      setRenderedSheet(null);
      setClosing(false);
      return;
    }
    setClosing(true);
    const timer = window.setTimeout(() => {
      setRenderedSheet(null);
      setClosing(false);
    }, exitMs);
    return () => window.clearTimeout(timer);
  }, [activeSheet, renderedSheet, motionLevel]);

  useEffect(() => {
    if (!activeSheet && !activeExtReq) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !isImeKey(e)) {
        e.preventDefault();
        if (activeExtReq && !activeSheet) {
          void respondExtensionUi(activeExtReq, { cancelled: true });
          return;
        }
        setActiveSheet(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeSheet, setActiveSheet, activeExtReq, respondExtensionUi]);

  if (!renderedSheet) {
    if (!activeExtReq || activeSheet) return null;
    return (
      <ExtensionRequest
        key={JSON.stringify([activeHostId, activeExtReq.sessionId, activeExtReq.requestId])}
        activeExtReq={activeExtReq}
      />
    );
  }

  const props = { closing: closing || activeSheet !== renderedSheet, close: () => setActiveSheet(null) };
  switch (renderedSheet) {
    case 'pair': return <PairingSheet {...props} />;
    case 'features': return <FeatureMenu {...props} />;
    case 'mermaid': return <DiagramSheet {...props} />;
    case 'picker': return <DirectoryPicker key={activeHostId} {...props} />;
  }
}
