import { useCallback, useEffect, useState } from 'react';
import { DEFAULT_HARNESS_PREFS, loadHarnessPrefs, saveHarnessPrefs } from '../core/db';
import type { HarnessPrefs } from '../core/types';
import { setActiveStrategy } from '../transport/trysteroService';

/** Applies theme, accent, density, and font-scale tokens directly to <html>. */
function applyHarnessToDOM(prefs: HarnessPrefs): void {
  const root = document.documentElement;
  root.setAttribute('data-theme', prefs.theme);
  root.setAttribute('data-accent', prefs.accent);
  root.style.setProperty('--row-height', prefs.density === 'compact' ? '32px' : '44px');
  root.style.setProperty('--ui-font-size', `${prefs.fontScale}px`);

  // Sync Tailwind v4 @custom-variant dark selector
  if (prefs.theme === 'dark' || prefs.theme === 'oled') {
    root.classList.add('dark');
  } else {
    root.classList.remove('dark');
  }

  // Keep mobile/PWA browser chrome matched to active canvas
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute(
      'content',
      prefs.theme === 'oled' ? '#000000' : prefs.theme === 'dark' ? '#08090A' : '#FFFFFF'
    );
  }
}

export function useHarness() {
  const [prefs, setPrefs] = useState<HarnessPrefs>(DEFAULT_HARNESS_PREFS);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    applyHarnessToDOM(DEFAULT_HARNESS_PREFS);
    void loadHarnessPrefs().then((stored) => {
      setPrefs(stored);
      applyHarnessToDOM(stored);
      setActiveStrategy(stored.relayStrategy);
      setLoaded(true);
    });
  }, []);

  const updatePrefs = useCallback(async (patch: Partial<HarnessPrefs>) => {
    setPrefs((prev) => {
      const optimistic = { ...prev, ...patch };
      applyHarnessToDOM(optimistic);
      if (patch.relayStrategy) setActiveStrategy(patch.relayStrategy);
      return optimistic;
    });
    const saved = await saveHarnessPrefs(patch);
    setPrefs(saved);
    return saved;
  }, []);

  return { prefs, loaded, updatePrefs };
}
