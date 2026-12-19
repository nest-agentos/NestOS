import {showAuditNavigation} from './audit-navigation';
import {workspaceHash} from '@nestos/app-contracts/routing';
import '../styles/workspace.css';
import {ACTION_ICONS, t} from '@nestos/common';
import {renderEntertainmentNavigation} from '@nestos/entertainment-ui';
import type {ApplicationBackend, ApplicationClient, ApplicationEvents, StartupReadResult} from '@nestos/app-contracts/services';
import {applyInterfaceLanguage} from '../configuration/interface-language';
import {afterPaint} from '../lifecycle/after-paint';
import {ShellApplicationEvents} from '../lifecycle/application-events';
import {UI_LOCALE_DOCUMENT} from '../persistence/documents';
import {VfsJsonStore} from '../persistence/vfs-json-store';
import {themeService} from '../ThemeService';
import {installMobileNavigation} from './mobile-navigation';
import {installMobileShellState} from './mobile-shell-state';
import {installMobileViewport} from './mobile-viewport';
import {installAssistantMenu} from './assistant-menu';

export interface HttpPageOptions {
    startup: StartupReadResult;
    adminAudit?: boolean;
    events: ApplicationEvents;
    documents: Pick<ApplicationBackend, 'readUiDocuments' | 'writeUiDocuments'>;
    readAssistant?: import('../types').AppOptions['readAssistant'];
    assistantOverview: NonNullable<ApplicationBackend['assistantOverview']>;
    actions(): Promise<ApplicationClient>;
    navigate(hash: string): void;
}

export async function prepareHttpPage(options: HttpPageOptions) {
    const documents = new VfsJsonStore(options.documents), initial = options.startup.documents?.value;
    if (initial) documents.seed(initial);
    await Promise.all([applyInterfaceLanguage(initial?.[UI_LOCALE_DOCUMENT]), themeService.init(documents)]);
    installMobileNavigation();
    const hideAudit = showAuditNavigation(options.adminAudit === true);
    for (const [target, icon] of Object.entries({kanban: ACTION_ICONS.kanbanView, calendar: ACTION_ICONS.calendarView, superadmin: ACTION_ICONS.superadminView}))
        document.querySelectorAll<HTMLElement>(`[data-${target}-icon]`).forEach(node => {node.innerHTML = icon;});
    renderEntertainmentNavigation(document, {title: t('application.entertainment'), icon: ACTION_ICONS.entertainmentView});
    const viewport = installMobileViewport(), shell = installMobileShellState();
    return {documents, close: () => {hideAudit(); viewport(); shell(); themeService.destroy();}};
}

export function activateHttpPage(workspace: HTMLElement): void {
    document.querySelectorAll('.workspace-view').forEach(node => node.classList.toggle('active', node === workspace));
    document.querySelectorAll<HTMLElement>('.app-nav-btn').forEach(button => button.classList.toggle('active', button.dataset.target === workspace.id));
    workspace.inert = false;
}

export function httpPageHash(target: string, resourceId?: string): string {
    return workspaceHash(target === 'chat' ? 'workbench' : target, resourceId);
}

export function observeHttpPage(options: HttpPageOptions, documents: VfsJsonStore,
    current: Parameters<typeof installAssistantMenu>[0]['current'], invalidate: ConstructorParameters<typeof ShellApplicationEvents>[1]) {
    const abort = new AbortController(), signal = abort.signal;
    const feed = new ShellApplicationEvents(options.events, invalidate, () => !document.hidden);
    const close = installAssistantMenu({services: async () => (await options.actions()).services, documents, signal, events: feed,
        readAssistant: options.readAssistant,
        backend: {assistantOverview: options.assistantOverview, events: options.events},
        notificationBadge: {unread: options.startup.unreadNotifications?.value, subscribe: listener => feed.subscribeNotificationCount(listener)},
        current, navigate: async ({target, resourceId}) => options.navigate(httpPageHash(target, resourceId)),
        home: async () => options.navigate('#/start'),
    });
    const {eventBaseline, unreadNotifications} = options.startup;
    const baseline = feed.prepare(true, eventBaseline?.value, unreadNotifications?.value);
    const cancel = afterPaint(() => {void baseline.then(() => feed.start());});
    document.addEventListener('visibilitychange', () => {if (!document.hidden) void feed.refresh();}, {signal});
    return {signal, close: () => {cancel(); abort.abort(); feed.close(); close();}};
}
