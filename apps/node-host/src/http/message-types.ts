import type {IncomingMessage as Http1Request, ServerResponse as Http1Response} from 'node:http';
import type {Http2ServerRequest, Http2ServerResponse} from 'node:http2';

export type IncomingMessage = Http1Request | Http2ServerRequest;
export type ServerResponse = Http1Response | Http2ServerResponse;

/** Both compatibility responses accept a string with the default UTF-8 encoding. */
export function writeText(response: {write(chunk: string): boolean}, chunk: string): boolean {
    return response.write(chunk);
}
