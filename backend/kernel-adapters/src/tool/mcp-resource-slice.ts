import {sha256HexSync} from '@nestos/llm-context';
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});

/** MCP reads the selected URI as a whole. Only expose a bounded, valid UTF-8 segment to the model. */
export function resourceSlice(result: unknown, offset: number, expectedDigest?: string): string {
    const raw = JSON.stringify(result);
    if (!expectedDigest && !offset && encoder.encode(raw).length <= 8192) return raw;
    const contents = (result as {contents?: Array<{text?: string}>})?.contents;
    const text = contents?.length === 1 ? contents[0]?.text : undefined;
    const plain = typeof text === 'string';
    const bytes = encoder.encode(plain ? text : raw);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > bytes.length || continuation(bytes[offset]))
        throw new Error('MCP_RESOURCE_OFFSET_INVALID');
    const digest = sha256HexSync(bytes);
    if (expectedDigest !== undefined && digest !== expectedDigest) throw new Error('MCP_RESOURCE_CHANGED');
    let end = Math.min(offset + 7900, bytes.length);
    while (true) {
        while (continuation(bytes[end])) end--;
        const chunk = decoder.decode(bytes.subarray(offset, end));
        const output = JSON.stringify({digest, format: plain ? 'text' : 'json', byteOffset: offset, totalBytes: bytes.length,
            text: chunk, nextByteOffset: end < bytes.length ? end : null});
        if (encoder.encode(output).length <= 8192) return output;
        end = offset + Math.floor((end - offset) / 2);
    }
}

function continuation(value: number | undefined): boolean {
    return value !== undefined && (value & 0xc0) === 0x80;
}
