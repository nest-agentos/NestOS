import type {SuperadminOverviewRequest} from '@nestos/app-contracts/superadmin';

export function superadminOverviewRequest(resource?: string): SuperadminOverviewRequest {
    if (resource === 'resources' || resource === 'schedules') return {tab: resource, includeSessionList: false};
    return {tab: 'sessions', ...(resource && resource !== 'sessions' && resource.length <= 256 ? {sessionId: resource, includeSessionList: false} : {})};
}
