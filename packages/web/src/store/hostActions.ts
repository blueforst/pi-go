import type { HostActionContext } from './actionContext';
import { createModelActions } from './modelActions';
import { createProviderActions } from './providerActions';
import { createSettingsActions } from './settingsActions';
import { createUpdateActions } from './updateActions';
import { createWorkspaceActions } from './workspaceActions';

export function createHostActions(context: HostActionContext) {
  return {
    ...createModelActions(context),
    ...createProviderActions(context),
    ...createSettingsActions(context),
    ...createUpdateActions(context),
    ...createWorkspaceActions(context)
  };
}
