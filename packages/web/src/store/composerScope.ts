export interface ComposerScope {
  hostId: string;
  chatId: string | null;
  workspaceId: string;
}

/** A saved session keeps its draft if the workspace list changes. Before
 * creation, the selected workspace owns both the text and the files. */
export function composerKey({ hostId, chatId, workspaceId }: ComposerScope): string {
  return JSON.stringify([hostId, chatId, chatId ? '' : workspaceId]);
}
