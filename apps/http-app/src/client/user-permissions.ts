import {CELLS_IDENTITY_ENDPOINT, CELLS_PROJECT_ACCESS_ENDPOINT, PERSONAL_MODELS_ENDPOINT, GLOBAL_MODEL_BUDGETS_ENDPOINT, USER_MODULE_PERMISSIONS_ENDPOINT, USER_ACCOUNTS_ENDPOINT, AUTH_ACTIVITY_ENDPOINT, SERVER_CA_CERTIFICATE_ENDPOINT, USER_VMM_ENDPOINT, OWN_CELLS_PROJECTS_ENDPOINT, type CellsIdentityManagement} from '@nestos/app-contracts/user-permissions';

export function cellsIdentities(fetcher: typeof fetch, manageAccounts = false): CellsIdentityManagement {
    const request = async <T>(url: string, options?: RequestInit): Promise<T> => {
        const response = await fetcher(url, {...options, redirect: 'error', cache: 'no-store'});
        const body = await response.json();
        if (!response.ok) throw Object.assign(new Error(body?.error?.message ?? 'Unable to access user permissions'), {code: body?.error?.code});
        return body;
    };
    return {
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
        ownProjects: manageAccounts ? undefined : {
            overview: signal => request(OWN_CELLS_PROJECTS_ENDPOINT, {signal}),
            mount: (serverProjectId, operationId) => request(OWN_CELLS_PROJECTS_ENDPOINT, post({action:'mount', serverProjectId, operationId})),
            prepare: operationId => request(OWN_CELLS_PROJECTS_ENDPOINT, post({action:'prepare', operationId})),
        },
        modules: {
            overview: (userId, signal) => request(USER_MODULE_PERMISSIONS_ENDPOINT + (userId ? '?' + new URLSearchParams({userId}) : ''), {signal}),
            change: command => request(USER_MODULE_PERMISSIONS_ENDPOINT, post(command)),
        },
        modelBudgets: {
            overview: (userId, signal) => request(GLOBAL_MODEL_BUDGETS_ENDPOINT + (userId ? '?' + new URLSearchParams({userId}) : ''), {signal}),
            change: command => request(GLOBAL_MODEL_BUDGETS_ENDPOINT, post(command)),
        },
        personalModels: {
            overview: signal => request(PERSONAL_MODELS_ENDPOINT, {signal}),
            save: connection => request(PERSONAL_MODELS_ENDPOINT, post({action: 'save', connection})),
            remove: id => request(PERSONAL_MODELS_ENDPOINT, post({action: 'remove', id})),
        },
        overview: signal => request(CELLS_IDENTITY_ENDPOINT, {signal}),
        replace: change => request(CELLS_IDENTITY_ENDPOINT, post(change)),
        listProjects: (userId, serverId, signal) => request(CELLS_PROJECT_ACCESS_ENDPOINT + '?' + new URLSearchParams({userId, serverId}), {signal}),
        projectHarnessOptions: (userId, serverId, serverProjectId, signal) => request(CELLS_PROJECT_ACCESS_ENDPOINT + '?' + new URLSearchParams({userId, serverId, serverProjectId, view:'harnesses'}), {signal}),
        listAssignments: (userId, serverId, signal) => request(CELLS_PROJECT_ACCESS_ENDPOINT + '?' + new URLSearchParams({userId, serverId, view: 'assigned'}), {signal}),
        changeProject: change => request(CELLS_PROJECT_ACCESS_ENDPOINT, post(change)),
    };
}

function post(body: object): RequestInit {
    return {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)};
}
