import {expect, it} from 'vitest';
import {attachFigures} from '../src/browser/conversion/questions/paper';
import {numbering, serialize, splitSheets, type Draft} from '../src/browser/conversion/questions/draft';

function draft(number: string, question: string, plain = false): Draft {
    return {id: number, number, page: 1, source: 'exam.jpg', question, answer: '', explanation: '', cause: '', attempt: '', original: question, selected: true, flag: false, uncertain: false, plain};
}

it('moves parenthesized figure captions (第4题) and （第8题） to their matching questions', () => {
    const rows = [
        draft('2', '如图，AB是边。\n\n![fig1](@asset/f1.png)\n\n(第2题)\n\n![fig2](@asset/f2.png)\n\n(第4题)\n\n![fig3](@asset/f3.png)\n\n（第8题）'),
        draft('4', '如图，正方形ABCD。'),
        draft('8', '如图，外接圆。'),
    ];
    attachFigures(rows, 'question');
    expect(rows[0]!.question).toContain('@asset/f1.png');
    expect(rows[0]!.question).not.toContain('@asset/f2.png');
    expect(rows[0]!.question).not.toContain('@asset/f3.png');
    expect(rows[1]!.question).toContain('@asset/f2.png');
    expect(rows[2]!.question).toContain('@asset/f3.png');
});

it('does not treat numbered markdown headings like "# 24 期末压轴突破卷" as question 24', () => {
    const content = '第三部分\n\n# 24 期末压轴突破卷(一)\n\n1. 第一题内容\n\n2. 第二题内容';
    const rows = splitSheets([{name: 'exam.jpg', page: 1, content}], 'question');
    expect(rows.map(r => r.number)).not.toContain('24');
    expect(rows.some(r => r.number === '1')).toBe(true);
    expect(rows.some(r => r.number === '2')).toBe(true);
});

it('serializes plain-text items as raw markdown and excludes them from question numbering', () => {
    const header = draft('24', '# 24 期末压轴突破卷(一)', true);
    const q1 = draft('1', '题目一');
    const q2 = draft('2', '题目二');
    expect(serialize(header, false)).toBe('# 24 期末压轴突破卷(一)');
    expect(serialize(header, true)).toBe('# 24 期末压轴突破卷(一)');
    expect(numbering([header, q1, q2])).toEqual({repeated: new Set(), missing: []});
});
