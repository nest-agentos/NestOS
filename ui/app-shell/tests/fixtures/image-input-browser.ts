import {ChatInput} from '../../../llm-ui-adapter/src/components/input/ChatInputView';
import '../../../llm-ui-adapter/src/styles/index.css';
import {knownImageFileState} from '../../../llm-ui-adapter/src/components/input/image-file-cache';
const assert = (value: unknown, text: string) => {if (!value) throw new Error(text);};
async function waitFor(test: () => boolean) {
    for (let i = 0; i < 300; i++) {if (test()) return; await new Promise(resolve => setTimeout(resolve, 30));}
    throw new Error('ChatInput did not become ready');
}
async function original() {
    const canvas = document.createElement('canvas'); canvas.width = 2400; canvas.height = 1600;
    const ctx = canvas.getContext('2d')!; ctx.fillStyle = 'red'; ctx.fillRect(0, 0, 1200, 1600); ctx.fillStyle = 'blue'; ctx.fillRect(1200, 0, 1200, 1600);
    return new Promise<File>(resolve => canvas.toBlob(blob => resolve(new File([blob!], 'clipboard.png', {type: 'image/png'}))));
}
async function assertSize(file: File, width: number, height: number, description: string) {
    const bitmap = await createImageBitmap(file);
    try {assert(bitmap.width === width && bitmap.height === height, description);}
    finally {bitmap.close();}
}
async function checkCrop(blob: Blob) {
    const bitmap = await createImageBitmap(blob), plane = document.createElement('canvas');
    plane.width = bitmap.width; plane.height = bitmap.height;
    const ctx = plane.getContext('2d')!; ctx.drawImage(bitmap, 0, 0); bitmap.close();
    assert(plane.width < 1600 && plane.height < 1067, 'Applied crop reduces dimensions');
    // The extra left trim moves the red/blue boundary just left of center.
    assert(ctx.getImageData(Math.floor(plane.width * 0.485), 100, 1, 1).data[2] > 240, 'Applied crop moves the color boundary');
}
async function checks() {
    const passed: string[] = [], host = document.querySelector<HTMLElement>('#input')!, sends: File[][] = [];
    const input = new ChatInput(host, {initialAgents: [{id: 'remote:fixture', name: 'Fixture', attachmentKinds: ['image']}],
        initialConfig: {agentId: 'remote:fixture'}, onSend: async (_text, files) => {sends.push(files); return false;}, onStop() {}});
    const textarea = host.querySelector<HTMLTextAreaElement>('textarea.llm-input__textarea')!, send = host.querySelector<HTMLButtonElement>('.llm-input__btn--send')!;
    textarea.value = 'Inspect images'; textarea.dispatchEvent(new Event('input', {bubbles: true}));
    const file = await original(), data = new DataTransfer(); data.items.add(file); data.items.add(new File([file], file.name, {type: file.type}));
    textarea.dispatchEvent(new ClipboardEvent('paste', {clipboardData: data, bubbles: true}));
    await waitFor(() => !send.disabled && host.querySelectorAll('.llm-input__image-edit').length === 2);
    send.click(); await waitFor(() => sends.length === 1);
    assert(sends[0].length === 2, 'Both pasted files submitted');
    for (const prepared of sends[0]) {
        await assertSize(prepared, 1600, 1067, 'Pasted file default resize');
        assert(knownImageFileState(prepared)?.original === prepared, 'Only the reduced file is retained as the editing source');
    }
    passed.push('paste and default automatic resize');
    assert(!host.querySelector<HTMLButtonElement>('.llm-input__btn--settings')!.hidden, 'Remote sessions expose image settings');
    const previousPreview = host.querySelector<HTMLImageElement>('.llm-input__image-edit img')!.src;
    host.querySelector<HTMLButtonElement>('.llm-input__image-edit')!.click();
    await waitFor(() => !!document.querySelector('.image-editor__surface img'));
    document.querySelector<HTMLButtonElement>('[data-tool=rect]')!.click();
    await waitFor(() => !!document.querySelector('.image-editor__rect'));
    document.querySelector<HTMLButtonElement>('.image-editor__handle[data-corner=nw]')!.dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowRight', shiftKey: true, bubbles: true}));
    const originalCanvas = document.querySelector<HTMLImageElement>('.image-editor__surface img')!.src;
    document.querySelector<HTMLButtonElement>('[data-action=apply-image]')!.click();
    await waitFor(() => !document.querySelector<HTMLButtonElement>('[data-action=apply-image]')!.disabled && !document.querySelector('.image-editor__rect'));
    assert(!!document.querySelector('.llm-image-dialog'), 'Apply keeps the editor open');
    assert(document.querySelector<HTMLImageElement>('.image-editor__surface img')!.src !== originalCanvas, 'Apply updates the current canvas');
    assert(host.querySelector<HTMLImageElement>('.llm-input__image-edit img')!.src === previousPreview, 'Apply does not mutate the draft before Done');
    document.querySelectorAll<HTMLButtonElement>('.image-editor__images button')[1].click();
    await waitFor(() => document.querySelectorAll('.image-editor__images img').length === 2);
    const done = [...document.querySelectorAll<HTMLButtonElement>('.llm-image-dialog header button')].find(button => button.dataset.action === 'finish-images')!;
    done.click(); await waitFor(() => !document.querySelector('.llm-image-dialog'));
    send.click(); await waitFor(() => sends.length === 2);
    assert(knownImageFileState(sends[1][0])?.spec.version === 2, 'Crop persisted on correct image');
    const appliedPreview = host.querySelector<HTMLImageElement>('.llm-input__image-edit img')!.src;
    assert(appliedPreview !== previousPreview && !!host.querySelector('.llm-input__image-edited'), 'Applied attachment gets a new preview and edit indicator');
    await checkCrop(await (await fetch(appliedPreview)).blob());
    await checkCrop(sends[1][0]);
    assert(knownImageFileState(sends[1][1])?.spec.selection.kind === 'none', 'Second image unchanged'); passed.push('multi-image editor completion');
    host.querySelector<HTMLButtonElement>('.llm-input__image-edit')!.click();
    await waitFor(() => !!document.querySelector('.image-editor__surface img'));
    document.querySelector<HTMLButtonElement>('[data-tool=rect]')!.click(); await waitFor(() => !!document.querySelector('.image-editor__rect'));
    document.querySelector<HTMLButtonElement>('[data-action=apply-image]')!.click();
    await waitFor(() => !document.querySelector<HTMLButtonElement>('[data-action=apply-image]')!.disabled && !document.querySelector('.image-editor__rect'));
    const confirm = window.confirm; window.confirm = () => true;
    try {document.querySelector<HTMLButtonElement>('.llm-image-dialog header button')!.click();
        await waitFor(() => !document.querySelector('.llm-image-dialog'));}
    finally {window.confirm = confirm;}
    assert(host.querySelector<HTMLImageElement>('.llm-input__image-edit img')!.src === appliedPreview, 'Cancel discards applied working changes');
    passed.push('apply stays local and cancel preserves the committed attachment');
    const mode = host.querySelector<HTMLSelectElement>('[data-image-resize-mode]')!;
    mode.value = 'max-edge'; mode.dispatchEvent(new Event('change'));
    const edge = host.querySelector<HTMLInputElement>('[data-image-max-edge]')!; edge.value = '1024'; edge.dispatchEvent(new Event('change'));
    await waitFor(() => !send.disabled); send.click(); await waitFor(() => sends.length === 3);
    await assertSize(sends[2][1], 1024, 683, 'Smaller custom edge applied');
    edge.value = '2048'; edge.dispatchEvent(new Event('change')); await waitFor(() => !send.disabled);
    send.click(); await waitFor(() => sends.length === 4);
    await assertSize(sends[3][1], 1600, 1067, 'Larger edge uses the prepared source without upscaling');
    const policy = input.getConfig().settings.imageResize;
    assert(policy?.mode === 'max-edge' && policy.maxEdge === 2048, 'Session override retained'); passed.push('ChatInput resize override');
    mode.value = 'original'; mode.dispatchEvent(new Event('change')); await waitFor(() => !send.disabled);
    send.click(); await waitFor(() => sends.length === 5);
    await assertSize(sends[4][1], 1600, 1067, 'Original mode uses the prepared dimensions');
    passed.push('original mode preserves the prepared source'); input.destroy(); return passed;
}
Object.assign(window, {runImageChecks: checks});
