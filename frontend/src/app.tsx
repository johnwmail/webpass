import { useState, useEffect, useCallback } from 'preact/hooks';
import { session } from './lib/session';
import { Welcome } from './components/Welcome';
import { Setup } from './components/Setup';
import { MainApp } from './components/MainApp';
import { TransferRestore } from './components/TransferRestore';
import { VaultUnlock } from './components/VaultUnlock';
import { parseTransferHash, type TransferLink } from './lib/keyTransfer';

// Expose the session ONLY for E2E tests (e.g. to override the auto-lock
// timeout): build with `VITE_E2E=true`. Production builds never expose it, so
// injected script cannot reach the unlocked-key session through a global.
if (typeof window !== 'undefined' && (import.meta.env.VITE_E2E === 'true' || import.meta.env.DEV)) {
  (window as any).__webpass = { session };
}

type Route = 'welcome' | 'setup' | 'main';

type TransferParams = TransferLink;

function parseTransferParams(): TransferParams | null {
  if (typeof window === 'undefined') return null;
  return parseTransferHash(window.location.hash, window.location.origin);
}

function clearTransferHash(): void {
  window.history.replaceState(null, '', window.location.pathname + window.location.search);
}

export function App() {
  const [route, setRoute] = useState<Route>(
    session.isActive() ? 'main' : 'welcome'
  );
  const [transferParams, setTransferParams] = useState<TransferParams | null>(parseTransferParams);
  const [restoring, setRestoring] = useState(!session.isActive() && !parseTransferParams());
  const [, setTick] = useState(0);

  useEffect(() => {
    return session.subscribe(() => setTick((t) => t + 1));
  }, []);

  // Zero local persistence: after a reload, ask the server (httpOnly session
  // cookie) for the account record and wrapped key, into memory only.
  useEffect(() => {
    if (!restoring) return;
    let cancelled = false;
    (async () => {
      const ok = await session.restoreFromServer();
      if (cancelled) return;
      if (ok) setRoute('main');
      setRestoring(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [restoring]);

  // Never leave an unlocked PGP key in memory when the page goes away.
  useEffect(() => {
    const onPageHide = () => {
      session.clearPrivateKey();
      session.clearDek();
    };
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, []);

  const goToSetup = useCallback(() => setRoute('setup'), []);
  const goToWelcome = useCallback(async () => {
    if (session.api) {
      try {
        await session.api.logout();
      } catch {}
    }
    session.clear();
    setRoute('welcome');
  }, []);
  const goToMain = useCallback(() => setRoute('main'), []);

  useEffect(() => {
    const handler = () => { void goToWelcome(); };
    window.addEventListener('session-expired', handler);
    return () => window.removeEventListener('session-expired', handler);
  }, [goToWelcome]);

  if (transferParams) {
    return (
      <div class="route-view">
        <TransferRestore
          {...transferParams}
          onComplete={() => {
            clearTransferHash();
            setTransferParams(null);
            setRoute('main');
          }}
          onCancel={() => {
            clearTransferHash();
            setTransferParams(null);
            setRoute(session.isActive() ? 'main' : 'welcome');
          }}
        />
      </div>
    );
  }

  if (restoring) {
    return <div class="route-view"><div class="loading"><span class="spinner" /> Restoring session...</div></div>;
  }

  if (route === 'setup') {
    return <div class="route-view"><Setup onComplete={goToWelcome} onCancel={goToWelcome} onAuthenticated={goToMain} /></div>;
  }

  if (route === 'main' && session.isActive()) {
    if (session.needsVaultUnlock()) {
      return (
        <div class="route-view">
          <VaultUnlock onUnlocked={() => setTick((t) => t + 1)} onLock={goToWelcome} />
        </div>
      );
    }
    return <div class="route-view"><MainApp onLock={goToWelcome} /></div>;
  }

  return <div class="route-view"><Welcome onSetup={goToSetup} onLogin={goToMain} /></div>;
}
