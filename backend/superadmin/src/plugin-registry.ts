type Identity = {readonly id: string};

export interface SuperadminPlugin<Tool extends Identity, Action extends Identity = never> {
    readonly id: string;
    readonly tools?: readonly Tool[];
    readonly actions?: readonly Action[];
    readonly instructions?: readonly string[];
}

export interface SuperadminActionHandler<Id extends string, Target, Proposal, Item> {
    id: Id;
    inspect(target: Target): Promise<{revision: string | number; title: string}>;
    apply(proposal: Proposal, item: Item): Promise<Item>;
}

export class SuperadminPluginRegistry<Tool extends Identity, Action extends Identity = never> {
    private readonly pluginIds = new Set<string>();
    private readonly toolIndex = new Map<string, Tool>();
    private readonly actionIndex = new Map<string, Action>();

    constructor(plugins: readonly SuperadminPlugin<Tool, Action>[] = []) {
        for (const plugin of plugins) this.register(plugin);
    }

    get tools(): readonly Tool[] {
        return [...this.toolIndex.values()];
    }

    getTool(id: string): Tool | undefined {
        return this.toolIndex.get(id);
    }

    getAction(id: string): Action | undefined {
        return this.actionIndex.get(id);
    }

    register(plugin: SuperadminPlugin<Tool, Action>): void {
        requireId(plugin.id, 'plugin');
        if (this.pluginIds.has(plugin.id)) throw new Error(`Duplicate superadmin plugin ID: ${plugin.id}`);
        const tools = validateAdditions(this.toolIndex, plugin.tools, 'tool');
        const actions = validateAdditions(this.actionIndex, plugin.actions, 'action');
        this.pluginIds.add(plugin.id);
        for (const [id, tool] of tools) this.toolIndex.set(id, tool);
        for (const [id, action] of actions) this.actionIndex.set(id, action);
    }
}

function validateAdditions<T extends Identity>(registered: Map<string, T>, entries: readonly T[] | undefined, kind: 'tool' | 'action') {
    const additions = new Map<string, T>();
    for (const entry of entries ?? []) {
        requireId(entry.id, kind);
        if (registered.has(entry.id) || additions.has(entry.id)) throw new Error(`Duplicate superadmin ${kind} ID: ${entry.id}`);
        additions.set(entry.id, entry);
    }
    return additions;
}

function requireId(id: string, kind: 'plugin' | 'tool' | 'action'): void {
    if (typeof id !== 'string' || !id || id.trim() !== id) throw new TypeError(`Invalid superadmin ${kind} ID`);
}
