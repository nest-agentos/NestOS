import type { SessionOpenView, WorkbenchView } from '@nestos/app-contracts/services';
import { createSessionBrowser, type SessionBrowserDependencies } from '../session/session-browser';
import { SessionLifecycleService } from '@nestos/llm-session';
import { ProjectSearch } from '../projects/project-search';

/** Chat configuration is owned by the caller's view scope. Join all reads before releasing any resources. */
export async function prepareWorkbenchView(deps: SessionBrowserDependencies, preload: boolean, initialNavigation: boolean,
    prepareSession?: () => Promise<SessionOpenView | undefined>, prepareChat?: () => Promise<WorkbenchView['chat']>): Promise<WorkbenchView> {
    const [workspace, session, chat] = await Promise.allSettled([
        createWorkbenchView(deps, preload, initialNavigation), prepareSession?.(), prepareChat?.(),
    ]);
    if (workspace.status === 'rejected' || session.status === 'rejected' || chat.status === 'rejected') {
        await Promise.allSettled([
            workspace.status === 'fulfilled' ? workspace.value.browser.dispose() : undefined,
            session.status === 'fulfilled' ? session.value?.dispose() : undefined,
        ]);
        if (workspace.status === 'rejected') throw workspace.reason;
        if (session.status === 'rejected') throw session.reason;
        throw (chat as PromiseRejectedResult).reason;
    }
    return {...workspace.value, initialSession: session.value, chat: chat.value};
}

/** Assemble one workspace read model where the repository and file queries execute. */
export async function createWorkbenchView(deps: SessionBrowserDependencies, preload = false, initialNavigation = true): Promise<WorkbenchView> {
    const lifecycle = deps.lifecycle ?? new SessionLifecycleService({ repository: deps.repository, kernel: deps.kernel });
    const browser = await createSessionBrowser({ ...deps, lifecycle });
    try {
        const [directory, navigation] = await Promise.all([
            preload && initialNavigation ? Promise.all([browser.fs.driver.getNode('/'), browser.fs.driver.getChildren('/')]) : undefined,
            initialNavigation ? deps.projects?.navigation({ path: '/' }) : undefined]);
        return { browser, lifecycle, search: deps.projects ? new ProjectSearch(deps.projects, deps.repository) : undefined,
            navigation,
            directory: directory ? { revision: browser.fs.revision, node: directory[0], nodes: directory[1] } : undefined };
    } catch (error) { await browser.dispose(); throw error; }
}
