import {folderBrowserPath, chatReferences, parseSessionRoute, resolveBrowserTarget, ResourceCommand, type ChatMention} from '@nestos/app-contracts';
import {SUPERADMIN_PROJECT_ID, SUPERADMIN_PROJECT_PATH} from '@nestos/app-contracts/superadmin';
import {remoteSessionPath, workbenchHarnessTarget} from '@nestos/app-contracts/routing';
import type {ApplicationBackend, ProjectFolder} from '@nestos/app-contracts/services';
import {createModuleLogger, randomUUID, t, type NavigationRequest} from '@nestos/common';
import type {ICommandBus} from '@nestos/llm-session/contracts';
import {showConfirmDialog, Toast} from '@nestos/ui-common';
import type {EditorOptions} from '@nestos/ui-common-adapter';
import type {ConversationChoice} from './conversation-picker';
import {parseWorkspaceHash} from './workspace-hash';

const log = createModuleLogger('conversation-navigation');
type WorkspacePort = Pick<ApplicationBackend, 'superadmin' | 'readRecentProjectSessions'>;
interface Options {
    backend: WorkspacePort;
    projects(): Promise<ProjectFolder[]>;
    commands: ICommandBus;
    projectId(): string | undefined;
    navigate(request: NavigationRequest): Promise<void>;
    onAdminVisibility?(visible: boolean): void;
}

export function conversationNavigationCommand(text: string): {action: 'admin' | 'session'; query: string} | undefined {
    const input = text.trim();
    if (input === '/admin') return {action: 'admin', query: ''};
    const match = /^\/session(?:[ \t]+([^\r\n]+))?$/u.exec(input);
    return match ? {action: 'session', query: (match[1] ?? '').slice(0, 160)} : undefined;
}

export class ConversationNavigation {
    private lastAdminSession?: string;
    constructor(private readonly options: Options) {}

    rememberAdminSession(resource: string | null): void {
        if (resource && !['resources', 'schedules', 'sessions'].includes(resource) && isLocalConversation(resource)) {
            this.lastAdminSession = resource;
        }
    }

    get composer(): NonNullable<EditorOptions['composerNavigation']> {
        return {
            commands: [{name: 'session', description: t('conversationNavigation.choose')}, {name: 'admin', description: t('conversationNavigation.return')}],
            resolve: text => {
                const command = conversationNavigationCommand(text);
                if (!command) return;
                return (signal, consume) => command.action === 'admin' ? this.admin(signal, consume) : this.pick(signal, command.query, consume);
            },
        };
    }

    mountPicker(container: HTMLElement): () => void {
        const lifetime = new AbortController();
        const button = this.button(t('conversationNavigation.choose'), () => this.pick(lifetime.signal, ''));
        const back = this.button(t('conversationNavigation.return'), () => this.admin(lifetime.signal));
        const update = () => {back.hidden = !this.lastAdminSession || this.options.projectId() === SUPERADMIN_PROJECT_ID;};
        container.closest('details')?.addEventListener('toggle', update, {signal: lifetime.signal});
        update();
        container.append(button, back);
        return () => {lifetime.abort(); button.remove(); back.remove();};
    }

    async handoff(resource: string, signal: AbortSignal): Promise<void> {
        await this.observe('handoff', async stage => {
            stage('confirm');
            if (!await confirmHandoff('conversationNavigation.handoff', 'conversationNavigation.enter')) return;
            signal.throwIfAborted();
            stage('open');
            await this.open(resource);
        });
    }

    private async admin(signal: AbortSignal, consume?: () => void): Promise<void> {
        await this.observe('admin', async stage => {
            stage('authorize');
            const port = this.options.backend.superadmin;
            const allowed = (await port?.capabilities())?.canView ?? false;
            signal.throwIfAborted();
            this.options.onAdminVisibility?.(allowed);
            if (!allowed) throw new NavigationError('ADMIN_ACCESS_DENIED', t('conversationNavigation.adminDenied'));
            stage('resolve');
            const resourceId = this.lastAdminSession;
            const target = resourceId && await this.verifyAdminSession(resourceId);
            signal.throwIfAborted();
            consume?.();
            stage('open');
            await this.options.navigate({target: 'chat', resourceId: target || folderBrowserPath(SUPERADMIN_PROJECT_PATH)});
        });
    }

    private async verifyAdminSession(resource: string): Promise<string | undefined> {
        const identity = resolveBrowserTarget(parseSessionRoute(resource).path);
        if (identity.kind !== 'session') return;
        try {await this.options.backend.superadmin!.openSession(identity.sessionId); return resource;}
        catch (error) {
            const {code, remoteCode} = error as {code?: string; remoteCode?: string};
            if (code === 'ENOENT' || [code, remoteCode].includes('SUPERADMIN_SESSION_REQUIRED')) return;
            if (code === 'EACCES' || code === 'SUPERADMIN_ADMIN_REQUIRED' || code === 'SUPERADMIN_PERMISSION_DENIED') {
                this.options.onAdminVisibility?.(false);
                throw new NavigationError('ADMIN_ACCESS_DENIED', t('conversationNavigation.adminDenied'));
            }
            throw error;
        }
    }

    private async pick(signal: AbortSignal, query: string, consume?: () => void): Promise<void> {
        await this.observe('session-picker', async stage => {
            stage('projects');
            const projectId = this.options.projectId();
            const [projects, {showConversationPicker}] = await Promise.all([this.options.projects(), import('./conversation-picker')]);
            signal.throwIfAborted();
            stage('show');
            showConversationPicker({signal, projects, projectId, query, read: (project, value) => this.read(project, value),
                open: resource => this.observe('session', async setStage => {setStage('open'); signal.throwIfAborted(); await this.open(resource);})});
            consume?.();
        });
    }

    private async read(project: ProjectFolder, query: string): Promise<{choices: ConversationChoice[]; warning?: string}> {
        return this.observe('session-list', async stage => {
            if (query) {
                stage('search');
                const matches = await this.options.commands.execute<ChatMention[]>(ResourceCommand.SessionSearch,
                    {scope: {navigation: 'projects', projectId: project.project.id}, query});
                return {choices: matches.filter(item => !item.brief).flatMap(item => searchChoice(item, project))};
            }
            stage('recent');
            const result = await this.options.backend.readRecentProjectSessions?.([project.project.id]);
            const choices = result?.sessions.map(row => ({resource: row.path, title: row.title})) ?? [];
            const failure = result?.failures[0];
            return {choices, ...(failure && {warning: t('conversationNavigation.readPartial', {code: failure.code})})};
        });
    }

    private open(resource: string): Promise<void> {
        return this.options.navigate({target: 'chat', resourceId: resource, options: {newTab: true}});
    }

    private button(label: string, run: () => Promise<void>): HTMLButtonElement {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.onclick = () => {button.disabled = true; void run().catch(reportConversationNavigation).finally(() => {button.disabled = false;});};
        return button;
    }

    private async observe<T>(action: string, run: (stage: (stage: string) => void) => Promise<T>): Promise<T> {
        const operationId = randomUUID(), started = performance.now();
        let stage = 'start';
        try {
            const result = await run(value => {stage = value;});
            log.debug(action, {operationId, stage, result: 'success', durationMs: Math.round(performance.now() - started)});
            return result;
        } catch (error) {
            const code = errorCode(error);
            log.warn(action, {operationId, stage, result: 'failure', code, durationMs: Math.round(performance.now() - started)});
            if (error instanceof NavigationError || code === 'ABORTED') throw error;
            throw new NavigationError(code, t('conversationNavigation.failed', {code}));
        }
    }
}

export function conversationHandoffResource(url: string): string | undefined {
    if (!url.startsWith('#/workbench/') && !url.startsWith('#/superadmin/')) return;
    const {resource} = parseWorkspaceHash(url, '');
    if (!resource || workbenchHarnessTarget(resource)) return resource;
    try {
        const target = resolveBrowserTarget(parseSessionRoute(resource).path);
        if (target.kind === 'session' || target.kind === 'remote' && target.nativeSessionId) return resource;
    } catch { /* Ignore malformed links. */ }
}

function isLocalConversation(resource: string): boolean {
    try {return resolveBrowserTarget(parseSessionRoute(resource).path).kind === 'session';}
    catch {return false;}
}

function searchChoice(item: ChatMention, project: ProjectFolder): ConversationChoice[] {
    const [reference] = chatReferences(item.id);
    if (reference?.kind === 'session') return [{resource: reference.id, title: item.label}];
    if (reference?.kind !== 'native-session') return [];
    const [profile, session] = JSON.parse(reference.id) as [string, string];
    return [{resource: remoteSessionPath(project.path, profile, session), title: item.label}];
}

export function confirmHandoff(description: 'conversationNavigation.handoff' | 'conversationNavigation.decision',
    action: 'conversationNavigation.enter' | 'conversationNavigation.startDecision'): Promise<boolean> {
    return showConfirmDialog(t(description), {title: t(action), confirmText: t(action), cancelText: t('action.cancel'), closeLabel: t('action.close')});
}

export function reportConversationNavigation(error: unknown): void {
    if (errorCode(error) !== 'ABORTED') Toast.error(error instanceof Error ? error.message : t('conversationNavigation.failed', {code: errorCode(error)}));
}

class NavigationError extends Error {
    constructor(readonly code: string, message: string) {super(message);}
}

function errorCode(error: unknown): string {
    const problem = error as {code?: unknown; name?: unknown} | undefined;
    if (problem?.name === 'AbortError') return 'ABORTED';
    return typeof problem?.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/u.test(problem.code) ? problem.code : 'CONVERSATION_NAVIGATION_FAILED';
}
