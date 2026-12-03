import {expect, it} from 'vitest';
import {SuperadminPluginRegistry, type SuperadminPlugin} from '../src';

type Tool = {id: string; run(): number};
const notes = {id: 'notes', tools: [{id: 'note_activity', run: () => 1}]} satisfies SuperadminPlugin<Tool>;
const mail = {id: 'mail', tools: [{id: 'mail_query', run: () => 2}]} satisfies SuperadminPlugin<Tool>;

it('lists registered tools and looks up their unchanged definitions', () => {
    const plugins = new SuperadminPluginRegistry([notes]);
    plugins.register(mail);
    expect(plugins.tools).toEqual([...notes.tools, ...mail.tools]);
    expect(plugins.getTool('mail_query')?.run()).toBe(2);
    expect(plugins.getTool('missing')).toBeUndefined();
});

it('rejects repeated plugin IDs without adding their tools', () => {
    const plugins = new SuperadminPluginRegistry([notes]);
    expect(() => plugins.register({...mail, id: notes.id})).toThrow('Duplicate superadmin plugin ID: notes');
    expect(plugins.tools).toEqual(notes.tools);
});

it('rejects repeated tool IDs within or across plugins without partial registration', () => {
    const plugins = new SuperadminPluginRegistry([notes]);
    expect(() => plugins.register({...mail, tools: [...mail.tools, ...notes.tools]})).toThrow('Duplicate superadmin tool ID: note_activity');
    expect(() => plugins.register({...mail, tools: [...mail.tools, ...mail.tools]})).toThrow('Duplicate superadmin tool ID: mail_query');
    expect(plugins.getTool('mail_query')).toBeUndefined();
    plugins.register(mail);
    expect(plugins.tools).toHaveLength(2);
});

it('registers action handlers and rejects a conflicting module without exposing any of its tools', () => {
    const action = {id: 'notifications.mark_read', inspect: async () => ({revision: 'false', title: 'Notification'})};
    const plugins = new SuperadminPluginRegistry<Tool, typeof action>([{id: 'notifications', actions: [action]}]);
    expect(plugins.getAction(action.id)).toBe(action);
    expect(() => plugins.register({...mail, actions: [action]})).toThrow('Duplicate superadmin action ID: notifications.mark_read');
    expect(plugins.getTool('mail_query')).toBeUndefined();
    plugins.register(mail);
    expect(plugins.tools).toEqual(mail.tools);
});
