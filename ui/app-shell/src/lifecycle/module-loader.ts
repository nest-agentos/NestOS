/** Share concurrent imports. A failed speculative load must not poison the editor factory. */
export function moduleLoader<T>(load: () => Promise<T>) {
    let pending: Promise<T> | undefined;
    return () => pending ??= load().catch(error => {
        pending = undefined;
        throw error;
    });
}
