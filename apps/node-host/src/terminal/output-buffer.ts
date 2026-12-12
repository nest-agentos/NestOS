import {FSError} from '@nestos/vfs-core';

const PAGE = 32768;
const LIMIT = 256 * 1024;

/** Absolute UTF-16 cursors. Only the last page changes on small PTY writes. */
export class TerminalOutputBuffer {
    private readonly pages: string[] = [];
    private base = 0;
    private end = 0;

    get cursor(): number { return this.end; }

    append(data: string): void {
        this.end += data.length;
        if (data.length >= LIMIT) {
            this.pages.length = 0;
            this.base = this.end - LIMIT;
            data = data.slice(-LIMIT);
        }
        for (let i = 0; i < data.length;) {
            const tail = this.pages.at(-1);
            if (!tail || tail.length === PAGE) this.pages.push('');
            const last = this.pages.length - 1;
            const size = Math.min(PAGE - this.pages[last]!.length, data.length - i);
            this.pages[last] += data.slice(i, i + size);
            i += size;
        }
        // Keep a partial leading page until its last character expires.
        while (this.end - this.base >= LIMIT + PAGE) {
            this.pages.shift();
            this.base += PAGE;
        }
    }

    read(cursor: number, range: 'page' | 'retained' = 'page') {
        if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > this.end)
            throw new FSError('EINVAL', 'Invalid terminal output cursor');
        const start = Math.max(cursor, this.end - LIMIT);
        const relative = start - this.base;
        const index = Math.floor(relative / PAGE);
        const first = this.pages[index]?.slice(relative % PAGE) ?? '';
        const output = range === 'retained' ? first + this.pages.slice(index + 1).join('')
            : first + (this.pages[index + 1] ?? '').slice(0, PAGE - first.length);
        return {output, cursor: start + output.length, truncated: start > cursor};
    }
}
