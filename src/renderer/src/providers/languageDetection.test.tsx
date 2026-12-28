import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LanguageDetectionProvider, useLanguageDetection } from './languageDetection';

const api = () => window.api as unknown as Record<string, ReturnType<typeof vi.fn>>;
const renderDetection = () =>
  renderHook(() => useLanguageDetection(), { wrapper: LanguageDetectionProvider });
const advanceDebounce = () => act(async () => vi.advanceTimersByTimeAsync(500));

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  api().storageGetSettings.mockResolvedValue({
    codeDetectionEnabled: false,
    showLanguageLabel: false,
    theme: 'dark',
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('LanguageDetectionProvider', () => {
  it('reloads preferences on storage-ready without saving and cleans up the listener', async () => {
    let storageReady = () => {};
    const unsubscribe = vi.fn();
    api().onStorageReady.mockImplementation((cb: () => void) => {
      storageReady = cb;
      return unsubscribe;
    });
    api().storageGetSettings.mockResolvedValueOnce({});
    const { result, unmount } = renderDetection();
    await act(async () => {});
    expect(result.current.isCodeDetectionEnabled).toBe(true);

    await act(async () => storageReady());
    expect(result.current.settings).toEqual({
      codeDetectionEnabled: false,
      showLanguageLabel: false,
    });
    await advanceDebounce();
    expect(api().storageSaveSettings).not.toHaveBeenCalled();
    unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('loads saved preferences without writing them back at startup', async () => {
    const { result } = renderDetection();
    await act(async () => {});
    expect(result.current.settings).toEqual({
      codeDetectionEnabled: false,
      showLanguageLabel: false,
    });
    await advanceDebounce();
    expect(api().storageSaveSettings).not.toHaveBeenCalled();
  });

  it('debounces user changes and saves only the changed language preferences', async () => {
    const { result } = renderDetection();
    await act(async () => {});
    act(() => result.current.updateSettings({ codeDetectionEnabled: true }));
    await act(async () => vi.advanceTimersByTimeAsync(300));
    act(() => result.current.updateSettings({ showLanguageLabel: true }));
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(api().storageSaveSettings).not.toHaveBeenCalled();
    await advanceDebounce();
    expect(api().storageSaveSettings).toHaveBeenCalledExactlyOnceWith({
      codeDetectionEnabled: true,
      showLanguageLabel: true,
    });

    act(() => result.current.updateSettings({ showLanguageLabel: false }));
    await advanceDebounce();
    expect(api().storageSaveSettings).toHaveBeenLastCalledWith({ showLanguageLabel: false });
  });

  it('does not save unchanged values or relay settings updates back to storage', async () => {
    let settingsUpdated = (_settings: unknown) => {};
    api().onSettingsUpdated.mockImplementation((cb: typeof settingsUpdated) => {
      settingsUpdated = cb;
      return () => {};
    });
    const { result } = renderDetection();
    await act(async () => {});
    act(() => result.current.updateSettings({ codeDetectionEnabled: false }));
    await advanceDebounce();
    expect(api().storageSaveSettings).not.toHaveBeenCalled();

    act(() => settingsUpdated({ codeDetectionEnabled: true, showLanguageLabel: true }));
    expect(result.current.isLanguageLabelEnabled).toBe(true);
    await advanceDebounce();
    expect(api().storageSaveSettings).not.toHaveBeenCalled();
  });

  it('cancels a pending user save on unmount', async () => {
    const { result, unmount } = renderDetection();
    await act(async () => {});
    act(() => result.current.updateSettings({ codeDetectionEnabled: true }));
    unmount();
    await advanceDebounce();
    expect(api().storageSaveSettings).not.toHaveBeenCalled();
  });
});
