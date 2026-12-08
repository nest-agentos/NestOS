import type { ProjectService } from '@nestos/app-contracts/services';
import {FSError, type IFileSystem} from '@nestos/vfs-core';
import type { Kernel } from '@nestos/durable-kernel';
import type { SessionRepository } from '@nestos/llm-session';
import type { ConnectionMeta, LLMProvider } from '@nestos/driver-llm/contracts';
import { sha256HexSync } from '@nestos/llm-context';
import { SessionLifecycleService } from '../session/session-lifecycle';
import { DigitalTwinService, type TwinWorkspaceBinding } from './service';
import { NestosTwinSourceReader } from './source-reader';
import { KernelTwinExtractor } from './extraction';

interface Models { getConnection(id: string): Promise<ConnectionMeta | undefined>; getProvider(id: string): LLMProvider | undefined; getDefaultConnection?(): Promise<ConnectionMeta | null>; }
/** The model destination binding excludes mutable accounting and all credentials. */
export function createNativeDigitalTwin(fs: IFileSystem, repository: SessionRepository, kernel: Kernel, models: Models, hostKind = 'local', projects?: ProjectService, workspace?: TwinWorkspaceBinding): DigitalTwinService {
    return new DigitalTwinService({ fs, workspace, scanHost: { kind: hostKind }, defaultConnection: async () => (await models.getDefaultConnection?.())?.id ?? '', reader: new NestosTwinSourceReader(fs, repository, projects, workspace?.readManagedArtifact), extractor: new KernelTwinExtractor(kernel),
        openCollectionProject: projects ? async id => {
            const project = await projects.get(id), source = await projects.openFiles(project.path);
            return {...source, authorize: async () => {
                const current = await projects.get(id);
                if (current.path !== project.path || projects.workspaceAccess(current) !== 'rw'
                    || (await source.fs.capabilitiesAt('/')).readonly) throw new Error('TWIN_COLLECTION_PROJECT_READ_ONLY');
            }};
        } : undefined,
        executionExists: async (sessionId, taskId) => {
            const task = await kernel.task(sessionId, taskId);
            return task.id === taskId && task.sessionId === sessionId;
        },
        collectionSessionExists: async sessionId => {
            try {return (await repository.getManifest(sessionId)).navigationHidden === true;}
            catch (error) {if (error instanceof FSError && error.code === 'ENOENT') return false; throw error;}
        },
        deleteSession: id => new SessionLifecycleService({ repository, kernel }).deleteSession(id),
        connectionFingerprint: async id => {
            const connection = await models.getConnection(id);
            if (!connection?.enabled) throw new Error('TWIN_CONNECTION_UNAVAILABLE');
            const provider = models.getProvider(connection.providerId);
            if (!provider) throw new Error('TWIN_CONNECTION_UNAVAILABLE');
            return sha256HexSync(JSON.stringify({ connection: { id: connection.id, providerId: connection.providerId,
                model: connection.model, tiers: connection.tiers, protocol: connection.protocol },
                provider: { id: provider.id, implementation: provider.implementation, baseURL: provider.baseURL,
                    defaultProtocol: provider.defaultProtocol, defaultPath: provider.defaultPath, chatPath: provider.chatPath,
                    anthropicPath: provider.anthropicPath, responsesPath: provider.responsesPath, geminiPath: provider.geminiPath } }));
        } });
}
