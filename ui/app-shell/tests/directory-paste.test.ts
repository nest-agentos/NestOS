// @vitest-environment jsdom
import {expect, it, vi} from 'vitest';
import {Toast} from '@nestos/ui-common';
import {bindDirectoryPaste} from '../src/projects/directory-paste';

it('restores the last directory on Command+V and distinguishes missing events from missing files', () => {
    vi.useFakeTimers();
    const warning = vi.spyOn(Toast, 'warning').mockImplementation(() => {});
    const left = document.createElement('div'), right = document.createElement('div'), input = document.createElement('input');
    document.body.append(left, right);
    right.append(input);
    const upload = vi.fn();
    const release = [left, right].map(root => bindDirectoryPaste(root, () => ({label: 'files', upload})));
    const shortcut = () => new KeyboardEvent('keydown', {bubbles: true, metaKey: true, key: 'v'});
    try {
        left.focus();
        right.focus();
        right.blur();
        document.body.dispatchEvent(shortcut());
        expect(document.activeElement).toBe(right);
        right.dispatchEvent(shortcut());
        right.dispatchEvent(new Event('paste', {bubbles: true}));
        vi.advanceTimersByTime(1500);
        expect(warning).toHaveBeenCalledTimes(1);
        expect(warning).toHaveBeenCalledWith(expect.stringContaining('没有提供文件'));
        right.dispatchEvent(shortcut());
        vi.advanceTimersByTime(1500);
        expect(warning).toHaveBeenLastCalledWith(expect.stringContaining('未收到浏览器'));
        input.focus();
        input.dispatchEvent(shortcut());
        input.dispatchEvent(new Event('paste', {bubbles: true}));
        vi.advanceTimersByTime(1500);
        expect(warning).toHaveBeenCalledTimes(2);
        expect(upload).not.toHaveBeenCalled();
    } finally {
        release.forEach(stop => stop());
        left.remove(); right.remove(); warning.mockRestore(); vi.useRealTimers();
    }
});
