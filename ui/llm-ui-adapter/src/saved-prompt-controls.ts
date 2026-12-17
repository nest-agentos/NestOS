import type {SessionViewBinding} from './session-editor';

export function savedPromptControls(deps: SessionViewBinding) {
    const promptPort = () => {
        const port = (deps.sessionManager ?? deps.resolveSessionView?.())?.promptHistory;
        if (!port) throw Object.assign(new Error('Saved prompt storage unavailable'), {code: 'PROMPT_STORAGE_UNAVAILABLE'});
        return port;
    };
    return {listSaved: () => promptPort().listSaved(), savePrompt: (text: string, operationId: string) => promptPort().savePrompt(text, operationId)};
}
