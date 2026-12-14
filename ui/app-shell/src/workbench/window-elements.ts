import {t} from '@nestos/common';
import {createPagination} from '@nestos/vfs-ui';
import type {WorkbenchWindows} from './windows';

/** Each tab strip owns its nodes, even when the backing window belongs to another workspace. */
export class WindowElements {
    private nodes = new WeakMap<object, {inputs: unknown[]; node: HTMLElement}>();
    private previous?: typeof this.nodes;

    /** Release nodes outside the current viewport or page. */
    collect(render: () => HTMLElement[]): HTMLElement[] {
        this.previous = this.nodes;
        this.nodes = new WeakMap();
        try { return render(); }
        finally { this.previous = undefined; }
    }

    get(key: object, inputs: unknown[], create: () => HTMLElement): HTMLElement {
        const previous = (this.previous ?? this.nodes).get(key);
        const node = previous && inputs.length === previous.inputs.length && inputs.every((value, index) => value === previous.inputs[index]) ? previous.node : create();
        this.nodes.set(key, {inputs, node});
        return node;
    }
}

/** Leave unchanged controls mounted so that focus and pointer targets survive updates. */
export function reconcileWindows(container: HTMLElement, nodes: HTMLElement[]): void {
    const remaining = new Set(nodes);
    for (const child of Array.from(container.children)) if (!remaining.has(child as HTMLElement)) child.remove();
    let next = container.firstElementChild;
    for (const node of nodes) {
        if (node === next) next = node.nextElementSibling;
        else container.insertBefore(node, next);
    }
}

const pageSize = 100;

export class WindowPages {
    private page = 1;
    private query = '';
    private sort = '';
    private pager?: ReturnType<typeof createPagination>;

    constructor(private readonly update: () => void) {}

    slice<T extends {title: string}>(rows: T[], controls: HTMLElement[], registry: WorkbenchWindows): T[] {
        if (this.query !== registry.query || this.sort !== registry.sort) this.page = 1;
        this.query = registry.query;
        this.sort = registry.sort;
        if (rows.length <= pageSize) {this.page = 1; return rows;}
        const filtered = rows.filter(row => registry.matches(row));
        const pages = Math.ceil(filtered.length / pageSize);
        this.page = Math.max(1, Math.min(this.page, pages));
        if (pages > 1) {
            const pager = this.pager ??= createPagination({
                label: t('workbench.page'), previous: t('workbench.previousPage'), next: t('workbench.nextPage'),
                turn: delta => this.jump(this.page + delta), jump: page => this.jump(page),
            });
            pager.update({page: this.page, pages, label: String(filtered.length)});
            controls.push(pager.element);
        }
        return filtered.slice((this.page - 1) * pageSize, this.page * pageSize);
    }

    private jump(page: number): void {
        this.page = page;
        this.update();
    }

    destroy(): void { this.pager?.destroy(); }
}
