import {ensureLocaleDomain} from '@nestos/common';
import {createContentSelectionChat} from '../browser/document-chat';
import {mountContentTitleBar} from '../workbench/content-titlebar';
import type {PageHost} from '../workspaces/page-entry';
import {mailDownloader} from './download';
import {createMailModule, mailStartupClient} from './index';

export async function createPage(host: PageHost) {
    await ensureLocaleDomain('mail');
    const {services, backend, initialRead, navigate, prepareChatSubmission} = host;
    const inbox = initialRead?.inbox?.value;
    const client = inbox ? mailStartupClient(() => backend.mailView(), inbox, initialRead?.inboxThread?.value) : await backend.mailView();
    return createMailModule({
        client, sidebar: host.sidebar, editor: host.editor, selected: host.selected,
        mountTitleBar: (container, parts) => mountContentTitleBar(container, parts, () => () => {}).destroy,
        onContentSelection: prepareChatSubmission && createContentSelectionChat(services, backend, prepareChatSubmission, navigate),
        downloadFromUrl: services.digitalTwin ? mailDownloader(() => services.digitalTwin) : undefined,
        openDownloadRun: id => {void navigate({target: 'twin', resourceId: id ? '/runs/' + encodeURIComponent(id) : '/sources/runs'});},
        scanners: () => navigate({target: 'twin', resourceId: '/sources'}),
    });
}
