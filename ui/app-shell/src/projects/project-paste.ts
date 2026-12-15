import {createModuleLogger, randomUUID, t} from '@nestos/common';
import {showConfirmDialog, Toast} from '@nestos/ui-common';

const log = createModuleLogger('project-paste');

export async function clipboardJpeg(file: File, name: string): Promise<File> {
    const image = await createImageBitmap(file);
    try {
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        const context = canvas.getContext('2d');
        if (!context) throw new Error('CANVAS_UNAVAILABLE');
        context.fillStyle = '#fff';
        context.fillRect(0, 0, image.width, image.height);
        context.drawImage(image, 0, 0);
        const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.92));
        if (blob?.type !== 'image/jpeg') throw new Error('JPEG_ENCODING_FAILED');
        return new File([blob], name, {type: blob.type});
    } finally {
        image.close();
    }
}

export async function confirmProjectPaste(data: DataTransfer, target: string): Promise<File[]> {
    const files = Array.from(data.files);
    if (Array.from(data.items ?? []).some(item => item.webkitGetAsEntry?.()?.isDirectory)) {
        Toast.warning(t('project.pasteFolder'));
        return [];
    }
    const operationId = randomUUID(), started = performance.now();
    const record = (result: string) => log.info('project.paste', {operationId, stage: 'confirm', result,
        count: files.length, durationMs: Math.round(performance.now() - started)});
    // Browsers commonly synthesize an image.png file for clipboard pixels.
    const first = files[0]!;
    const pixels = files.length === 1 && first.type.startsWith('image/') && /^(image\.(png|jpe?g|webp))?$/i.test(first.name);
    const name = 'paste-' + new Date().toISOString().replace(/[:.]/g, '-') + '.jpg';
    const names = pixels ? name : files.map(file => file.name).join(', ');
    const ok = await showConfirmDialog(t('project.pastePrompt', {target, names}), {
        title: t('project.pasteTitle'), confirmText: t('project.uploadFile'), cancelText: t('project.cancel'), closeLabel: t('project.cancel'),
    });
    record(ok ? 'confirmed' : 'cancelled');
    if (!ok || !pixels) return ok ? files : [];
    try {
        return [await clipboardJpeg(first, name)];
    } catch (error) {
        const code = error instanceof DOMException ? error.name : 'JPEG_CONVERSION_FAILED';
        log.warn('project.paste', {operationId, stage: 'convert', result: 'failure', code, durationMs: Math.round(performance.now() - started)});
        Toast.error(t('project.pasteFailed'));
        return [];
    }
}
