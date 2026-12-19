import {deferredUI} from './deferred-ui.mjs';

// Only combine helpers consumed in the same phase. Keep route entry points, CSS,
// domain editors and independently loaded capabilities under Rollup's control.
const groups = [
    ['core-base', /\/shared\/common\/src\/utils\/(?:filename|file-text|digest|utils|harness-session-title|error-details|MarkdownUtils)\.ts$/],
    ['core-base', /\/shared\/common\/src\/i18n\/(?:file-icons|icons)\.ts$/],
    ['core-base', /\/shared\/app-contracts\/src\/(?:host-extensions|vfs\/resource-reference|projects\/selectors)\.ts$/],
    ['shell-navigation', /\/app-shell\/src\/navigation\/(?:assistant-actions|page-history|mobile-workspace-view|navigation-visibility|start-page)\.ts$/],
    ['shell-navigation', /\/app-shell\/src\/(?:workspaces\/layout|workbench\/navigation-filters|config\/(?:templates|file-registry)|browser\/file-format)\.ts$/],
    ['chat-models', /\/kernel-adapters\/src\/llm-management\/contracts\/(?:model-defaults|context-binding|connection)\.ts$/],
    ['chat-input', /\/llm-ui-adapter\/src\/components\/input\/(?:HelpPanel|SkillPanel|plugins\/MentionPlugin)\.ts$/],
    ['chat-input', /\/llm-ui-adapter\/src\/(?:independent\/session-targets|shell\/AgentProvider|shell\/drafts\/session-draft-data)\.ts$/],
    ['conversation-details', /\/llm-ui-adapter\/src\/(?:native-interactions|independent\/(?:message-state|message-markdown)|components\/instruction-queue-labels|utils\/verified-content)\.ts$/],
    ['conversation-details', /\/llm-ui-adapter\/src\/shell\/(?:editable-chat-title|chat-execution-draft|conversation-budget|conversation-usage|conversation-metrics|harness-cost)\.ts$/],
];

export function startupChunk(id, {getModuleInfo}) {
    const feature = deferredUI(id, getModuleInfo(id)?.exports);
    if (['settings-base', 'project-settings', 'manifest-codec', 'tag-editor', 'voice'].includes(feature)) return feature;
    if (id.includes('/node_modules/yaml/')) return 'yaml';
    if (id.includes('/node_modules/js-yaml/')) return 'js-yaml';
    if (id.endsWith('/common/src/i18n/zh-CN.ts')) return 'locale-zh';
    return groups.find(([, match]) => match.test(id))?.[0];
}
