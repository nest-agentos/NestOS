import type {HarnessClient, ProjectClient, RemoteProject} from '@nestos/cells-driver';
import {FSError} from '@nestos/vfs-core';
import type {ProjectRemoteMount} from '@nestos/app-core';

const projectReads = new Set(['read', 'readForHarness']);
const conversationCalls = new Set(['clientState', 'registerSession', 'recoverSession', 'queueSession']);
const profileFree = new Set(['close', 'subscribeDirectory', 'subscribeDirectoryPath', 'directorySnapshot']);
const modelActions = new Set(['create', 'resume', 'fork', 'turn', 'steer', 'respond', 'command']);
type HarnessAdmission = (profileId: string) => void;

export function restrictProjectClient(client: ProjectClient, mount: ProjectRemoteMount, admit?: HarnessAdmission): ProjectClient {
    const profiles = new Set(mount.harnessProfileIds);
    const scope = (value: unknown) => {
        const reference = value as Partial<RemoteProject> | null;
        if (reference?.id !== mount.serverProjectId || reference?.revision !== mount.serverProjectRevision)
            throw new FSError('EACCES', 'Cells session request is outside the assigned project');
    };
    return new Proxy(client, {get(target, key: keyof ProjectClient) {
        if (key === 'close') return target.close.bind(target);
        const value = Reflect.get(target, key);
        if (typeof value !== 'function') return undefined;
        if (projectReads.has(key)) return async (id: string, options: unknown) => {
            if (id !== mount.serverProjectId) throw new FSError('EACCES', 'Cells project changed');
            const project = await Reflect.apply(value, target, [id, options]) as RemoteProject;
            verifyManagedHarnessProject(project, mount);
            return project;
        };
        if (key === 'harness') return (project: RemoteProject) => {
            scope(project);
            return restrictHarness(target.harness(project, {readOnly: mount.access === 'ro'}), profiles, project.id, admit);
        };
        if (key === 'draft' || conversationCalls.has(key)) return (project: RemoteProject, input: object, options: unknown) => {
            scope(project);
            const profile = assertConversationProfile(profiles, key, input);
            if (profile && mayStartModelWork(key, input)) admit?.(profile);
            return Reflect.apply(value, target, [project, input, options]);
        };
        return undefined;
    }});
}

export function verifyManagedHarnessProject(project: RemoteProject, mount: ProjectRemoteMount): void {
    if (project.id !== mount.serverProjectId || project.revision !== mount.serverProjectRevision
        || project.authorization?.principalId !== mount.authorization?.principalId
        || project.authorization?.revision !== mount.authorization?.revision
        || !project.capabilities?.sessionControl || project.access !== 'rw')
        throw new FSError('EACCES', 'Cells project session authorization changed');
}

function restrictHarness(client: HarnessClient, profiles: ReadonlySet<string>, projectId: string, admit?: HarnessAdmission): HarnessClient {
    return new Proxy(client, {get(target, key: keyof HarnessClient) {
        const value = Reflect.get(target, key);
        if (typeof value !== 'function') return value;
        if (key === 'profiles') return async (...args: Parameters<HarnessClient['profiles']>) => {
            const result = await target.profiles(...args);
            return {...result, profiles: result.profiles.filter(profile => profiles.has(profile.id))};
        };
        if (profileFree.has(key)) return value.bind(target);
        return (profile: unknown, ...args: unknown[]) => {
            requireProfile(profiles, profile);
            if (key === 'create' && args[0] !== projectId) throw new FSError('EACCES', 'Cells workspace is not assigned');
            if (modelActions.has(key)) admit?.(profile);
            return Reflect.apply(value, target, [profile, ...args]);
        };
    }});
}

function assertConversationProfile(profiles: ReadonlySet<string>, method: keyof ProjectClient, input: object): string | undefined {
    const value = input as {action?: string; profileId?: string; target?: {profileId?: string}};
    const profile = value.profileId ?? value.target?.profileId;
    if (value.target) requireProfile(profiles, value.target.profileId);
    if (value.profileId !== undefined || method === 'registerSession' || method === 'recoverSession' || method === 'queueSession'
        || ['submit', 'submission', 'resolve'].includes(value.action ?? ''))
        requireProfile(profiles, profile);
    return profile;
}

function mayStartModelWork(method: keyof ProjectClient, input: object): boolean {
    const {action, edit} = input as {action?: string; edit?: {action?: string}};
    if (method === 'draft') return action === 'submit';
    if (method === 'recoverSession') return action === 'recover';
    return method === 'queueSession' && (action === 'enqueue'
        || (action === 'edit' && ['resume', 'retry', 'recover'].includes(edit?.action ?? '')));
}

function requireProfile(profiles: ReadonlySet<string>, profile: unknown): asserts profile is string {
    if (typeof profile !== 'string' || !profiles.has(profile))
        throw new FSError('EACCES', 'This Harness profile is not assigned to the user');
}
