import { describe, expect, it } from 'vitest';
import { measureContextUsage } from './usage';

describe('measureContextUsage', () => {
    it('attributes bytes to categories and totals the request', () => {
        const usage = measureContextUsage({ model: 'm', tools: [{ type: 'function', function: { name: 'a' } }], messages: [
            { role: 'system', content: 'rules' }, { role: 'system', content: '<skill name="x">' },
            { role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' }, { role: 'tool', content: 'result' }] });
        expect(usage.systemPrompt).toBeGreaterThan(0);
        expect(usage.skills).toBeGreaterThan(0);
        expect(usage.toolDefinitions).toBeGreaterThan(0);
        expect(usage.history).toBeGreaterThan(0);
        expect(usage.toolResults).toBeGreaterThan(0);
        expect(usage.total).toBeGreaterThanOrEqual(usage.systemPrompt + usage.toolDefinitions + usage.history + usage.toolResults + usage.skills);
    });
});

it('totals actual UTF-8 JSON bytes and prefers provenance over content guesses', () => {
    const request = {model:'m',messages:[
        {role:'system',tags:['context-project'],content:'# skill: 你好'},
        {role:'system',tags:['context-skill-index'],content:'index'},
        {role:'system',tags:['context-skill'],content:'rules'},
        {role:'user',content:'a'}, {role:'user',content:'b'}],
        tools:[{function:{name:'mcp__srv__lookup'}}]};
    const usage = measureContextUsage(request);
    expect(usage.total).toBe(new TextEncoder().encode(JSON.stringify(request)).length);
    for (const key of ['project','skills','skillIndex','currentInput','history','mcpDefinitions'] as const)
        expect(usage[key]).toBeGreaterThan(0);
    expect(usage.systemPrompt).toBe(0);
});
