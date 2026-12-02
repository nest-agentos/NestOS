export interface EditorFileAsset {
    name: string;
    size?: number;
    createdAt: number;
}

export interface EditorFileAssets {
    read(path: string, name: string, signal?: AbortSignal): Promise<ArrayBuffer | null>;
    upload?(path: string, name: string, content: ArrayBuffer): Promise<{name: string}>;
    prune?(path: string): Promise<number>;
    list(path: string, signal?: AbortSignal): Promise<readonly EditorFileAsset[]>;
    remove?(path: string, names: readonly string[]): Promise<void>;
}

/** File operations for editors hosted independently of a filesystem view. */
export interface EditorFileResource {
    stat(path: string, signal?: AbortSignal): Promise<{createdAt: number; modifiedAt: number} | null>;
    rename?(path: string, title: string): Promise<{path: string; title: string}>;
    /** Read an image relative to the current document's authorized mount. */
    readDocumentImage?(path: string, reference: string, signal: AbortSignal): Promise<{data: ArrayBuffer; mimeType: string}>;
    assets?: EditorFileAssets;
}
