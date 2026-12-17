// @vitest-environment jsdom
import {afterEach, expect, it, vi} from 'vitest';
import {FlowCommand} from '@nestos/llm-flow/contracts';
import {openSessionFlowOutputs} from './session-output';

const events = vi.hoisted(() => ({loaded: vi.fn(), open: vi.fn(), destroy: vi.fn()}));
vi.mock('../components/DagWorkbench', () => {
    events.loaded();
    return {DagWorkbench: class {openRun = events.open; destroy = events.destroy;}};
});

function mount(hasRun: boolean) {
    const signal = new AbortController();
    HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new Event('close')); };
    const execute = vi.fn(async (name: string) => name === FlowCommand.RunList
        ? (hasRun ? [{taskId:'r', sessionId:'s', name:'run', status:'succeeded', createdAt:1}] : [])
        : {currentBranch:'main',branches:[{name:'main',taskIds:['r']}]});
    openSessionFlowOutputs({execute} as never, 's', signal.signal);
    return signal;
}

afterEach(() => {document.querySelector('dialog')?.close(); vi.clearAllMocks();});

it('does not evaluate the graph for an empty list and releases the selected graph on close', async () => {
    const empty = mount(false);
    await vi.waitFor(() => expect(document.querySelector('[data-error]')?.textContent).toBeTruthy());
    expect(events.loaded).not.toHaveBeenCalled();
    empty.abort();
    const active = mount(true);
    await vi.waitFor(() => expect(events.open).toHaveBeenCalledWith('r','s'));
    expect(events.loaded).toHaveBeenCalledTimes(1);
    active.abort();
    expect(events.destroy).toHaveBeenCalledTimes(1);
    expect(document.querySelector('dialog')).toBeNull();
});

it('ignores reads that finish after the view closes', async () => {
    mount(true).abort();
    await vi.dynamicImportSettled();
    expect(events.open).not.toHaveBeenCalled();
});
