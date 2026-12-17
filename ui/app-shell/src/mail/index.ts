import '@nestos/mail/ui.css';
import {mailDownloadId} from './download';
import {MailWorkbench} from '@nestos/mail/ui';
import type {MailClient, MailPage, MailThreadPage} from '@nestos/mail/contracts';
import {ACTION_ICONS, CHAT_ICONS, createModuleLogger, getLocale, randomUUID, t} from '@nestos/common';
import {createWorkspaceModule} from '../workspaces/module';
import {createPagination, Sidebar, VFS_DOM_EVENTS} from '@nestos/vfs-ui';
import {createMailThreadList} from './thread-list';
import {nestOSVFSPresentation} from '../browser/vfs-presentation';
import {NavigationFilters} from '../workbench/navigation-filters';
const log = createModuleLogger('mail');
export {MailWorkbench} from '@nestos/mail/ui';
interface Options {openDownloadRun?: import('@nestos/mail/ui').MailUIOptions['openDownloadRun']; downloadFromUrl?: import('@nestos/mail/ui').MailUIOptions['downloadFromUrl']; client: MailClient; sidebar: HTMLElement; editor: HTMLElement; selected(path: string): void; scanners(): Promise<void>; onContentSelection?: import('@nestos/mail/ui').MailUIOptions['onContentSelection']; mountTitleBar?: import('@nestos/mail/ui').MailUIOptions['mountTitleBar']}

/** The first list has already been read. Acquire the mail view only for later operations. */
export function mailStartupClient(open: () => Promise<MailClient>, first?: MailPage, preview?: MailThreadPage,
    failure?: {id: string; code: string}): MailClient {
    let seed: MailPage | undefined = first, pending: Promise<MailClient> | undefined, closed = false;
    const view = () => {
        if (closed) return Promise.reject(new DOMException('Mail view closed', 'AbortError'));
        return pending ??= open().catch(error => {pending = undefined; throw error;});
    };
    return {
        queryMail: async query => {
            const initial = seed; seed = undefined;
            return initial && query?.page === 1 && Object.keys(query).length === 1
                ? initial : (await view()).queryMail(query);
        },
        readThread: async query => {
            const initial = preview; preview = undefined;
            if (failure?.id === query.id) {
                const code = failure.code; failure = undefined;
                throw Object.assign(new Error('Mail thread read failed'), {code});
            }
            return initial?.id === query.id && Object.keys(query).length === 1 ? initial : (await view()).readThread(query);
        },
        confirmThreadRead: async confirmation => (await view()).confirmThreadRead(confirmation),
        async setThreadsRead(input) {
            const client = await view();
            if (!client.setThreadsRead) throw Object.assign(new Error('Mail batch read unavailable'), {code: 'ECAPABILITY'});
            return client.setThreadsRead(input);
        },
        async setThreadsArchived(input) {
            const client = await view();
            if (!client.setThreadsArchived) throw Object.assign(new Error('Mail archive unavailable'), {code: 'ECAPABILITY'});
            return client.setThreadsArchived(input);
        },
        async setThreadsPinned(input) {
            const client = await view();
            if (!client.setThreadsPinned) throw Object.assign(new Error('Mail pin unavailable'), {code: 'ECAPABILITY'});
            return client.setThreadsPinned(input);
        },
        async moveThreadsToFolder(input) {
            const client = await view();
            if (!client.moveThreadsToFolder) throw Object.assign(new Error('Mail move unavailable'), {code: 'ECAPABILITY'});
            return client.moveThreadsToFolder(input);
        },
        async createFolder(input) {
            const client = await view();
            if (!client.createFolder) throw Object.assign(new Error('Mail folder unavailable'), {code: 'ECAPABILITY'});
            return client.createFolder(input);
        },
        async deleteFolder(input) {
            const client = await view();
            if (!client.deleteFolder) throw Object.assign(new Error('Mail folder unavailable'), {code: 'ECAPABILITY'});
            return client.deleteFolder(input);
        },
        async deleteThreads(input) {
            const client = await view();
            if (!client.deleteThreads) throw Object.assign(new Error('Mail delete unavailable'), {code: 'ECAPABILITY'});
            return client.deleteThreads(input);
        },
        async listSourceConfigs() {
            const client = await view();
            if (!client.listSourceConfigs) throw Object.assign(new Error('Mail source config unavailable'), {code: 'ECAPABILITY'});
            return client.listSourceConfigs();
        },
        async saveSourceConfig(input) {
            const client = await view();
            if (!client.saveSourceConfig) throw Object.assign(new Error('Mail source config unavailable'), {code: 'ECAPABILITY'});
            return client.saveSourceConfig(input);
        },
        async deleteSourceConfig(input) {
            const client = await view();
            if (!client.deleteSourceConfig) throw Object.assign(new Error('Mail source config unavailable'), {code: 'ECAPABILITY'});
            return client.deleteSourceConfig(input);
        },
        async requestMessageRefresh(request) {
            const client = await view();
            if (!client.requestMessageRefresh) throw Object.assign(new Error('Mail refresh unavailable'), {code: 'ECAPABILITY'});
            await client.requestMessageRefresh(request);
        },
        refreshMail: async () => (await view()).refreshMail(),
        async dispose() {closed = true; seed = undefined; preview = undefined; failure = undefined; await pending?.then(client => client.dispose(), () => {});},
    };
}
export function createMailModule(options: Options) {
    const workbench = new MailWorkbench({...options, downloadId: mailDownloadId, createThreadList: createMailThreadList, createPager: createPagination,
        createFilterPanel: label => new NavigationFilters(label, {iconOnly: true}),
        mountSidebar: (container, parts) => {
            const sidebar = new Sidebar({container, title: parts.title, presentation: nestOSVFSPresentation,
                mountActions: host => {host.append(...parts.actions); return undefined;}});
            sidebar.navigation.append(parts.navigation);
            return () => sidebar.destroy();
        }, presentation: {
        locale: getLocale(), text: key => t(('mail.' + key) as Parameters<typeof t>[0]), createOperationId: randomUUID,
        icons: {refresh: ACTION_ICONS.refreshView, settings: ACTION_ICONS.settings, filter: ACTION_ICONS.filter, fold: CHAT_ICONS.chevron, unfold: CHAT_ICONS.chevron, copy: CHAT_ICONS.copy},
        diagnostic: record => {if (record.result === 'failure') log.warn(record.operation, record); else log.info(record.operation, record);},
    }, selected: id => {options.selected(id); options.sidebar.dispatchEvent(new CustomEvent(VFS_DOM_EVENTS.resourceActivated, {bubbles: true}));}});
    return {...createWorkspaceModule(workbench), mail: workbench};
}
