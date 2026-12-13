import {t} from '@nestos/common';
import type {ConversationSnapshot} from '../contracts';
import {conversationBudgetRows} from './conversation-metrics';
import {conversationUsage} from './conversation-usage';

type Read = () => ConversationSnapshot | undefined;
const sources = new WeakMap<Document, HarnessCosts>();

export function harnessCosts(owner: Document): HarnessCosts {
    let source = sources.get(owner);
    if (!source) sources.set(owner, source = new HarnessCosts());
    return source;
}

/** Borrow open views only. Never retain message history or start a remote read. */
class HarnessCosts extends EventTarget {
    private readonly views = new Set<Read>();

    update(read: Read): void {
        this.views.add(read);
        this.dispatchEvent(new Event('change'));
    }

    remove(read: Read): void {
        if (this.views.delete(read)) this.dispatchEvent(new Event('change'));
    }

    render(root: HTMLElement): void {
        const rows: HTMLElement[] = [];
        for (const read of this.views) {
            const state = read();
            if (state?.sessionId) rows.push(sessionRow(state));
        }
        root.replaceChildren(...(rows.length ? rows : [t('settings.cost.harnessEmpty')]));
    }
}

function sessionRow(state: ConversationSnapshot): HTMLElement {
    const row = document.createElement('section'), title = document.createElement('strong');
    title.textContent = [state.executedModel?.modelId, state.sessionId].filter(Boolean).join(' · ');
    row.style.overflowWrap = 'anywhere';
    row.append(title);
    const usage = document.createElement('p');
    usage.textContent = conversationUsage(state) || t('harness.usageUnknown');
    row.append(usage);
    for (const [label, value] of conversationBudgetRows(state)) {
        const line = document.createElement('p');
        line.style.whiteSpace = 'pre-line';
        line.textContent = label + ' · ' + value;
        row.append(line);
    }
    return row;
}
