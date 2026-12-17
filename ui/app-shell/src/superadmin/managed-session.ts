import {roomChainPath} from '@nestos/app-contracts';
import {SUPERADMIN_PROJECT_ID} from '@nestos/app-contracts/superadmin';
import {mountSessionRunCards} from '../rooms/session-cards';
import type {SessionPanelOptions} from './session-panels';
import {mountManagementConfirmations, type ManagementPanels} from './workbench-panels';

export function mountManagedSession(host: HTMLElement, options: SessionPanelOptions, management: ManagementPanels,
    actions: Parameters<typeof mountManagementConfirmations>[4]) {
    const {backend, sessionId, branch, isActive, report, openResource} = options;
    const dock = mountManagementConfirmations(host, {...management,
        reportDelivery: diagnostic => backend.reportClientDiagnostic?.(diagnostic)},
        sessionId, report, actions);
    const cards = backend.roomWorkflows && mountSessionRunCards(host, backend.roomWorkflows, {sessionId, branch},
        (run, id) => void openResource(roomChainPath(SUPERADMIN_PROJECT_ID, run, id)).catch(report), isActive);
    return () => {cards?.(); dock.close();};
}
