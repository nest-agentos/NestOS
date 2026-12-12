import type { DurableAgentInput } from '../durable/types';

type Checked = { issue?: string; outputs?: import('../durable/types').DurableChatOutput['outputs'] };

export function checkContent(input: DurableAgentInput, content: unknown): Checked {
    const format = input.responseFormat, schema = outputSchema(input);
    if ((!format || format.type === 'text') && schema === undefined) return {};
    if (typeof content !== 'string') return { issue: 'response content must be text for structured output' };
    let value: import('@nestos/durable-kernel').JsonValue;
    try { value = JSON.parse(content); }
    catch { return { issue: 'response is not valid JSON' }; }
    const checked: Checked = {};
    if (schema !== undefined) checked.outputs = { result: { content: value, type: 'json' } };
    if (format?.type === 'json_object' && !isRecord(value)) checked.issue = 'response must be a JSON object';
    else if (schema !== undefined) checked.issue = validateSchemaValue(value, schema, '$');
    return checked;
}

export function outputSchema(input: DurableAgentInput): Record<string, unknown> | boolean | undefined {
    if (input.outputValidation?.schema !== undefined) return input.outputValidation.schema;
    return input.responseFormat?.type === 'json_schema' ? input.responseFormat.json_schema.schema : undefined;
}

export function validateSchemaValue(value: unknown, schema: Record<string, unknown> | boolean, path: string): string | undefined {
    if (schema === true) return undefined;
    if (schema === false) return `${path}: value is forbidden`;
    const type = schema.type;
    if (typeof type === 'string' && !matchesType(value, type)) return `${path} must be ${type}`;
    return validateConstraints(value, schema, path);
}

function validateConstraints(value: unknown, schema: Record<string, unknown>, path: string): string | undefined {
    if (Array.isArray(schema.enum) && !schema.enum.some(item => JSON.stringify(item) === JSON.stringify(value))) {
        return `${path} is not one of the allowed values`;
    }
    if (typeof value === 'number') return validateNumber(value, schema, path);
    if (typeof value === 'string') return validateStringValue(value, schema, path);
    if (isRecord(value)) return validateObjectValue(value, schema, path);
    if (Array.isArray(value)) return validateItems(value, schema.items, path);
}

function validateNumber(value: number, schema: Record<string, unknown>, path: string) {
    if (!Number.isFinite(value) || (typeof schema.minimum === 'number' && value < schema.minimum)
        || (typeof schema.maximum === 'number' && value > schema.maximum)) return `${path} is outside the numeric range`;
}

function validateItems(value: unknown[], items: unknown, path: string): string | undefined {
    if (!(isRecord(items) || typeof items === 'boolean')) return;
    for (let index = 0; index < value.length; index++) {
        const issue = validateSchemaValue(value[index], items, `${path}[${index}]`);
        if (issue) return issue;
    }
    return undefined;
}

function validateStringValue(value: string, schema: Record<string, unknown>, path: string): string | undefined {
    const length = typeof schema.minLength === 'number' || typeof schema.maxLength === 'number' ? codePoints(value) : 0;
    if (typeof schema.minLength === 'number' && length < schema.minLength) return `${path} is shorter than minLength`;
    if (typeof schema.maxLength === 'number' && length > schema.maxLength) return `${path} is longer than maxLength`;
    if (typeof schema.pattern !== 'string') return undefined;
    try { return new RegExp(schema.pattern, 'u').test(value) ? undefined : `${path} does not match pattern`; }
    catch { return `${path}: invalid schema pattern`; }
}

function validateObjectValue(value: Record<string, unknown>, schema: Record<string, unknown>, path: string): string | undefined {
    const required = Array.isArray(schema.required) ? schema.required.map(String) : [];
    for (const key of required) if (!Object.hasOwn(value, key)) return `${path}.${key} is required`;
    return validateProperties(value, schema, path);
}

function validateProperties(value: Record<string, unknown>, schema: Record<string, unknown>, path: string): string | undefined {
    const properties = isRecord(schema.properties) ? schema.properties : {};
    for (const [key, item] of Object.entries(value)) {
        const declared = Object.hasOwn(properties, key);
        if (!declared && schema.additionalProperties === false) return `${path}: unexpected property`;
        const child = declared ? properties[key] : schema.additionalProperties;
        if (isRecord(child) || typeof child === 'boolean') {
            const issue = validateSchemaValue(item, child, declared ? `${path}.${key}` : `${path}.[additional-property]`);
            if (issue) return issue;
        }
    }
    return undefined;
}

function matchesType(value: unknown, type: string): boolean {
    if (type === 'object') return isRecord(value);
    if (type === 'array') return Array.isArray(value);
    if (type === 'null') return value === null;
    if (type === 'integer') return Number.isInteger(value);
    if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
    return typeof value === type;
}

function codePoints(value: string): number {
    let count = 0;
    for (const _ of value) count++;
    return count;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
