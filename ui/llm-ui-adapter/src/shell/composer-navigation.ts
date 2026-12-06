import type {ComposerDraft, InputPlugin, InputPluginContext} from '@nestos/llm-ui';
import {Toast} from '@nestos/ui-common-adapter';
import {shouldSubmitMessage} from '@nestos/ui-common';
import type {EditorOptions} from '../contracts';

export function composerNavigation(navigation: EditorOptions['composerNavigation']): InputPlugin<InputPluginContext, ComposerDraft>[] {
    if (!navigation) return [];
    let context: InputPluginContext | undefined, lifetime = new AbortController(), busy = false;
    const reset = () => {lifetime.abort(); lifetime = new AbortController(); busy = false;};
    const intercept = (text: string): false | undefined => {
        const signal = lifetime.signal, revision = context?.getDraftRevision?.(), input = context;
        const action = navigation.resolve(text);
        if (!action) return;
        if (busy) return false;
        busy = true;
        void action(signal, () => {
            if (!signal.aborted && input?.getText() === text && input.getDraftRevision?.() === revision) input.setText('');
        }).catch(error => {
            if (!signal.aborted) Toast.error(error instanceof Error ? error.message : String(error));
        }).finally(() => {if (!signal.aborted) busy = false;});
        return false;
    };
    return [{
        id: 'host-conversation-navigation', priority: -100,
        activate(value) {context = value;},
        deactivate() {reset(); context = undefined;},
        setActive(active) {if (!active) reset();},
        onKeyDown(event) {
            if (!context || !shouldSubmitMessage(event) || intercept(context.getText()) !== false) return false;
            event.preventDefault();
            return true;
        },
        onBeforeSend: intercept,
    }];
}

export function navigationCommandEntries(navigation: EditorOptions['composerNavigation']) {
    return navigation?.commands.map(({name, description}) => ({id: name, name, description, revision: 0, kind: 'action' as const})) ?? [];
}
