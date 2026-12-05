import {EditorView} from '@codemirror/view';
import type {MDxEditor} from '@nestos/mdxeditor';

type EditorDocument = NonNullable<ReturnType<MDxEditor['getEditorView']>>['state']['doc'];
type Heading = Awaited<ReturnType<MDxEditor['getHeadings']>>[number];

const chapterStart = /^\s*第[\p{Script=Han}\p{Nd}]+章/u;
const chapterId = /^txt-chapter:(\d+):(\d+)$/;

export function attachTextChapterOutline(editor: MDxEditor): void {
    const originalHeadings = editor.getHeadings.bind(editor), originalNavigate = editor.navigateTo.bind(editor);
    const indexes = new WeakMap<EditorDocument, {version: number; headings: Heading[]}>();
    let version = 0;
    const isText = () => /\.txt$/i.test(editor.config.documentPath ?? '') && editor.getDocumentFormat() === 'text';

    editor.getHeadings = async () => {
        if (!isText()) return originalHeadings();
        const doc = editor.getEditorView()?.state.doc;
        if (!doc) throw new Error('OUTLINE_SOURCE_TARGET_MISSING');
        const cached = indexes.get(doc);
        if (cached) return cached.headings;
        const headings = chapterHeadings(doc, ++version);
        indexes.set(doc, {version, headings});
        return headings;
    };

    editor.navigateTo = async (target, options) => {
        const match = chapterId.exec(target.elementId);
        if (!isText() || !match) return originalNavigate(target, options);
        const view = editor.getEditorView(), line = Number(match[2]);
        if (!view || indexes.get(view.state.doc)?.version !== Number(match[1]) || line < 1 || line > view.state.doc.lines)
            throw new Error('OUTLINE_SOURCE_TARGET_MISSING');
        jumpToChapter(view, line);
    };
}

function chapterHeadings(doc: EditorDocument, version: number): Heading[] {
    const headings: Heading[] = [];
    let line = 0;
    for (const text of doc.iterLines()) {
        line++;
        if (chapterStart.test(text)) headings.push({id: `txt-chapter:${version}:${line}`, level: 1, text: text.trim(), children: []});
    }
    return headings;
}

function jumpToChapter(view: EditorView, line: number): void {
    const target = view.state.doc.line(line);
    if (!chapterStart.test(target.text)) throw new Error('OUTLINE_SOURCE_TARGET_MISSING');
    view.dispatch({selection: {anchor: target.from}, effects: EditorView.scrollIntoView(target.from, {y: 'start'})});
    view.focus();
}
