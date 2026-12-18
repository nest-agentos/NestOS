import {type FSNode, type IFileSystem} from '@nestos/vfs-core';
import type {HostedFileText} from '@nestos/app-contracts/services';

const MAX_INITIAL_TEXT_BYTES = 64 * 1024;

/** Read exactly the editor's bytes and validator. A growing file never becomes a truncated seed. */
export async function readInitialFileText(fs: IFileSystem, kind: HostedFileText['kind'], node: FSNode): Promise<HostedFileText | undefined> {
    if (node.type !== 'file' || !/\.(?:md|markdown|txt|mind|private)$/i.test(node.path)) return;
    if (!Number.isSafeInteger(node.size) || node.size < 0 || node.size > MAX_INITIAL_TEXT_BYTES) return;
    let revision: string | undefined;
    const bytes = await fs.driver.readContent(node.path, {encoding: 'binary', length: node.size + 1, ifRevision: node.revision,
        onRevision: value => {revision = value;}});
    if (!revision || bytes.byteLength !== node.size || (node.revision !== undefined && node.revision !== revision)) return;
    // Keep a UTF-8 BOM so re-encoding gives the editor a byte-for-byte copy.
    const text = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes);
    if (text.includes('\0')) return;
    return {kind, path: node.path, text, revision};
}
