import {AsyncLocalStorage} from 'node:async_hooks';
import {NodeWorkflowExternal} from './workflow-external';
import {WorkflowProjects} from '../storage/room-workflow-projects';
import {startCellsReconnect} from './cells-reconnect';
import {kanbanModulePermissions,kanbanSkillPermissions} from './kanban-module-permissions';
import {serviceControlModules} from './service-control-modules';
import {tracedCellsFetch} from '../logging/request-trace';
import {localServiceControl} from './service-control';
import {namedCleanup} from './host-cleanup';
import {NodeToolConnections} from './tool-connections';
import {ToolOAuthApplications} from './tool-oauth-applications';
import {canonical, within} from './paths';
import path from 'node:path';
import { createApplicationRuntime, type ApplicationRuntime, type ApplicationRuntimeOptions } from '@nestos/app-core';
import { createCellsDriver } from '@nestos/cells-driver';
import { guardHostStorage } from '../storage/host-storage';
import type { IStorageBackend } from '@nestos/vfs-core';
import type { AuditPort } from '../logging/audit-log';
import {superadminAuditWriter} from '../logging/superadmin-audit';
import { openHostRuntime, closeHostResources } from './host-runtime';
import { createStandardNodeTools, loadNodeToolModules, mergeNodePackageTools } from './tool-modules';
import {NodeToolPackages, type NodeToolPackageOptions} from './tool-packages';
import {BUILTIN_TOOLS} from '@nestos/tools';

export interface NodeApplicationOptions {
    strictPathChecks?: boolean;
    oauthApplicationsDirectory?: string;
    authorizationRedirectUri?: string;
    toolPackages?: NodeToolPackageOptions;
    createFs?: () => import('@nestos/vfsdriver-local').IFsOps;
    root: string; sidecar: string; authDir: string; auditFile: string;
    runtime?: Omit<ApplicationRuntimeOptions, 'backend' | 'providerAuthorization'>;
}
export interface NodeApplicationHost {runtime: ApplicationRuntime; audit: AuditPort; close(): Promise<void>}
/** Node capabilities are shared by local CLI and HTTP; application policy stays in app-core. */
export async function openNodeApplication(options: NodeApplicationOptions): Promise<NodeApplicationHost> {
    const resources = await openHostRuntime(options);
    resources.audit.write({event: 'storage.path-policy', operation: 'storage.configure', stage: 'path-policy', result: 'success', strictPathChecks: options.strictPathChecks ?? true, durationMs: 0});
    const workflows=new WorkflowProjects(options.authDir);
    let connections: NodeToolConnections | undefined;
    try {
        const applicationDirectory = await canonical(path.resolve(options.oauthApplicationsDirectory ?? path.join(options.authDir, 'tool-oauth-applications')));
        if (within(resources.root, applicationDirectory)) throw new Error('OAuth application credentials must remain outside the VFS data root');
        connections = new NodeToolConnections(path.join(options.authDir, 'tool-connections'), {redirectUri: options.authorizationRedirectUri,
            applications: new ToolOAuthApplications(applicationDirectory),
            manageApplications: options.runtime?.configurationReadonly !== true});
        const ownedConnections = connections;
        const management = options.runtime?.superadminHost;
        const superadminHost = management && {...management, recordAudit: management.recordAudit ?? superadminAuditWriter(resources.audit, management.actorId)};
        const runtime = await createNodeRuntime(resources.backend, resources.root, {...options.runtime, workflowRepository:workflows.open,workflowExternal:options.runtime?.workflowExternal ?? new NodeWorkflowExternal(JSON.parse(process.env.NESTOS_WORKFLOW_EXTERNAL_BINDINGS ?? '[]')), superadminHost, providerAuthorization: resources.authorization, toolConnections: connections}, {preferencesFile: path.join(options.authDir, 'tool-preferences', 'preferences.json'), ...options.toolPackages}, options.strictPathChecks ?? true, resources.audit);
        let closing: Promise<void> | undefined;
        return {runtime, audit: resources.audit, close: () => closing ??= closeHostResources([namedCleanup('resources.close', resources.close), namedCleanup('workflows.close', () => workflows.close()), namedCleanup('connections.close', () => ownedConnections.close()), namedCleanup('application.dispose', () => runtime.dispose())])};
    } catch (error) { await workflows.close(); await connections?.close(); await resources.close(); throw error; }
}

/** Backend ownership remains with the resource host; this factory never closes borrowed storage. */
export async function createNodeRuntime(source: IStorageBackend, root?: string, options: Omit<ApplicationRuntimeOptions, 'backend'> = {}, toolPackages?: NodeToolPackageOptions, strictPathChecks = true, traceAudit?: AuditPort) {
    const backend = root ? guardHostStorage(source, root, strictPathChecks) : source;
    const borrowed = new Proxy(backend, {get(target, key) {
        if (key === 'close') return async () => {};
        const value = Reflect.get(target, key, target); return typeof value === 'function' ? value.bind(target) : value;
    }});
    const packages = new NodeToolPackages({...toolPackages, connections: options.toolConnections});
    try {
        await packages.initialize();
        const additionalTools = mergeNodePackageTools(packages.userTools([...createStandardNodeTools(), ...await loadNodeToolModules(undefined, options.toolConnections),
            ...options.kernelPlatform?.additionalTools ?? []]), packages.initialTools(), BUILTIN_TOOLS);
        const runtime = await createApplicationRuntime({kanbanReadContext:new AsyncLocalStorage<object>(),remoteSourceProvider: createCellsDriver(undefined, tracedCellsFetch(undefined,event=>traceAudit?.write(event))), ownerKind:'cli',runningVersion:process.env.NESTOS_HTTPD_VERSION,...options,serviceControl:options.configurationReadonly?undefined:options.serviceControl??serviceControlModules(localServiceControl()),backend: borrowed,
            kanbanModulePermissions: options.kanbanModulePermissions??(options.configurationReadonly?undefined:kanbanModulePermissions(process.env.NESTOS_KANBAN_MODULE_PERMISSIONS)),
            kanbanSkillPermissions: options.kanbanSkillPermissions??(options.configurationReadonly?undefined:kanbanSkillPermissions(process.env.NESTOS_KANBAN_SKILL_PERMISSIONS)),
            toolDependencies: options.toolDependencies ?? packages,
            kernelPlatform: { ...options.kernelPlatform, additionalTools, configure: async (kernel, services) => {
                await packages.bind(kernel); await options.kernelPlatform?.configure?.(kernel, services);
            } } });
        const remote = runtime.projects.remoteMounts;
        const stopReconnect = options.ownerKind === 'httpd' && remote ? startCellsReconnect(remote) : undefined;
        const quiesce = runtime.quiesce.bind(runtime), dispose = runtime.dispose.bind(runtime);
        runtime.quiesce = async () => { await stopReconnect?.(); await quiesce(); };
        runtime.dispose = async () => {
            try { await stopReconnect?.(); await dispose(); }
            finally { await packages.close(); }
        };
        return runtime;
    } catch (error) {await packages.close(); throw error;}
}
