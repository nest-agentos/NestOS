import type { Decision, DurableTaskProgram, TaskInputEvent } from '@nestos/durable-kernel';
import { acceptContext, complete } from '../execution/context';
import { receive, requestModel } from '../execution/model';
import { collect, initialize, workingCopy, type ExitBatch } from '../execution/state';
import { validateOutput } from '../output/validation';
import type { DurableAgentState as State, DurableChatOutput, DurableProgramInput } from './types';

type Step = Decision<State, DurableChatOutput>;

export class DurableChatProgram implements DurableTaskProgram<State, DurableProgramInput, DurableChatOutput> {
    readonly manifest;
    constructor(version: '1' | '2' = '1') { this.manifest = { kind: 'llm.chat', version }; }

    init(input: DurableProgramInput): Step {
        return initialize(input, this.manifest.version);
    }

    reduceExits(current: Readonly<State>, events: ExitBatch): Step | undefined {
        const state = workingCopy(current);
        if (state.phase === 'collecting') return collect(state, events, requestChat);
    }

    reduce(current: Readonly<State>, event: TaskInputEvent): Step {
        const state = workingCopy(current);
        const prepared = acceptContext<DurableChatOutput>(state, event);
        if (prepared) return prepared;
        if (state.phase === 'collecting') return collect(state, event, requestChat);
        return receive(state, event, reply => {
            const { message, value, actions } = reply;
            const checked = message.tool_calls?.length ? {} : validateOutput(state, reply, requestChat);
            if ('next' in checked) return checked;
            return complete(state, { message, usage: state.usage, finishReason: value.choices[0].finish_reason,
                ...checked }, actions);
        });
    }
}

function requestChat(state: State): Step {
    return requestModel(state, state.input.responseTools, true);
}
