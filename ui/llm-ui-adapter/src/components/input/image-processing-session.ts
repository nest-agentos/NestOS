import {DEFAULT_IMAGE_POLICY, IMAGE_PROCESSOR_VERSION, resolveResize, type ImageProcessor, type ImageResizePolicy, type ImageSource, type ImageSpec} from '@nestos/image-parser/processing';
import {randomUUID, t} from '@nestos/common';

/** Product default; explicit user and agent policies retain precedence. */
export function resolveChatImageResize(override?: ImageResizePolicy, agent?: ImageResizePolicy): ImageResizePolicy {
    return resolveResize(override, agent ?? {mode: 'max-edge', maxEdge: 1600});
}

/** Shared processing ownership and policy checks for both composer adapters. */
export class ImageProcessingSession {
    private processor?: ImageProcessor;
    private readonly lifetime = new AbortController();
    constructor(private readonly resize: () => ImageResizePolicy, private readonly borrowed?: ImageProcessor) {}
    get engine(): ImageProcessor {return this.processor ??= this.borrowed ?? deferredProcessor(this.lifetime.signal);}
    getResize(): ImageResizePolicy {return resolveResize(this.resize());}
    getKey(resize = this.getResize()): string {return imageProcessingKey(resize, this.engine);}
    assertPolicy(resize: ImageResizePolicy, signal: AbortSignal): void {
        this.lifetime.signal.throwIfAborted(); signal.throwIfAborted();
        if (JSON.stringify(this.getResize()) !== JSON.stringify(resize)) throw new Error(t('image.conflict'));
    }
    async process(source: ImageSource, spec: ImageSpec, signal: AbortSignal, resize = this.getResize(), mimeType?: string) {
        this.assertPolicy(resize, signal);
        const operationId = randomUUID(), started = performance.now();
        try {
            const output = await this.engine.process(source, spec, {signal, resize, recipe: mimeType === 'image/jpeg'
                ? {version: 1, resize, color: 'preserve', output: {mimeType: 'image/jpeg', quality: 0.82}} : undefined});
            this.assertPolicy(resize, signal);
            if (output.purpose !== 'export') throw new Error(t('image.conflict'));
            console.debug('[Chat image]', {operation: 'image.prepare', stage: 'encode', result: 'success', operationId,
                durationMs: Math.round(performance.now() - started), width: output.width, height: output.height,
                bytes: output.byteLength, mimeType: output.mimeType});
            return output;
        } catch (failure) {
            console.warn('[Chat image]', {operation: 'image.prepare', stage: 'encode', result: 'failure', operationId,
                durationMs: Math.round(performance.now() - started), code: signal.aborted ? 'ABORTED'
                    : failure && typeof failure === 'object' && 'code' in failure ? String(failure.code) : 'IMAGE_PROCESSING_FAILED'});
            throw failure;
        }
    }
    async dispose(): Promise<void> {this.lifetime.abort(); if (!this.borrowed) await this.processor?.dispose();}
}

export function imageProcessingKey(resize: ImageResizePolicy, processor: ImageProcessor): string {
    return JSON.stringify([resize, processor.id, processor.version]);
}

// Revision checks during draft hydration only need the identity, never an engine.
function deferredProcessor(lifetime: AbortSignal): ImageProcessor {
    let engine: ImageProcessor | undefined;
    const load = async (signal: AbortSignal) => {
        lifetime.throwIfAborted(); signal.throwIfAborted();
        const {createImageProcessor} = await import('@nestos/image-parser');
        lifetime.throwIfAborted(); signal.throwIfAborted();
        return engine ??= createImageProcessor();
    };
    return {
        id: 'image-parser', version: IMAGE_PROCESSOR_VERSION, defaults: DEFAULT_IMAGE_POLICY,
        async detect(source, options) {return (await load(options.signal)).detect!(source, options);},
        async inspect(source, options) {return (await load(options.signal)).inspect(source, options);},
        async process(source, spec, options) {return (await load(options.signal)).process(source, spec, options);},
        async dispose() {await engine?.dispose();}
    };
}
