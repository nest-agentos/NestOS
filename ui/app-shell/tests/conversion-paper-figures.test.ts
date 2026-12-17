import {expect, it} from 'vitest';
import {attachFigures} from '../src/browser/conversion/questions/paper';
import type {Draft} from '../src/browser/conversion/questions/draft';

function draft(number: string, question: string): Draft {
    return {id: number, number, page: 1, source: 'exam.jpg', question, answer: '', explanation: '', cause: '', attempt: '', original: question};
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
