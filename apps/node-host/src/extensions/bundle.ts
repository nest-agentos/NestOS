import {createHash} from 'node:crypto';
import {z} from 'zod';

export const bundleLimit = 16 * 1024 * 1024;
export const extensionId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/);
export const operationId = z.uuid();
export const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const page = z.strictObject({id: extensionId, title: z.string().min(1).max(80), script: z.string().min(1).max(1_048_576), css: z.string().max(131_072).optional()});
const schema = z.strictObject({
    format: z.literal(1), id: extensionId, title: z.string().min(1).max(80), version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/).max(48),
    entry: z.string().min(1).max(2_097_152), pages: z.array(page).max(12),
    capabilities: z.array(z.enum(['accounts.read', 'audit.write', 'https.listen'])).max(3).optional(),
    artifacts: z.array(z.strictObject({id: extensionId, base64: z.string().min(4).max(14_000_000)})).max(12).optional(),
});
export type ExtensionBundle = z.infer<typeof schema>;

export class ExtensionError extends Error {
    constructor(readonly status: number, readonly code: string) {super(code);}
}

export function readBundle(bytes: Buffer) {
    let value: unknown;
    try {value = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));}
    catch {throw new ExtensionError(400, 'EXTENSION_BUNDLE_INVALID');}
    const parsed = schema.safeParse(value);
    if (!parsed.success || new Set(parsed.data.pages.map(item => item.id)).size !== parsed.data.pages.length
        || new Set(parsed.data.artifacts?.map(item => item.id)).size !== (parsed.data.artifacts?.length ?? 0))
        throw new ExtensionError(400, 'EXTENSION_BUNDLE_INVALID');
    return parsed.data;
}

export function viewPage(bundle: ExtensionBundle, id: string) {
    const page = bundle.pages.find(item => item.id === id);
    if (!page) throw new ExtensionError(404, 'EXTENSION_PAGE_MISSING');
    const script = page.script.replace(/<\/script/gi, '<\\/script');
    const style = (page.css ?? '').replace(/<\/style/gi, '<\\/style');
    const digest = (value: string) => createHash('sha256').update(value).digest('base64');
    const html = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>'
        + style + '</style><main></main><script type="module">' + script + '</script></html>';
    const policy = `sandbox allow-scripts; default-src 'none'; script-src 'sha256-${digest(script)}'; style-src 'sha256-${digest(style)}'; frame-ancestors 'self'; form-action 'none'; base-uri 'none'`;
    return {html, policy};
}
