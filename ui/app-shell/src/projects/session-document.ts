import {createModuleLogger, randomUUID, t} from '@nestos/common';
import type {FileSystemView} from '@nestos/vfs-core';

const log = createModuleLogger('session-document');

type Attachments = Pick<FileSystemView['driver'], 'getNode'>;

export function bindSessionDocuments(mount: HTMLElement, open: (path: string, anchor?: string) => Promise<void>,
    report: (error: unknown) => void): void {
    mount.addEventListener('click', event => {
        if (event.defaultPrevented || event.button !== 0 || !(event.target instanceof Element)) return;
        const link = event.target.closest<HTMLAnchorElement>('a[href]:not([download]):not([data-mdx-uri])');
        const href = link?.getAttribute('href')?.trim();
        if (!href || /^(?:[a-z][\w+.-]*:|[/?#]|@asset\/)/i.test(href)) return;
        event.preventDefault();
        const operationId = randomUUID(), start = performance.now();
        const trace = () => ({operation: 'session.document', operationId, stage: 'open', durationMs: performance.now() - start});
        void openRelativeDocument(href, open).then(() => {
            log.info('session.document', {...trace(), result: 'success'});
        }, error => {
            const code = error?.code;
            log.warn('session.document', {...trace(), result: 'failure',
                code: typeof code === 'string' && /^[A-Z_]{1,80}$/.test(code) ? code : 'DOCUMENT_OPEN_FAILED'});
            report(error);
        });
    });
}

async function openRelativeDocument(href: string, open: (path: string, anchor?: string) => Promise<void>) {
    const [address, ...fragment] = href.split('#');
    const path = decodeURIComponent(address!.split('?')[0]!).replace(/^(?:\.\/)+/, '');
    if (/[\\\x00-\x1f]/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..'))
        throw new Error(t('systemPath.invalid'));
    await open('/' + path, decodeURIComponent(fragment.join('#')) || undefined);
}

export async function sessionDocumentRoute(path: string, projectRoot: string | undefined,
    session?: {root: string; attachments: Attachments}): Promise<string> {
    if (session) {
        const node = await session.attachments.getNode(path);
        if (node?.type === 'file') return session.root + '/files/attachments' + path;
    }
    if (!projectRoot) throw new Error(t('systemPath.missing'));
    return projectRoot + '/@files' + path;
}
