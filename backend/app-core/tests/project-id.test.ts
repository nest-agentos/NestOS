import {expect, it} from 'vitest';
import {allocateProjectId, validateProjectId} from '../src/projects/project-id';

it('preserves the server prefix, reserves collision suffixes and honors explicit IDs', () => {
    expect(allocateProjectId('My Notes', ['NODE_1-my-notes'], undefined, 'node_1')).toBe('node_1-my-notes-2');
    expect(allocateProjectId('知识库', [], undefined, 'node_1')).toBe('node_1-project');
    expect(allocateProjectId('My Notes', [], 'custom', 'node_1')).toBe('custom');
    const base = allocateProjectId('n'.repeat(64), [], undefined, 's'.repeat(64));
    const collision = allocateProjectId('n'.repeat(64), [base], undefined, 's'.repeat(64));
    expect(validateProjectId(collision)).toHaveLength(64);
    expect(collision).toMatch(/^s{48}-n+-2$/);
});
it('allocates readable IDs with case-insensitive suffixes and rejects invalid explicit IDs', () => {
    expect(allocateProjectId('Notes', ['NOTES', 'notes-2'])).toBe('notes-3');
    expect(allocateProjectId('中文', [])).toBe('project');
    expect(allocateProjectId('Name', [], 'notes_2026')).toBe('notes_2026');
    for (const id of ['', '../notes', '-notes', 'a'.repeat(65), 'a2fdd384-d811-4be5-9922-30b9176c2798']) expect(() => validateProjectId(id)).toThrow();
    expect(() => allocateProjectId('Name', ['notes'], 'NOTES')).toThrow('already exists');
});
