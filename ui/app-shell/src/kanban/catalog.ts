import type {KanbanBoardSummary, KanbanClient} from '@nestos/kanban/contracts';

/** Share concurrent reads within one workspace; never retain settled or failed results. */
export function shareKanbanCatalog(service?: KanbanClient, initial?: () => KanbanBoardSummary[] | undefined): KanbanClient | undefined {
    if (!service) return;
    let pending: ReturnType<KanbanClient['catalog']> | undefined;
    let navigation: ReturnType<KanbanClient['catalog']> | undefined;
    const catalog = (boardId?:string,view?:'navigation') => view==='navigation'&&boardId===undefined
        ? navigation ??= Promise.resolve().then(()=>initial?.()??service.catalog(undefined,view)).finally(()=>{navigation=undefined;})
        : boardId===undefined
        ? pending ??= Promise.resolve().then(() => initial?.() ?? service.catalog()).finally(() => {pending = undefined;})
        : view?service.catalog(boardId,view):service.catalog(boardId);
    return new Proxy(service, {get(target, key) {
        if (key === 'catalog') return catalog;
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
    }});
}
