export interface SettingsHeaderSaveState {
  /** Whether the current settings subpage exposes a pinned top-right Save action. */
  visible: boolean;
  /** Whether there are unsaved local edits in the active subpage. */
  dirty: boolean;
  /** Whether a save operation is currently in flight. */
  saving: boolean;
  /** Disable clicking Save (e.g. disconnected host or invalid JSONC). */
  disabled?: boolean;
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
