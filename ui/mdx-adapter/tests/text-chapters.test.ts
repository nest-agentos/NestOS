// @vitest-environment jsdom
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {defaultEditorFactory} from '../src/factory';

beforeEach(() => {
    vi.stubGlobal('matchMedia', () => ({matches: false, addEventListener() {}, removeEventListener() {}}));
});

afterEach(() => {
    document.body.replaceChildren();
    vi.unstubAllGlobals();
});

it('lists only matching TXT heading lines and jumps via the title bar, even with repeated titles', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const save = vi.fn(async () => {});
    const initialContent = ['书名', '第1章 开篇', '正文中的第99章 插曲', '　第十二章 有缩进',
        '\t第３章 ', '第4章无分隔', '第A章 不匹配', '第1章 开篇', '第终章'].join('\r\n');
    const editor = await defaultEditorFactory(container, {
        target: {kind: 'file', path: '/book.TXT'}, title: '书名', initialContent, onSave: save,
    });
    try {
        container.querySelector<HTMLButtonElement>('[data-button-id="outline"]')!.click();
        const panel = container.querySelector<HTMLElement>('.ui-outline-popup')!;
        const links = () => [...panel.querySelectorAll<HTMLButtonElement>('[data-outline-id]')];
        await vi.waitFor(() => expect(links().map(button => button.textContent)).toEqual(
            ['第1章 开篇', '第十二章 有缩进', '第３章', '第4章无分隔', '第1章 开篇', '第终章'],
        ));
        expect(links()[0]?.dataset.outlineId).not.toEqual(links()[4]?.dataset.outlineId);
        links()[4]!.click();
        const view = editor.getEditorView()!;
        expect(view.state.doc.lineAt(view.state.selection.main.head).number).toBe(8);
        expect(editor.isDirty()).toBe(false);
        expect(save).not.toHaveBeenCalled();
    } finally {await editor.destroy();}
});

it('refreshes chapter positions after edits and keeps Markdown outline behavior after a suffix change', async () => {
    const editor = await defaultEditorFactory(document.createElement('div'), {
        target: {kind: 'file', path: '/book.txt'}, title: '书名', initialContent: '第21章 标题',
        resolveContentFormat: path => path.endsWith('.md') ? 'markdown' : 'text',
    });
    try {
        const before = await editor.getHeadings();
        editor.setText('前言\n第21章 标题\n第22章 下一章');
        await expect(editor.navigateTo({elementId: before[0]!.id})).rejects.toThrow('OUTLINE_SOURCE_TARGET_MISSING');
        const after = await editor.getHeadings();
        expect(after.map(item => item.text)).toEqual(['第21章 标题', '第22章 下一章']);
        await editor.navigateTo({elementId: after[0]!.id});
        const view = editor.getEditorView()!;
        expect(view.state.doc.lineAt(view.state.selection.main.head).number).toBe(2);
        editor.updateNodeId('/book.md');
        editor.setText('# Markdown\n第22章 下一章');
        expect((await editor.getHeadings()).map(item => item.text)).toEqual(['Markdown']);
    } finally {await editor.destroy();}
});
