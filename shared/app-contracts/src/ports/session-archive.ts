/** Host-only storage in the authenticated account's private home. */
export interface SessionArchiveFiles {
    write(id: readonly string[], yaml: string): Promise<{filename: string; digest: string}>;
    verify(id: readonly string[], digest: string): Promise<boolean>;
}
