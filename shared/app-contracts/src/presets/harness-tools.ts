/** NestOS default grants; capability contracts never choose host tool access. */
export const SESSION_BLACKBOARD_TOOL_IDS = Object.freeze([
    'session_blackboard_publish', 'session_blackboard_list', 'session_blackboard_remove', 'session_blackboard_read',
] as const);
export const DEFAULT_HARNESS_TOOL_IDS: readonly string[] = Object.freeze(['Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash', ...SESSION_BLACKBOARD_TOOL_IDS]);
