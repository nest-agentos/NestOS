export function isTransportInterrupted(error: unknown): boolean {
    const code = (error as {code?: string} | undefined)?.code;
    return code === 'HTTP_CONNECTION_LOST' || code === 'HTTP_RESPONSE_READ_FAILED';
}
