import { createContext, useLayoutEffect, useRef } from 'react';

export interface SettingsHeaderSaveState {
  /** Whether the current settings subpage exposes a pinned top-right Save action. */
  visible: boolean;
  /** Whether there are unsaved local edits in the active subpage. */
  dirty: boolean;
  /** Whether a save operation is currently in flight. */
  saving: boolean;
  /** Disable clicking Save (e.g. disconnected host or invalid JSONC). */
  disabled?: boolean;
  /** A different snapshot arrived while this form was being edited. */
  conflict?: boolean;
  /** Optional custom label for the top-right Save button (defaults to "保存"). */
  label?: string;
  /** Optional revert handler shown as a compact undo action next to Save while dirty. */
  onRevert?: () => void;
  /** Execute save and resolve to true only when persistence succeeded. */
  onSave: () => Promise<boolean> | boolean;
}

/**
 * Returns true when navigating back should pause and ask whether to save unsaved edits.
 */
export function shouldConfirmUnsavedBack(state: SettingsHeaderSaveState | null | undefined): boolean {
  return Boolean(state?.visible && state.dirty && !state.saving);
}

// Subpages use the same save/discard dialog for navigation within a page.
export const SettingsNavigation = createContext<(go: () => void) => void>(go => go());

export type SettingsSaveListener = (state: SettingsHeaderSaveState | null) => void;

/**
 * Publish only the fields the shared header renders. The stable actions
 * read the latest committed draft without re-rendering the parent on each key.
 */
export function useSettingsSave(
  publish: SettingsSaveListener | undefined,
  state: SettingsHeaderSaveState
): void {
  const latest = useRef(state);
  const { visible, dirty, saving, disabled, conflict, label } = state;
  const canRevert = Boolean(state.onRevert);
  useLayoutEffect(() => {
    latest.current = state;
  });
  useLayoutEffect(() => {
    publish?.({
      visible, dirty, saving, disabled, conflict, label,
      onSave: () => latest.current.onSave(),
      onRevert: canRevert ? () => latest.current.onRevert?.() : undefined
    });
  }, [publish, visible, dirty, saving, disabled, conflict, label, canRevert]);
  useLayoutEffect(() => () => publish?.(null), [publish]);
}
