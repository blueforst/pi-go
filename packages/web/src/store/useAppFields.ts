import { useMemo } from 'react';
import { createSidebarSelector, selectHostInfo } from './sessionSelectors';
import { useShallow } from 'zustand/react/shallow';
import type { AppState } from './types';
import { useAppStore } from './useAppStore';

/** Subscribe only to the named fields and actions of the shared Zustand store. */
export function useAppFields<Key extends keyof AppState>(...keys: Key[]): Pick<AppState, Key> {
  return useAppStore(useShallow(state => {
    const result = {} as Pick<AppState, Key>;
    for (const key of keys) result[key] = state[key];
    return result;
  }));
}

export function useHostInfo() {
  return useAppStore(useShallow(selectHostInfo));
}

/** For lists and workspace counts, not live message text. */
export function useSessionListHosts() {
  return useAppStore(useMemo(createSidebarSelector, []));
}
