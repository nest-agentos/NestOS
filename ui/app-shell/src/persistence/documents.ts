import {READING_BACKGROUND_DOCUMENT} from '@nestos/common';
export const UI_LOCALE_DOCUMENT = 'locale';
export const APPLICATION_UI_DOCUMENTS = ['theme', UI_LOCALE_DOCUMENT, 'nestos_assistant_menu_v1', READING_BACKGROUND_DOCUMENT];
export const SETTINGS_UI_SCOPE = 'settings-workspace';
export const SESSION_BROWSER_SCOPE = 'session-browser:v1:admin';
export const EXECUTOR_USAGE_DOCUMENT = 'mindos_executor_usage_v1';
export const RESOURCE_TAGS_DOCUMENT = 'nestos_resource_tags_v1';
export const INITIAL_NATIVE_CHAT_DOCUMENTS = ['theme', UI_LOCALE_DOCUMENT, `${SESSION_BROWSER_SCOPE}.ui`, READING_BACKGROUND_DOCUMENT];
export const INITIAL_CHAT_DOCUMENTS = [...INITIAL_NATIVE_CHAT_DOCUMENTS, EXECUTOR_USAGE_DOCUMENT, 'nestos_assistant_menu_v1'];
