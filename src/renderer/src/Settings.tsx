import { useCallback, useEffect, useRef, useState } from 'react';
import { ScanIndexProvider } from './providers/scan';
import { ToastProvider } from './components/Toast';
import { ThemeProvider } from './providers/theme';
import { SettingsProvider } from './components/settings/general/SettingsProvider';
import { useSettingsStore } from './components/settings/general/useSetting';
import { Rail, type SettingsTab } from './components/settings/shell/Rail';
import { General } from './components/settings/general/General';
import { Hotkeys } from './components/settings/hotkeys/Hotkeys';
import { Tools } from './components/settings/tools/Tools';
import type { NavigationGuard } from './components/settings/shell/navigationGuard';
import styles from './components/settings/shell/Shell.module.css';
import w from './components/settings/shell/widgets.module.css';

// Legacy tab params map onto the three tabs
const TAB_PARAM_MAP: Record<string, SettingsTab> = {
  general: 'general',
  hotkeys: 'hotkeys',
  tools: 'tools',
  templates: 'tools',
  quickClips: 'tools',
};

function initialTab(): SettingsTab {
  const param = new URLSearchParams(window.location.search).get('tab');
  return (param && TAB_PARAM_MAP[param]) || 'general';
}

/**
 * The settings window (spec 15.2): one shell with a left rail, one loading state for the
 * window, one toast stack. Each tab fills the pane.
 */
function SettingsShell(): React.JSX.Element {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  // The active tab's guard, when it has one: Tools asks about a dirty edit, General waits
  // for a Clips to keep check or confirmation that is under way
  const navigationGuard = useRef<NavigationGuard | null>(null);
  const registerNavigationGuard = useCallback((guard: NavigationGuard | null) => {
    navigationGuard.current = guard;
  }, []);
  const { settings, loadError, reload } = useSettingsStore();

  const selectTab = (next: SettingsTab) => {
    if (next === tab) return;
    const go = () => setTab(next);
    if (navigationGuard.current) navigationGuard.current(go);
    else go();
  };

  useEffect(() => {
    document.title = 'Clipless settings';
  }, []);

  let pane: React.ReactNode;
  if (loadError) {
    pane = (
      <div className={styles.loadError} data-testid="load-error">
        Settings did not load: {loadError}.
        <button type="button" className={w.link} onClick={reload}>
          retry
        </button>
      </div>
    );
  } else if (!settings) {
    pane = <div className={styles.loading}>Loading</div>;
  } else if (tab === 'general') {
    pane = <General onNavigationGuardChange={registerNavigationGuard} />;
  } else if (tab === 'hotkeys') {
    pane = <Hotkeys />;
  } else {
    pane = <Tools onNavigationGuardChange={registerNavigationGuard} />;
  }

  return (
    <div className={styles.shell}>
      <Rail active={tab} onSelect={selectTab} version={__APP_VERSION__} />
      {pane}
    </div>
  );
}

function App(): React.JSX.Element {
  return (
    <ThemeProvider>
      <ToastProvider>
        <SettingsProvider>
          <ScanIndexProvider>
            <SettingsShell />
          </ScanIndexProvider>
        </SettingsProvider>
      </ToastProvider>
    </ThemeProvider>
  );
}

export default App;
