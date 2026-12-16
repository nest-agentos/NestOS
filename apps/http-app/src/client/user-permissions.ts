import {CELLS_IDENTITY_ENDPOINT, CELLS_PROJECT_ACCESS_ENDPOINT, PERSONAL_MODELS_ENDPOINT, GLOBAL_MODEL_BUDGETS_ENDPOINT, USER_MODULE_PERMISSIONS_ENDPOINT, USER_ACCOUNTS_ENDPOINT, AUTH_ACTIVITY_ENDPOINT, SERVER_CA_CERTIFICATE_ENDPOINT, USER_VMM_ENDPOINT, OWN_CELLS_PROJECTS_ENDPOINT, type CellsIdentityManagement} from '@nestos/app-contracts/user-permissions';
import {MCP_GRANTS_ENDPOINT, type CellsIdentityOverview, type ManagedCellsScope} from '@nestos/app-contracts/user-permissions';

export function cellsIdentities(fetcher: typeof fetch, manageAccounts = false, manageCells = manageAccounts): CellsIdentityManagement {
    const request = async <T>(url: string, options?: RequestInit): Promise<T> => {
        const response = await fetcher(url, {...options, redirect: 'error', cache: 'no-store'});
        const body = await response.json();
        if (!response.ok) throw Object.assign(new Error(body?.error?.message ?? 'Unable to access user permissions'), {
            code: body?.error?.code, requestId: response.headers.get('X-Request-ID'),
        });
        return body;
    };
    const overview: CellsIdentityManagement['overview'] = signal => request(CELLS_IDENTITY_ENDPOINT, {signal});
    const listAssignments: NonNullable<CellsIdentityManagement['listAssignments']> = (userId, serverId, signal) =>
        request(CELLS_PROJECT_ACCESS_ENDPOINT + '?' + new URLSearchParams({userId, serverId, view: 'assigned'}), {signal});
    const changeProject: NonNullable<CellsIdentityManagement['changeProject']> = change => request(CELLS_PROJECT_ACCESS_ENDPOINT, post(change));
    return {
        mcpGrants: {
            list: (operationId, signal) => request(MCP_GRANTS_ENDPOINT, {...post({action: 'list', operationId}), signal}),
            release: (input,signal) => request(MCP_GRANTS_ENDPOINT, {...post({...input,action:'release'}),signal}),
            bindProxy: (input, signal) => request(MCP_GRANTS_ENDPOINT, {...post({...input, action:'bindProxy'}), signal}),
            issue: (input, signal) => request(MCP_GRANTS_ENDPOINT, {...post({...input, action: 'issue'}), signal}),
            revoke: (id, operationId, signal) => request(MCP_GRANTS_ENDPOINT, {...post({action: 'revoke', id, operationId}), signal}),
        },
        accounts: manageAccounts ? {
            overview: signal => request(USER_ACCOUNTS_ENDPOINT, {signal}),
            change: command => request(USER_ACCOUNTS_ENDPOINT, post(command)),
            activity: ({userId, failuresOnly}, signal) => request(AUTH_ACTIVITY_ENDPOINT + '?' + new URLSearchParams({
                ...(userId ? {userId} : {}), ...(failuresOnly ? {failuresOnly: 'true'} : {}),
            }), {signal}),
            caCertificate: signal => request(SERVER_CA_CERTIFICATE_ENDPOINT, {signal}),
        } : undefined,
        vmms: manageAccounts ? {
            overview: signal => request(USER_VMM_ENDPOINT, {signal}),
            change: command => request(USER_VMM_ENDPOINT, post(command)),
            status: (operationId, signal) => request(USER_VMM_ENDPOINT + '?' + new URLSearchParams({operationId}), {signal}),
        } : undefined,
        ownProjects: manageCells ? undefined : {
            overview: signal => request(OWN_CELLS_PROJECTS_ENDPOINT, {signal}),
            mount: (serverProjectId, operationId) => request(OWN_CELLS_PROJECTS_ENDPOINT, post({action:'mount', serverProjectId, operationId})),
            prepare: operationId => request(OWN_CELLS_PROJECTS_ENDPOINT, post({action:'prepare', operationId})),
        },
        managedProjects: manageCells ? {
            scopes: async signal => managedScopes(await overview(signal)),
            projects: ({userId, serverId}, signal) => listAssignments(userId, serverId, signal),
            change: changeProject,
        } : undefined,
        modules: {
            overview: (userId, signal) => request(USER_MODULE_PERMISSIONS_ENDPOINT + (userId ? '?' + new URLSearchParams({userId}) : ''), {signal}),
            change: command => request(USER_MODULE_PERMISSIONS_ENDPOINT, post(command)),
        },
        modelBudgets: {
            summary: signal => request(GLOBAL_MODEL_BUDGETS_ENDPOINT + '?scope=summary', {signal}),
            usagePage: (userId, from, to, offset, signal) => request(GLOBAL_MODEL_BUDGETS_ENDPOINT + '?' +
                new URLSearchParams({scope: 'usage', userId, from, to, offset: String(offset)}), {signal}),
            current: signal => request(GLOBAL_MODEL_BUDGETS_ENDPOINT + '?scope=self', {signal}),
            overview: (userId, signal) => request(GLOBAL_MODEL_BUDGETS_ENDPOINT + (userId ? '?' + new URLSearchParams({userId}) : ''), {signal}),
            change: command => request(GLOBAL_MODEL_BUDGETS_ENDPOINT, post(command)),
        },
        personalModels: {
            overview: signal => request(PERSONAL_MODELS_ENDPOINT, {signal}),
            save: connection => request(PERSONAL_MODELS_ENDPOINT, post({action: 'save', connection})),
            remove: id => request(PERSONAL_MODELS_ENDPOINT, post({action: 'remove', id})),
        },
        overview,
        replace: change => request(CELLS_IDENTITY_ENDPOINT, post(change)),
        listProjects: (userId, serverId, signal) => request(CELLS_PROJECT_ACCESS_ENDPOINT + '?' + new URLSearchParams({userId, serverId}), {signal}),
        projectHarnessOptions: (userId, serverId, serverProjectId, signal) => request(CELLS_PROJECT_ACCESS_ENDPOINT + '?' + new URLSearchParams({userId, serverId, serverProjectId, view:'harnesses'}), {signal}),
        listAssignments,
        changeProject,
    };
}

function managedScopes(overview: CellsIdentityOverview): ManagedCellsScope[] {
    if (!overview.account.canConfigureCellsMounts) return [];
    const enrolled = new Set(overview.users), connections = new Map(overview.connections?.map(connection => [connection.id, connection.name]));
    return overview.nodes.flatMap(node => node.users.filter(user => user.userId !== overview.account.id && enrolled.has(user.userId))
        .map(user => ({userId: user.userId, serverId: node.serverId, serverName: connections.get(user.connectionId ?? '') ?? node.serverId})))
        .sort((a, b) => a.userId.localeCompare(b.userId) || a.serverName.localeCompare(b.serverName) || a.serverId.localeCompare(b.serverId));
}

function post(body: object): RequestInit {
    return {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)};
}
