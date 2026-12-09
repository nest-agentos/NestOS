import {createModuleLogger, randomUUID, t} from '@nestos/common';
import type {EditorHostContext} from '@nestos/ui-common-adapter';

type PendingSave = {path: string; content: string; error: unknown; operationId: string};
const log = createModuleLogger('file-save');

export function recoverFileSave(host: EditorHostContext, initial: {path: string; content: string}, confirmed: (content: string) => void,
    reloaded: () => void): EditorHostContext {
    const {saveContent, reloadContent} = host;
    if (!saveContent || !reloadContent) return host;
    let pending: PendingSave | undefined;
    let saved = initial;
    const confirm = (path: string, content: string) => {saved = {path, content}; confirmed(content);};
    const verify = async () => {
        const previous = pending!;
        await verifySave(reloadContent, previous);
        pending = undefined;
        confirm(previous.path, previous.content);
    };
    return {...host,
        async saveContent(path, content) {
            if (pending) {
                if (path !== pending.path) throw pending.error;
                await verify();
            }
            if (saved.path === path && saved.content === content) return;
            try {await saveContent(path, content);}
            catch (error) {
                const receipt = error as {outcome?: string; operationId?: string};
                if (receipt?.outcome !== 'unknown') throw error;
                pending = {path, content, error, operationId: receipt.operationId ?? randomUUID()};
                await verify();
                return;
            }
            confirm(path, content);
        },
        async reloadContent(path, accept) {
            let accepted: string | undefined;
            await reloadContent(path, async content => {
                if (!await accept(content)) return false;
                accepted = content;
                return true;
            });
            if (accepted === undefined) return;
            saved = {path, content: accepted};
            if (pending?.path === path) {pending = undefined; reloaded();}
        },
    };
}

async function verifySave(reload: NonNullable<EditorHostContext['reloadContent']>, pending: PendingSave): Promise<void> {
    const started = Date.now();
    let matched = false, code = 'FILE_SAVE_CONTENT_DIFFERS';
    try {await reload(pending.path, async latest => (matched = latest === pending.content));}
    catch (error) {
        matched = false;
        const readCode = (error as {code?: string})?.code;
        code = readCode && /^[A-Z0-9_]{1,80}$/.test(readCode) ? readCode : 'FILE_SAVE_VERIFY_READ_FAILED';
    }
    const fields = {operation:'file.write', operationId:pending.operationId, stage:'verify', durationMs: Date.now() - started};
    if (matched) {log.info('file.save', {...fields, result:'success'}); return;}
    log.warn('file.save', {...fields, result:'unknown', code});
    throw Object.assign(new Error(t('fileRecovery.verifyFailed')), {
        code, outcome:'unknown', operationId:pending.operationId,
    });
}
