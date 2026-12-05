const byteOrderMarks = {
    'utf-8-bom': [0xef, 0xbb, 0xbf],
    'utf-16le': [0xff, 0xfe],
    'utf-16be': [0xfe, 0xff],
} as const;

export type LegacyFileEncoding = 'gbk' | 'gb18030';
export type FileTextEncoding = 'utf-8' | keyof typeof byteOrderMarks | LegacyFileEncoding;
export type LegacyFileEncoder = (encoding: LegacyFileEncoding, content: string) => Promise<Uint8Array<ArrayBuffer>>;

export function isFileTextEncoding(value: unknown): value is FileTextEncoding {
    return value === 'utf-8' || value === 'gbk' || value === 'gb18030'
        || typeof value === 'string' && Object.hasOwn(byteOrderMarks, value);
}

const legacyTextExtensions = /\.(txt|text|md|markdown|mdx|csv|tsv|log|json|html?|xml|svg|ya?ml|ini|toml|[cm]?js|ts|css|py)$/i;
const legacyTextControls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;

export function mayContainLegacyText(path: string, mimeType?: string): boolean {
    return legacyTextExtensions.test(path) || mimeType?.startsWith('text/') === true;
}

function decode(bytes: Uint8Array, encoding: FileTextEncoding, prefix: boolean): string | undefined {
    try {
        const content = new TextDecoder(encoding === 'utf-8-bom' ? 'utf-8' : encoding, {fatal: true})
            .decode(bytes, {stream: prefix});
        return content.includes('\0') ? undefined : content;
    } catch {
        return undefined;
    }
}

function legacyEncoding(bytes: Uint8Array): LegacyFileEncoding {
    for (let i = 0; i < bytes.length; i++) {
        const lead = bytes[i]!;
        if (lead < 0x81) continue;
        const second = bytes[++i];
        if (second !== undefined && second >= 0x30 && second <= 0x39) return 'gb18030';
    }
    return 'gbk';
}

export function decodeFileText(data: ArrayBuffer, path: string, options?: {mimeType?: string; prefix?: boolean}):
    {content: string; encoding: FileTextEncoding} | undefined {
    const bytes = new Uint8Array(data), prefix = options?.prefix === true;
    const marked = (Object.keys(byteOrderMarks) as (keyof typeof byteOrderMarks)[])
        .find(encoding => byteOrderMarks[encoding].every((byte, index) => bytes[index] === byte));
    const encoding = marked ?? 'utf-8', content = decode(bytes, encoding, prefix);
    if (content !== undefined) return {content, encoding};
    if (marked || !mayContainLegacyText(path, options?.mimeType)) return;
    const legacy = decode(bytes, 'gb18030', prefix);
    if (legacy === undefined || legacyTextControls.test(legacy)) return;
    return {content: legacy, encoding: legacyEncoding(bytes)};
}

function encodeUtf16(content: string, encoding: 'utf-16le' | 'utf-16be'): Uint8Array<ArrayBuffer> {
    const bytes = new Uint8Array(2 + 2 * content.length), view = new DataView(bytes.buffer);
    bytes.set(byteOrderMarks[encoding]);
    for (let i = 0; i < content.length; i++) view.setUint16(2 + 2 * i, content.charCodeAt(i), encoding === 'utf-16le');
    return bytes;
}

function encodeUtf8Bom(content: string): Uint8Array<ArrayBuffer> {
    const text = new TextEncoder().encode(content), bytes = new Uint8Array(3 + text.length);
    bytes.set(byteOrderMarks['utf-8-bom']);
    bytes.set(text, 3);
    return bytes;
}

export async function encodeFileText(content: string, encoding: FileTextEncoding, encodeLegacy: LegacyFileEncoder): Promise<ArrayBuffer> {
    if (encoding === 'utf-8') return new TextEncoder().encode(content).buffer;
    try {
        const bytes = encoding === 'utf-8-bom' ? encodeUtf8Bom(content)
            : encoding === 'utf-16le' || encoding === 'utf-16be' ? encodeUtf16(content, encoding)
                : await encodeLegacy(encoding, content);
        if (decode(bytes, encoding, false) === content) return bytes.buffer;
    } catch { /* A failed round trip must never replace the original file. */ }
    throw Object.assign(new Error('The file encoding cannot represent the edited text'), {code: 'FILE_TEXT_UNREPRESENTABLE'});
}
