import {t} from '@nestos/common';
import {TagEditorPopover} from '@nestos/workbench-ui';
import type {ResourceTagMeta, ResourceTagStore} from './resource-tags';

export interface OpenTagEditorOptions {
    store: ResourceTagStore;
    resourceKey: string;
    resourceTitle: string;
    meta?: ResourceTagMeta;
    systemTags?: readonly string[];
    onError?(error: unknown): void;
}

export interface OpenBulkTagEditorOptions {
    store: ResourceTagStore;
    resourceKeys: readonly string[];
    metas?: readonly ResourceTagMeta[];
    systemTags?: readonly string[];
    onError?(error: unknown): void;
}

/** Open TagEditorPopover for a multi-selection with tri-state common/partial tags. */
export async function openBulkResourceTagEditor(options: OpenBulkTagEditorOptions): Promise<void> {
    if (!options.resourceKeys.length) return;
    await options.store.ensureLoaded();
    const {common, partial} = options.store.tagDistribution(options.resourceKeys);
    const popover = new TagEditorPopover({
        resourceTitle: t('workbench.tags.bulkResourceTitle', {count: options.resourceKeys.length}),
        systemTags: options.systemTags,
        selectedTags: common,
        partialTags: partial,
        availableTags: options.store.allUserTags(),
        labels: {...editorLabels(), partialHint: t('workbench.tags.partialHint')},
        onSave: async (_tags, delta) => {
            try { await options.store.updateTagsBatch(options.resourceKeys, {add: delta.add, remove: delta.remove}, options.metas); }
            catch (error) { options.onError?.(error); throw error; }
        },
    });
    popover.open();
}

function editorLabels() {
    return {
        title: t('workbench.tags.editorTitle'),
        placeholder: t('workbench.tags.editorPlaceholder'),
        systemTagsLabel: t('workbench.tags.systemTags'),
        selectedTagsLabel: t('workbench.tags.selectedTags'),
        suggestionsLabel: t('workbench.tags.suggestions'),
        createLabel: (tag: string) => t('workbench.tags.createTag', {tag}),
        emptySuggestions: t('workbench.tags.emptySuggestions'),
        save: t('project.save'),
        cancel: t('project.cancel'),
        removeTag: (tag: string) => t('workbench.tags.removeTag', {tag}),
    };
}

/** Open the reusable TagEditorPopover wired to the host ResourceTagStore. */
export async function openResourceTagEditor(options: OpenTagEditorOptions): Promise<void> {
    await options.store.ensureLoaded();
    const popover = new TagEditorPopover({
        resourceTitle: options.resourceTitle,
        systemTags: options.systemTags,
        selectedTags: options.store.getTags(options.resourceKey),
        availableTags: options.store.allUserTags(),
        labels: editorLabels(),
        onSave: async tags => {
            try { await options.store.setTags(options.resourceKey, tags, options.meta); }
            catch (error) { options.onError?.(error); throw error; }
        },
    });
    popover.open();
}
