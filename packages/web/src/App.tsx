import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { ChatPane } from './components/ChatPane';
import { RightPanel } from './components/RightPanel';
import { SettingsView } from './components/SettingsView';
import { Sheets } from './components/Sheets';
import { Sidebar } from './components/Sidebar';
import { clampNum, computeTier, LAYOUT_LIMITS, resolveAdaptiveLayout } from './lib/layout';
import { applyDshThemeToRoot, useThemeMode } from './lib/theme';
import { syncMagicContextPlugin } from './plugins/magicContext';
import { liveTransport } from './lib/runtime';
import { useAppStore } from './store/useAppStore';

export function App() {
  const stageRef = useRef<HTMLDivElement>(null);
  const [stageSize, setStageSize] = useState({ width: window.innerWidth, height: window.innerHeight });

  const {
    themePref,
    accentSource,
    preset,
    customHue,
    motionLevel,
    leftPref,
    leftOpenOverlay,
    rightOpen,
    rightExpanded,
    leftWidth,
    rightWidth,
    resizingSide,
    willCollapse,
    settingsOpen,
    enabledPlugins,
    setLeftPref,
    setLeftOpenOverlay,
    setRightOpen,
    setRightExpanded,
    setLeftWidth,
    setRightWidth,
    setResizing,
    showToast,
    bootstrapConnection,
    checkClientUpdate
  } = useAppStore(
    useShallow((s) => ({
      themePref: s.themePref,
      accentSource: s.accentSource,
      preset: s.preset,
      customHue: s.customHue,
      motionLevel: s.motionLevel,
      leftPref: s.leftPref,
      leftOpenOverlay: s.leftOpenOverlay,
      rightOpen: s.rightOpen,
      rightExpanded: s.rightExpanded,
      leftWidth: s.leftWidth,
      rightWidth: s.rightWidth,
      resizingSide: s.resizingSide,
      willCollapse: s.willCollapse,
      settingsOpen: s.settingsOpen,
      enabledPlugins: s.enabledPlugins,
      setLeftPref: s.setLeftPref,
      setLeftOpenOverlay: s.setLeftOpenOverlay,
      setRightOpen: s.setRightOpen,
      setRightExpanded: s.setRightExpanded,
      setLeftWidth: s.setLeftWidth,
      setRightWidth: s.setRightWidth,
      setResizing: s.setResizing,
      showToast: s.showToast,
      bootstrapConnection: s.bootstrapConnection,
      checkClientUpdate: s.checkClientUpdate
    }))
  );

  useEffect(() => {
    // Outside the chat drop target a browser may navigate to the file,
    // losing both the current connection and all in-memory drafts.
    const preventFileNavigation = (event: DragEvent) => {
      if (event.defaultPrevented || !event.dataTransfer?.types.includes('Files')) return;
      event.preventDefault();
      if (event.type === 'dragover') event.dataTransfer.dropEffect = 'none';
    };
    window.addEventListener('dragover', preventFileNavigation);
    window.addEventListener('drop', preventFileNavigation);
    return () => {
      window.removeEventListener('dragover', preventFileNavigation);
      window.removeEventListener('drop', preventFileNavigation);
    };
  }, []);

  useEffect(() => {
    void bootstrapConnection();
    let lastUpdateCheckAt = Date.now();
    const resume = () => {
      if (document.visibilityState !== 'hidden') {
        liveTransport.checkConnection();
        if (Date.now() - lastUpdateCheckAt > 60_000) {
          lastUpdateCheckAt = Date.now();
          void checkClientUpdate({ silent: true });
        }
      }
    };
    const updateTimer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') {
        lastUpdateCheckAt = Date.now();
        void checkClientUpdate({ silent: true });
      }
    }, 10 * 60 * 1000);
    const network = (navigator as Navigator & { connection?: EventTarget }).connection;
    const incomingLink = useAppStore.getState().consumePairingLink;
    window.addEventListener('hashchange', incomingLink);
    window.addEventListener('online', resume);
    window.addEventListener('pageshow', resume);
    document.addEventListener('visibilitychange', resume);
    document.addEventListener('resume', resume);
    network?.addEventListener('change', resume);
    return () => {
      window.clearInterval(updateTimer);
      window.removeEventListener('hashchange', incomingLink);
      window.removeEventListener('online', resume);
      window.removeEventListener('pageshow', resume);
      document.removeEventListener('visibilitychange', resume);
      document.removeEventListener('resume', resume);
      network?.removeEventListener('change', resume);
    };
  }, [bootstrapConnection, checkClientUpdate]);

  useEffect(() => {
    syncMagicContextPlugin(Boolean(enabledPlugins.magicContext));
  }, [enabledPlugins.magicContext]);

  const mode = useThemeMode(themePref);
  useLayoutEffect(() => {
    applyDshThemeToRoot({ mode, accentSource, preset, customHue, motionLevel });
  }, [mode, accentSource, preset, customHue, motionLevel]);

  const [tierSnapping, setTierSnapping] = useState(false);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    let prevTier = computeTier(el.clientWidth || window.innerWidth, el.clientHeight || window.innerHeight);
    // Only roomy layouts open the right panel by default; tablet / phone start with chat focused.
    if (prevTier !== 'expanded') setRightOpen(false);
    let snapTimer: number | undefined;
    const update = () => {
      const w = el.clientWidth || window.innerWidth;
      const h = el.clientHeight || window.innerHeight;
      setStageSize({ width: w, height: h });
      const nextTier = computeTier(w, h);
      if (nextTier !== prevTier) {
        prevTier = nextTier;
        // Snap panels to the new geometry instead of animating half-faded panels across breakpoints.
        setTierSnapping(true);
        window.clearTimeout(snapTimer);
        snapTimer = window.setTimeout(() => setTierSnapping(false), 120);
        setRightOpen(nextTier === 'expanded');
        setRightExpanded(false);
        setLeftOpenOverlay(false);
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => {
      ro.disconnect();
      window.clearTimeout(snapTimer);
    };
  }, [setRightOpen, setRightExpanded, setLeftOpenOverlay]);

  const plan = resolveAdaptiveLayout({
    width: stageSize.width,
    height: stageSize.height,
    settingsOpen,
    leftPref,
    rightOpen,
    rightExpanded,
    leftWidth,
    rightWidth,
    resizingSide
  });

  const handleToggleLeft = () => {
    if (plan.leftMode === 'sidebar') {
      setLeftPref(plan.threeColFits ? 'closed' : 'auto');
    } else if (plan.sidebarFits) {
      setLeftPref(plan.threeColFits ? 'auto' : 'open');
    } else {
      const next = !leftOpenOverlay;
      setLeftOpenOverlay(next);
      if (next && !plan.rightIsDocked) setRightOpen(false);
    }
  };

  const handleToggleRight = () => {
    const next = !rightOpen;
    setRightOpen(next);
    if (next) {
      setLeftOpenOverlay(false);
      if (!plan.threeColFits && leftPref === 'open') setLeftPref('auto');
    }
  };

  const startResize = (side: 'left' | 'right') => (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !stageRef.current) return;
    e.preventDefault();
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    setResizing(side, false);

    const onMove = (ev: PointerEvent) => {
      const rect = stageRef.current?.getBoundingClientRect();
      if (!rect) return;
      if (side === 'left') {
        const raw = ev.clientX - rect.left;
        const collapse = raw < LAYOUT_LIMITS.leftCollapse;
        setResizing('left', collapse);
        if (!collapse) setLeftWidth(clampNum(raw, LAYOUT_LIMITS.leftMin, LAYOUT_LIMITS.leftMax));
      } else {
        const raw = rect.right - ev.clientX;
        const collapse = raw < LAYOUT_LIMITS.rightCollapse;
        setResizing('right', collapse);
        if (!collapse) {
          const cap = Math.max(
            LAYOUT_LIMITS.rightMin,
            Math.min(LAYOUT_LIMITS.rightMaxAbs, Math.floor(rect.width * LAYOUT_LIMITS.rightMaxRatio))
          );
          setRightWidth(clampNum(raw, LAYOUT_LIMITS.rightMin, cap));
        }
      }
    };

    const onUp = (ev: PointerEvent) => {
      try { target.releasePointerCapture(ev.pointerId); } catch {}
      target.removeEventListener('pointermove', onMove);
      target.removeEventListener('pointerup', onUp);
      target.removeEventListener('pointercancel', onUp);
      const st = useAppStore.getState();
      const collapse = st.willCollapse;
      setResizing(null, false);
      if (collapse) {
        if (side === 'left') {
          setLeftPref(plan.threeColFits ? 'closed' : 'auto');
          showToast('已收起左侧栏');
        } else {
          setRightOpen(false);
          showToast('已收起右侧栏');
        }
      } else {
        if (side === 'left') setLeftWidth(st.leftWidth, true);
        else setRightWidth(st.rightWidth, true);
      }
    };

    target.addEventListener('pointermove', onMove);
    target.addEventListener('pointerup', onUp);
    target.addEventListener('pointercancel', onUp);
  };

  const leftDockedVisible = plan.leftMode === 'sidebar';
  const rightDockedVisible = plan.rightIsDocked && plan.effectiveRightOpen;
  const showScrim =
    (!plan.sidebarFits && leftOpenOverlay) ||
    (!plan.rightIsDocked && plan.effectiveRightOpen && plan.tier !== 'phone');

  return (
    <div
      ref={stageRef}
      className={`dsh-canvas w-full h-full flex overflow-hidden relative ${resizingSide ? 'is-resizing' : ''} ${
        tierSnapping ? 'is-snapping' : ''
      }`}
    >
      <div
        aria-hidden={!showScrim}
        data-open={showScrim ? 'true' : 'false'}
        onClick={() => {
          setLeftOpenOverlay(false);
          if (!plan.rightIsDocked || rightExpanded) {
            setRightOpen(false);
            setRightExpanded(false);
          }
        }}
        className="dsh-scrim absolute inset-0 z-20"
      />

      <Sidebar plan={plan} onToggleLeft={handleToggleLeft} />

      {leftDockedVisible && (
        <div
          onPointerDown={startResize('left')}
          onDoubleClick={() => {
            setLeftWidth(LAYOUT_LIMITS.leftDefault, true);
            showToast(`左侧栏宽度已复位（${LAYOUT_LIMITS.leftDefault}px）`);
          }}
          className={`sidebar-resizer ${resizingSide === 'left' ? 'is-dragging' : ''} ${
            resizingSide === 'left' && willCollapse ? 'will-collapse' : ''
          }`}
        />
      )}

      <main className="flex-1 flex min-w-0 relative h-full overflow-hidden">
        <div key={settingsOpen ? 'settings' : 'chat'} className="flex-1 flex min-w-0 h-full dsh-view-enter">
          {settingsOpen ? (
            <SettingsView />
          ) : (
            <ChatPane plan={plan} onToggleLeft={handleToggleLeft} onToggleRight={handleToggleRight} />
          )}
        </div>
      </main>

      {rightDockedVisible && (
        <div
          onPointerDown={startResize('right')}
          onDoubleClick={() => {
            setRightWidth(0, true);
            showToast('右侧栏宽度已复位为 DSH 自适应默认宽');
          }}
          className={`sidebar-resizer ${resizingSide === 'right' ? 'is-dragging' : ''} ${
            resizingSide === 'right' && willCollapse ? 'will-collapse' : ''
          }`}
        />
      )}

      <RightPanel plan={plan} />
      <Sheets />

      <Toast settingsOpen={settingsOpen} />
    </div>
  );
}

function Toast({ settingsOpen }: { settingsOpen: boolean }) {
  const text = useAppStore(s => s.toastText);
  return (
    <div role="status" aria-live="polite" aria-atomic="true" data-open={Boolean(text)}
      className={`dsh-toast absolute ${settingsOpen ? 'bottom-6' : 'top-16'} left-1/2 z-50 dsh-glass-pill rounded-[16px] px-4 py-2 text-xs font-medium shadow-lg`}>
      {text}
    </div>
  );
}
