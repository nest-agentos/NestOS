import {FSError} from '@nestos/vfs-core';
import type {LocalApplicationServices, ManagementSessionOpenRequest, OpenedManagementSession, SessionOpenView, WorkbenchChatControls} from '@nestos/app-contracts/services';
import {prepareEditorPresentation} from './editor-presentation';
import {openSessionView} from './session-view';
import {sessionOpenMetrics} from './session-open-metrics';
import {ViewObservation} from './view-observation';

type SwitchSession = (request: ManagementSessionOpenRequest, previous?: SessionOpenView) => Promise<OpenedManagementSession>;

export function managementSessionViews(services: LocalApplicationServices, own: (view: SessionOpenView) => Promise<SessionOpenView>,
    chat: () => Pick<WorkbenchChatControls, 'sessionSkills'>) {
    let switching = false;
    const wrap = async (view: SessionOpenView, retain = own): Promise<SessionOpenView> => {
        const managed: SessionOpenView = await retain({...view, close: request => open(request, managed)});
        return managed;
    };
    const open: SwitchSession = async (request, previous) => {
        if (typeof request?.sessionId !== 'string' || !request.sessionId || request.sessionId.length > 256
            || typeof request.operationId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(request.operationId))
            throw new FSError('EINVAL', 'Invalid management Session switch');
        if (switching) throw new FSError('EBUSY', 'A management Session is already switching');
        switching = true;
        const measure = sessionOpenMetrics(request.sessionId, request.operationId);
        try {
            return await measure('management.switch', async () => {
                const next = await measure('management.prepare', () => openSessionView(services, request.sessionId, 'superadmin'));
                return finishSwitch(services, chat, await wrap(next), previous, measure);
            });
        } finally {switching = false;}
    };
    return {open, wrap};
}

async function finishSwitch(services: LocalApplicationServices, chat: () => Pick<WorkbenchChatControls, 'sessionSkills'>,
    view: SessionOpenView, previous: SessionOpenView | undefined, measure: ReturnType<typeof sessionOpenMetrics>): Promise<OpenedManagementSession> {
    let observation: ViewObservation | undefined;
    try {
        observation = new ViewObservation(services);
        const source = observation, sessionId = view.manifest.id;
        await measure('management.release', async () => previous?.dispose());
        const confirmations = measure('management.confirmations', async () => services.superadmin!.listConfirmations({sessionId, limit: 30}));
        const editor = measure('management.editor', async () => {
            const initial = await view.activate();
            return {...initial, ...await prepareEditorPresentation(services, source, chat(), initial, null, undefined, true)};
        });
        const [data, records] = await Promise.allSettled([editor, confirmations]);
        if (data.status === 'rejected') throw data.reason;
        return {view, initial: data.value, confirmations: records.status === 'fulfilled' ? records.value : undefined};
    } catch (error) {
        await measure('management.cleanup', () => view.dispose()).catch(() => {});
        throw error;
    } finally {await measure('management.observation-release', async () => observation?.dispose()).catch(() => {});}
}
