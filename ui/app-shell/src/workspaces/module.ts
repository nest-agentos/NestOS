import type {ApplicationEventFact} from '@nestos/app-contracts/services';
import type {RecoveryParticipant} from '../workbench/recovery';
import type { WorkspaceController, WorkspaceCreation, WorkspaceOpenOptions } from '@nestos/app-contracts';

/** Route recovery is a shell capability; ordinary resource operations remain strict. */
export type WorkspaceHandle = WorkspaceController & Partial<WorkspaceCreation> & RecoveryParticipant & {
    hideAndRead?(target:'kanban'):Promise<import('@nestos/app-contracts/services').StartupReadResult | undefined>;
    projectIdForResource?(resource: string): string | undefined;
    resourceRoute?(resource: string): string | undefined;
    invalidateFromEvents?(event?:ApplicationEventFact): void;
    restoreResource?(id: string, options?: WorkspaceOpenOptions): Promise<void>;
    /** Read the first available sidebar target from the current projection. */
    firstSidebarResource?(): string | undefined | Promise<string | undefined>;
    /** Optional read-only presentation for a restored route. */
    openInitialResource?(id: string): Promise<void>;
    getNavigationScope?(): string;
    restoreNavigationScope?(scope: string): Promise<void>;
    expandNavigation?(entry?: boolean): void;
};
export interface WorkspaceModule {
    workbench: WorkspaceHandle;
    dispose(): Promise<void>;
}

/** Own all module resources, including when a workspace is removed before app shutdown. */
export function createWorkspaceModule(controller: WorkspaceHandle, dispose: () => void | Promise<void> = () => controller.destroy()): WorkspaceModule {
    let disposal: Promise<void> | undefined;
    const destroy = () => disposal ??= Promise.resolve().then(dispose);
    return { dispose: destroy, workbench: {
        start: initialResource => controller.start(initialResource), destroy,
        ...(controller.hideAndRead ? {hideAndRead: (target: "kanban") => controller.hideAndRead!(target)} : {}),
        ...(controller.invalidateFromEvents ? {invalidateFromEvents: event => controller.invalidateFromEvents!(event)} : {}),
        ...(controller.captureRecovery ? {captureRecovery: () => controller.captureRecovery!()} : {}),
        ...(controller.restoreRecovery ? {restoreRecovery: (state: unknown) => controller.restoreRecovery!(state)} : {}),
        ...(controller.suspendForRecovery ? {suspendForRecovery: () => controller.suspendForRecovery!()} : {}),
        ...(controller.assertRecovery ? {assertRecovery: () => controller.assertRecovery!()} : {}),
        ...(controller.setVisible ? { setVisible: (visible: boolean) => controller.setVisible!(visible) } : {}),
        ...(controller.setNavigationVisible ? { setNavigationVisible: (visible: boolean) => controller.setNavigationVisible!(visible) } : {}),
        ...(controller.expandNavigation ? { expandNavigation: (entry?: boolean) => controller.expandNavigation!(entry) } : {}),
        openResource: (id, options) => options ? controller.openResource(id, options) : controller.openResource(id),
        getActiveResourceId: () => controller.getActiveResourceId(),
        ...(controller.projectIdForResource ? { projectIdForResource: resource => controller.projectIdForResource!(resource) } : {}),
        ...(controller.resourceRoute ? {resourceRoute: resource => controller.resourceRoute!(resource)} : {}),
        ...(controller.restoreResource ? { restoreResource: (id: string, options?: WorkspaceOpenOptions) => options ? controller.restoreResource!(id, options) : controller.restoreResource!(id) } : {}),
        ...(controller.firstSidebarResource ? {firstSidebarResource: () => controller.firstSidebarResource!()} : {}),
        ...(controller.openInitialResource ? {openInitialResource: id => controller.openInitialResource!(id)} : {}),
        ...(controller.getNavigationScope ? { getNavigationScope: () => controller.getNavigationScope!() } : {}),
        ...(controller.restoreNavigationScope ? { restoreNavigationScope: (scope: string) => controller.restoreNavigationScope!(scope) } : {}),
        ...(controller.createResource ? { createResource: (options: Parameters<WorkspaceCreation['createResource']>[0]) => controller.createResource!(options) } : {}),
    } };
}

export function restoreWorkspaceResource(workspace: WorkspaceHandle, id: string, options?: WorkspaceOpenOptions): Promise<void> {
    if (workspace.restoreResource) return options ? workspace.restoreResource(id, options) : workspace.restoreResource(id);
    return options ? workspace.openResource(id, options) : workspace.openResource(id);
}

/** A restored route takes precedence over workspace and list defaults. */
export async function initialWorkspaceResource(workspace: WorkspaceHandle, requested: string | undefined): Promise<string | undefined> {
    if (requested || workspace.getActiveResourceId()) return requested;
    return workspace.firstSidebarResource?.();
}
