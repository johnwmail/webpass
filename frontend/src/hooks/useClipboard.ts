import { useState, useCallback } from 'preact/hooks';

interface UseClipboardOptions {
  clearAfterMs?: number;
}

// The wipe is scheduled at module level so it still runs after the component
// that copied the secret unmounts (e.g. the entry view is closed).
let clearTimer: number | null = null;
let pendingClear = false;
let listening = false;

async function clearClipboard(): Promise<void> {
  try {
    if (document.hasFocus() && document.visibilityState === 'visible') {
      await navigator.clipboard.writeText('');
      pendingClear = false;
    } else {
      // Clipboard writes need a focused document; retry on focus.
      pendingClear = true;
    }
  } catch {
    pendingClear = true;
  }
}

function handleFocus(): void {
  if (pendingClear) void clearClipboard();
}

function ensureFocusListeners(): void {
  if (listening) return;
  listening = true;
  window.addEventListener('focus', handleFocus);
  document.addEventListener('visibilitychange', handleFocus);
}

/** Copy a secret and wipe the clipboard after clearAfterMs. */
export async function copySecret(text: string, clearAfterMs = 30000): Promise<boolean> {
  if (!text) return false;
  try {
    await navigator.clipboard.writeText(text);
  } catch (err) {
    console.warn('Clipboard write failed:', err);
    return false;
  }
  pendingClear = false;
  ensureFocusListeners();
  if (clearTimer) clearTimeout(clearTimer);
  clearTimer = window.setTimeout(() => {
    clearTimer = null;
    void clearClipboard();
  }, clearAfterMs);
  return true;
}

export function useClipboard({ clearAfterMs = 30000 }: UseClipboardOptions = {}) {
  const [copied, setCopied] = useState(false);

  const copyToClipboard = useCallback(
    async (text: string) => {
      const ok = await copySecret(text, clearAfterMs);
      if (ok) {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 2000);
      }
      return ok;
    },
    [clearAfterMs]
  );

  return { copied, copyToClipboard };
}
