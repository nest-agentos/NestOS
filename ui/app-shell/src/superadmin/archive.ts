import {randomUUID, t} from '@nestos/common';
import type {SuperadminPort} from '@nestos/app-contracts/superadmin';

export async function setManagementArchive(port: SuperadminPort, sessionId: string, archived: boolean, operationId = randomUUID()): Promise<void> {
    const outcome = await port.setSessionsArchived({operationId, sessionIds: [sessionId], archived});
    const failed = outcome.items.filter(item => item.status === 'failed');
    if (!outcome.items.length || failed.length) {
        const code = failed[0]?.code ?? 'UNKNOWN';
        throw Object.assign(new Error(t('superadmin.session.archivePartial', {count: outcome.items.length - failed.length, details: code})), {code});
    }
}
