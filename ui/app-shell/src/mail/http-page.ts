import '@nestos/mail/ui.css';
import '@nestos/vfs-ui/style.css';
import {t} from '@nestos/common';
import type {MailClient} from '@nestos/mail/contracts';
import type {MailUIOptions} from '@nestos/mail/ui';
import {workspaceConsumesEvent} from '../lifecycle/application-events';
import {activateHttpPage, httpPageHash, observeHttpPage, prepareHttpPage, type HttpPageOptions} from '../navigation/http-page-chrome';
import {setupMobileWorkspaceView} from '../navigation/mobile-workspace-view';
import {observeNavigationVisibility} from '../navigation/navigation-visibility';
import {writePageHistory} from '../navigation/page-history';
import {parseWorkspaceHash} from '../navigation/workspace-hash';
import {mountContentTitleBar} from '../workbench/content-titlebar';
import {mountWorkspaceLayout} from '../workspaces/layout';
import {createMailModule, mailStartupClient} from './index';
import {mailDownloader} from './download';

export {preloadMailThreadReader} from '@nestos/mail/ui';

interface Options extends HttpPageOptions {
    client: MailClient;
    onContentSelection: NonNullable<MailUIOptions['onContentSelection']>;
}

export async function mountHttpMail(options: Options, resource?: string) {
    const inbox = options.startup.inbox?.value;
    if (options.startup.request.inbox && !inbox) {
        const code = options.startup.inbox?.code ?? 'MAIL_READ_FAILED';
        throw Object.assign(new Error(t('mail.failed') + ' · ' + code), {code});
    }
    const chrome = await prepareHttpPage(options);
    const workspace = document.getElementById('email-workspace');
    if (!workspace) throw new Error('Mail workspace is missing');
    activateHttpPage(workspace);
    const preview = options.startup.inboxThread?.value;
    const detail = resource && resource !== '/' ? resource : preview?.id;
    const {layout, sidebar, editor} = mountWorkspaceLayout(workspace, !!detail);
    let opening = true;
    const selected = (id: string) => {layout.dataset.mobileView = 'detail'; if (!opening) historyEntry(id, 'push');};
    const code = options.startup.inboxThread?.code;
    const module = createMailModule({client: mailStartupClient(async () => options.client, inbox, preview, detail && code ? {id: detail, code} : undefined),
        sidebar, editor, selected, onContentSelection: options.onContentSelection,
        downloadFromUrl: mailDownloader(async () => (await options.actions()).services.digitalTwin),
        openDownloadRun: id => {void options.navigate(httpPageHash('twin', id ? '/runs/' + encodeURIComponent(id) : '/sources/runs'));},
        scanners: async () => options.navigate('#/twin/%2Fsources'),
        mountTitleBar: (container, parts) => mountContentTitleBar(container, parts, () => () => {}).destroy});
    const mail = module.mail;
    if (!options.startup.request.inbox) mail.setNavigationVisible(false);
    const mobileView = setupMobileWorkspaceView(layout, sidebar, editor, !!detail, () => !!mail.getActiveResourceId());
    await mail.start();
    if (detail) await mail.openInitialResource(detail);
    historyEntry(detail ?? null, 'replace'); opening = false;
    delete layout.dataset.workspaceOpening;
    const observation = observeHttpPage(options, chrome.documents,
        () => ({workspace: 'emails', resource: mail.getActiveResourceId(), title: t('mail.title')}),
        event => {if (workspaceConsumesEvent('mail', event)) mail.invalidateFromEvents(event);});
    bindMailNavigation(layout, mail, observation.signal);
    const navigation = observeNavigationVisibility(layout, sidebar, visible => mail.setNavigationVisible(visible), !!detail);
    return async () => {observation.close(); navigation(); mobileView(); chrome.close(); await module.dispose();};
}

function historyEntry(id: string | null, mode: 'push' | 'replace') {
    writePageHistory('email-workspace', id, httpPageHash('emails', id ?? undefined), mode, id ? 'detail' : 'list');
}

function bindMailNavigation(layout: HTMLElement, workbench: ReturnType<typeof createMailModule>['mail'], signal: AbortSignal) {
    document.addEventListener('visibilitychange', () => workbench.setVisible(!document.hidden), {signal});
    window.addEventListener('popstate', () => {
        const {slug, resource} = parseWorkspaceHash(location.hash, 'start');
        if (slug !== 'emails') {location.reload(); return;}
        if (!resource || resource === '/') {layout.dataset.mobileView = 'list'; return;}
        void workbench.openInitialResource(resource);
    }, {signal});
}
