import type {EditorFactory} from '@nestos/ui-common-adapter';
import {createModuleLogger, PROJECT_ACTION_ICONS, randomUUID, t} from '@nestos/common';
import {Toast} from '@nestos/ui-common';
import {describeErrorReason, type DirectoryUpload} from '@nestos/vfs-ui';

const log = createModuleLogger('project-upload');

export function pickUploadFiles(selected: (files: File[]) => void): void {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.onchange = () => {
        const files = Array.from(input.files ?? []);
        if (files.length) selected(files);
    };
    input.click();
}

export async function uploadBatch(files: File[], write: (name: string, data: ArrayBuffer) => Promise<unknown>): Promise<number> {
    const operationId = randomUUID(), started = performance.now();
    const failures: string[] = [];
    for (const [index, file] of files.entries()) {
        let stage = 'read';
        try {
            const data = await file.arrayBuffer();
            stage = 'write';
            await write(file.name, data);
        } catch (error) {
            const raw = (error as {code?: unknown})?.code;
            const code = typeof raw === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(raw) ? raw : 'UPLOAD_' + stage.toUpperCase() + '_FAILED';
            log.warn('project.upload', {operationId, index, stage, code, result: 'failure', durationMs: Math.round(performance.now() - started)});
            failures.push(file.name + ' — ' + describeErrorReason(error));
        }
    }
    const failed = failures.length, success = files.length - failed;
    log.info('project.upload', {operationId, stage: 'complete', success, failed, result: failed ? (success ? 'partial' : 'failure') : 'success',
        durationMs: Math.round(performance.now() - started)});
    const summary = t('project.uploadSummary', {success, failed});
    Toast.show([summary, ...failures].join('\n'), failed ? 'error' : 'success');
    return success;
}

export function directoryUpload(run: DirectoryUpload['run']): DirectoryUpload {
    return {label: t('project.uploadFile'), icon: PROJECT_ACTION_ICONS.upload, run};
}

export function withUploadButton(factory:EditorFactory, button?:HTMLButtonElement):EditorFactory {
    return button?withFileActions(factory,[button]):factory;
}

export function withFileActions(factory:EditorFactory, buttons:HTMLButtonElement[]):EditorFactory {
    if(!buttons.length)return factory;
    return async (mount,options)=>{
        if(options.readOnly)return factory(mount,options);
        const title=options.mountTitleBar;
        const editor=await factory(mount,{...options,mountTitleBar:title && ((container,parts,settings)=>
            title(container,{...parts,trailing:[...buttons,...(parts?.trailing??[])]},settings))});
        for(const button of buttons)if(!button.parentElement)mount.before(button);
        return editor;
    };
}
