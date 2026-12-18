/** NestOS default grants; capability contracts never choose host tool access. */
export const SESSION_BLACKBOARD_TOOL_IDS = Object.freeze([
    'session_blackboard_publish', 'session_blackboard_list', 'session_blackboard_remove', 'session_blackboard_read',
] as const);
export const SESSION_ARTIFACT_TOOL_IDS = Object.freeze(['artifact_publish','artifact_list','artifact_read'] as const);
export const SESSION_HANDOFF_TOOL_IDS=Object.freeze(['kanban_list_targets','kanban_propose_handoff','kanban_read_linked_status'] as const);
export const DEFAULT_HARNESS_TOOL_IDS: readonly string[] = Object.freeze(['Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash', ...SESSION_BLACKBOARD_TOOL_IDS, ...SESSION_ARTIFACT_TOOL_IDS,...SESSION_HANDOFF_TOOL_IDS]);
