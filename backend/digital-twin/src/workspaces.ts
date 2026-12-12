import type {DigitalTwinService} from './service';
import {isTwinAnalysisSession} from './scanner-authority';

/** Reserved extraction IDs must resolve a durable job before any effect can use the workspace. */
export async function resolveTwinExecution<Service extends DigitalTwinService>(services: readonly Service[], sessionId: string): Promise<Service | undefined> {
    for (const twin of services) if (await twin.ownsExecution(sessionId)) return twin;
    if (isTwinAnalysisSession(sessionId)) throw new Error('TWIN_ANALYSIS_PERMISSION_DENIED');
    return services[0];
}

/** Returns separately bound handles. There is no process-wide selected workspace. */
export function bindTwinWorkspaces<Service extends DigitalTwinService>(services: Service[]): void {
    const catalog = {
        async list() {
            const views = await Promise.all(services.map(async service => {
                try {return await service.workspaceView();} catch {return null;}
            }));
            return views.filter((view): view is NonNullable<typeof view> => view !== null);
        },
        async open(id: string) {
            for (const service of services) {
                let view;
                try {view = await service.workspaceView();} catch {continue;}
                if (view.id === id) return service;
            }
            throw new Error('TWIN_WORKSPACE_ACCESS_DENIED');
        },
    };
    services.forEach(service => service.setWorkspaceCatalog(catalog));
}
