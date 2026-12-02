import {t} from '@nestos/common';
import type {WorkspaceConfig} from '../types';
import {activateHttpPage, httpPageHash, observeHttpPage, prepareHttpPage, type HttpPageOptions} from './http-page-chrome';
import {parseWorkspaceHash} from './workspace-hash';
import {writePageHistory} from './page-history';
import {installStartPage, START_PAGE_ID} from './start-page';

export async function mountHttpStart(options: HttpPageOptions, workspaces: WorkspaceConfig[]) {
    const chrome = await prepareHttpPage(options);
    const observation = observeHttpPage(options, chrome.documents,
        () => ({workspace: 'start', resource: '', title: t('application.startTitle')}), () => {});
    const stop = installStartPage(workspaces, observation.signal, id => {
        const workspace = workspaces.find(item => item.elementId === id);
        if (workspace) options.navigate(httpPageHash(workspace.slug));
    });
    activateHttpPage(document.getElementById(START_PAGE_ID)!);
    writePageHistory(START_PAGE_ID, null, '#/start', 'replace');
    window.addEventListener('popstate', () => {
        if (parseWorkspaceHash(location.hash, 'start').slug !== 'start') location.reload();
    }, {signal: observation.signal});
    return async () => {observation.close(); stop(); chrome.close();};
}
