import {escapeHTML, t} from '@nestos/common';

export interface MarkdownTaskItem {
    index: number;
    text: string;
    defaultChecked: boolean;
}

/** Extract interactive `- [ ]` / `- [x]` task items from Markdown text. */
export function extractMarkdownTasks(markdown: string): MarkdownTaskItem[] {
    const tasks: MarkdownTaskItem[] = [];
    for (const line of markdown.split(/\r?\n/)) {
        const match = /^\s*[-*+]\s+\[([ xX])\]\s+(.+)$/.exec(line);
        if (match) {
            tasks.push({index: tasks.length, text: match[2].trim(), defaultChecked: match[1].toLowerCase() === 'x'});
        }
    }
    return tasks;
}

function renderInline(raw: string): string {
    let text = escapeHTML(raw);
    text = text.replace(/`([^`]+)`/g, '<code>$1</code>');
    text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    text = text.replace(/\*([^*]+)\*/g, '<em>$1</em>');
    text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, url: string) => {
        if (url.startsWith('#/')) {
            return `<a class="superadmin__bb-md-link" href="${url}" data-bb-link>${label}</a>`;
        }
        if (/^https?:\/\//i.test(url)) {
            return `<a class="superadmin__bb-md-link" href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
        }
        return label;
    });
    return text;
}

function renderTable(lines: string[]): string {
    const cells = (line: string) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
    const header = cells(lines[0]);
    const rows = lines.slice(2).map(cells);
    const ths = header.map(cell => `<th>${renderInline(cell)}</th>`).join('');
    const trs = rows.map(row => `<tr>${row.map(cell => `<td>${renderInline(cell)}</td>`).join('')}</tr>`).join('');
    return `<div class="superadmin__bb-md-table-wrap"><table class="superadmin__bb-md-table"><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table></div>`;
}

/** Render safe HTML for blackboard Markdown with interactive task checkboxes and section actions. */
export function renderBlackboardMarkdown(
    markdown: string,
    checkedTasks: ReadonlySet<number>,
    interactive = true,
): string {
    const lines = markdown.split(/\r?\n/);
    const out: string[] = [];
    let i = 0;
    let taskIndex = 0;

    while (i < lines.length) {
        const line = lines[i];
        if (!line.trim()) {i++; continue;}

        if (line.trim().startsWith('```')) {
            const code: string[] = [];
            i++;
            while (i < lines.length && !lines[i].trim().startsWith('```')) {
                code.push(lines[i]);
                i++;
            }
            if (i < lines.length) i++;
            out.push(`<pre class="superadmin__bb-md-code"><code>${escapeHTML(code.join('\n'))}</code></pre>`);
            continue;
        }

        const heading = /^(#{1,4})\s+(.+)$/.exec(line);
        if (heading) {
            const level = heading[1].length;
            const titleText = heading[2].trim();
            const action = interactive && level <= 3
                ? `<button type="button" class="superadmin__bb-md-section-btn" data-bb-md-section="${escapeHTML(titleText)}" title="${escapeHTML(t('superadmin.blackboard.askSection'))}">${escapeHTML(t('superadmin.blackboard.askSectionShort'))}</button>`
                : '';
            out.push(`<h${level} class="superadmin__bb-md-h"><span>${renderInline(titleText)}</span>${action}</h${level}>`);
            i++;
            continue;
        }

        if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
            const tableLines = [line, lines[i + 1]];
            i += 2;
            while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
                tableLines.push(lines[i]);
                i++;
            }
            out.push(renderTable(tableLines));
            continue;
        }

        if (/^\s*>\s?/.test(line)) {
            const quote: string[] = [];
            while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
                quote.push(lines[i].replace(/^\s*>\s?/, ''));
                i++;
            }
            out.push(`<blockquote class="superadmin__bb-md-quote">${renderInline(quote.join(' '))}</blockquote>`);
            continue;
        }

        if (/^\s*[-*+]\s+/.test(line)) {
            const items: string[] = [];
            while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
                const task = /^\s*[-*+]\s+\[([ xX])\]\s+(.+)$/.exec(lines[i]);
                if (task && interactive) {
                    const idx = taskIndex++;
                    const checked = checkedTasks.has(idx);
                    items.push(`<li class="superadmin__bb-md-task"><label><input type="checkbox" data-bb-md-task="${idx}"${checked ? ' checked' : ''}><span>${renderInline(task[2].trim())}</span></label></li>`);
                } else {
                    items.push(`<li>${renderInline(lines[i].replace(/^\s*[-*+]\s+/, ''))}</li>`);
                }
                i++;
            }
            out.push(`<ul class="superadmin__bb-md-list">${items.join('')}</ul>`);
            continue;
        }

        const para: string[] = [];
        while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s|```|\s*>\s?|\s*[-*+]\s+)/.test(lines[i])) {
            para.push(lines[i]);
            i++;
        }
        out.push(`<p class="superadmin__bb-md-p">${renderInline(para.join(' '))}</p>`);
    }
    return out.join('');
}
