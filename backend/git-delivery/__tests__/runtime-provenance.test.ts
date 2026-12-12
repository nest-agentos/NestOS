import {expect, it, vi} from 'vitest';
import {runtimeIncludesCommit} from '@nestos/git-delivery/runtime';

const source = 'a'.repeat(40);
const deployed = 'b'.repeat(40);

it.each([[0, true], [1, false], [128, undefined]] as const)(
    'keeps the ancestry check distinct from inspection failure (exit %i)', async (code, expected) => {
        const exec = vi.fn(async () => ({code, stdout: '', stderr: ''}));
        expect(await runtimeIncludesCommit({nativeShell: {exec}}, source, deployed)).toBe(expected);
        expect(exec).toHaveBeenCalledWith('git', ['merge-base', '--is-ancestor', source, deployed],
            expect.objectContaining({cwd: '.'}));
    });

it('does not run git for an untrusted reference', async () => {
    const exec = vi.fn();
    expect(await runtimeIncludesCommit({nativeShell: {exec}}, '--help', deployed)).toBeUndefined();
    expect(await runtimeIncludesCommit({nativeShell: {exec}}, source, 'HEAD')).toBeUndefined();
    expect(exec).not.toHaveBeenCalled();
});
