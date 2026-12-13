// Minecraft Server List Ping, by hand over Node's built-in `net`. No
// dependency: the protocol is a handful of varints and one JSON blob, and a
// socket and a JSON parser are both already in the standard library.
//
// Server-side only. There is no browser equivalent — the protocol is raw TCP,
// not HTTP, so a page that wants this number has to ask a Node process for it.

import {Socket} from 'node:net';

import {displayAddress, resolveEndpoint, type ServerEndpoint} from './address.js';
import {handshakePacket, readStatusResponse, statusRequestPacket} from './protocol.js';
import {parseStatusPayload, type ServerStatus} from './status.js';
import {decodeVarInt} from './varint.js';

// A couple of seconds. A caller almost always renders "offline" until told
// otherwise, so a slow server costs nothing but this timer — and a player
// staring at a server list would have given up by now anyway.
export const PING_TIMEOUT_MS = 2000;

// A status response is a few hundred bytes; a favicon pushes it to a few
// kilobytes. Anything beyond this is a peer that is not answering the protocol,
// and reading it unbounded would be a memory sink on a socket somebody else
// controls.
export const MAX_RESPONSE_BYTES = 262144;

// Why a ping did not produce a status. The split that matters to a caller is
// "there is nothing there to talk to" (`unreachable`, `timeout`) versus "there
// is something there and it is not speaking this protocol" (`malformed`) — the
// first is an ordinary offline server, the second is usually a wrong port.
export type PingFailureReason =
    // The address could not be parsed into a host and port at all, or the
    // explicit `port` argument is not a usable port. No socket was opened.
    | 'invalid-address'
    // Refused, unresolvable, or closed before it answered.
    | 'unreachable'
    // No status arrived within the timeout. The one deadline starts before the
    // connect and is not extended by data, so a host that swallows the
    // connection lands here too, and so does a peer that trickles its answer,
    // not just a server that accepts the socket and then says nothing.
    | 'timeout'
    // Answered, but not with a Server List Ping status.
    | 'malformed';

export class PingError extends Error {
    readonly reason: PingFailureReason;

    constructor(reason: PingFailureReason, message: string, options?: {cause?: unknown}) {
        super(message);
        this.name = 'PingError';
        this.reason = reason;
        if (options && 'cause' in options) {
            // Assigned rather than passed to super() so this compiles and runs
            // on targets predating ES2022 error causes.
            (this as {cause?: unknown}).cause = options.cause;
        }
    }
}

export interface PingOptions {
    // One deadline covers connect, write and read together: the question a ping
    // answers is "can a player connect right now", and a server that accepts a
    // socket and then says nothing fails it just as surely as a refusal. It is
    // not an idle timer, so a peer cannot hold the ping open by trickling bytes.
    timeoutMs?: number;
    // Hard ceiling on the bytes read from the peer before giving up. A packet
    // whose length header declares more is refused as soon as the header
    // arrives, without waiting for the rest.
    maxResponseBytes?: number;
}

export interface PingSuccess extends ServerStatus {
    online: true;
    host: string;
    port: number;
    // The address as a player should type it: the port is dropped when it is
    // the default one their client would assume.
    address: string;
    // Round trip from opening the socket to holding a parsed status, in
    // milliseconds. Includes the TCP handshake, so it is a fair proxy for what
    // a player's connection will feel like, not just server-side think time.
    latencyMs: number;
    // The status JSON exactly as the server sent it, for fields this package
    // does not model. Servers put all sorts of things here.
    raw: unknown;
}

export interface PingFailure {
    online: false;
    // The endpoint that was pinged, exactly as a success would report it, so a
    // log line can say which server failed. Null only for `invalid-address`,
    // where no endpoint could be resolved to name.
    host: string | null;
    port: number | null;
    address: string | null;
    reason: PingFailureReason;
    // The underlying failure, kept rather than discarded: `reason` is what a
    // caller branches on, this is what they put in a log line.
    error: PingError;
}

export type PingOutcome = PingSuccess | PingFailure;

// Either option counts as omitted unless it is a positive finite number. `??`
// alone only catches undefined and null, and each value it lets through breaks
// a bound: Node fires a timer after 1ms when its delay is 0, NaN, negative or
// Infinity, which would report every server as timed out before it could
// answer; a string is only a delay by coercion; and a NaN ceiling is never
// exceeded.
const usableOr = (value: unknown, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;

// The longest delay a Node timer holds. Past it the timer fires after 1ms
// instead, so a longer deadline waits this long rather than not at all.
const MAX_TIMER_MS = 2147483647;

const asPingError = (error: unknown, reason: PingFailureReason): PingError => {
    if (error instanceof PingError) {
        return error;
    }
    const message = error instanceof Error ? error.message : String(error);
    return new PingError(reason, message, {cause: error});
};

// A caller's argument as text for an error message. A template literal throws
// a TypeError on a Symbol, on an object with no prototype, and on one whose
// `toString` throws — and `ping()` quotes the rejected argument before its
// `try`, so a throw here would reject the promise documented never to reject.
const printable = (value: unknown): string => {
    try {
        return String(value);
    } catch {
        return `[unprintable ${typeof value}]`;
    }
};

// The endpoint as error messages name it. `display` when it carries text;
// otherwise the same text rebuilt from `host` and `port`, which is what
// `display` is derived from. `{host, port}` is the shape plain JS writes by
// hand, and a log line naming it "undefined" leaves no server to look at. An
// endpoint with neither keeps its `display` as printed, whatever it is.
const describeEndpoint = (endpoint: unknown): string => {
    const {host, port, display} = (endpoint ?? {}) as {host?: unknown; port?: unknown; display?: unknown};
    if (typeof display === 'string' && display !== '') {
        return display;
    }
    if (typeof host === 'string' && host !== '' && typeof port === 'number') {
        return displayAddress(host, port);
    }
    return printable(display);
};

export interface RawPingResult {
    payload: unknown;
    latencyMs: number;
}

// Open a socket, complete the exchange, and resolve with the status JSON as the
// server sent it. Rejects with a `PingError` on every failure path; `ping()`
// wraps this and turns those into values instead.
export const pingEndpoint = (
    endpoint: ServerEndpoint,
    options: PingOptions = {}
): Promise<RawPingResult> =>
    new Promise((resolve, reject) => {
        // The default parameter only catches `undefined`. A `null` from plain JS
        // means "no options" just as much, and reading a field off it would throw
        // here and come back as an `unreachable` server that was never consulted.
        const timeoutMs = usableOr(options?.timeoutMs, PING_TIMEOUT_MS);
        const maxResponseBytes = usableOr(options?.maxResponseBytes, MAX_RESPONSE_BYTES);
        // Read once, and defensively. The types rule out a null endpoint, but
        // `parseServerAddress` returns one and plain JS can pass it straight here.
        // The messages below are built in timers and socket listeners, where a
        // throw is an uncaught exception rather than a rejection.
        const display = describeEndpoint(endpoint);
        const socket = new Socket();
        const startedAt = Date.now();
        let received = Buffer.alloc(0);
        let settled = false;
        let deadline: ReturnType<typeof setTimeout> | undefined;

        const finish = (error: PingError | null, payload?: unknown) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(deadline);
            socket.destroy();
            if (error) {
                reject(error);
            } else {
                resolve({payload, latencyMs: Date.now() - startedAt});
            }
        };

        // A plain timer rather than `socket.setTimeout`, which is an idle timer:
        // every chunk restarts it, so a peer sending a byte at a time could hold
        // the ping open for as long as the byte ceiling took to fill. Started
        // before the connect, so a host that swallows the connection is bounded
        // by it too.
        deadline = setTimeout(() => finish(new PingError(
            'timeout',
            `server list ping to ${display} timed out after ${timeoutMs}ms`
        )), Math.min(timeoutMs, MAX_TIMER_MS));
        // Node's own message cannot be logged as it stands. It names the IP that
        // was dialled at best and no address at all for a reset, and from Node 20
        // a host whose addresses all fail arrives as an AggregateError with an
        // empty message and only a `code`. The original is kept as the cause, for
        // the errno and for each address's own error.
        socket.on('error', (error: NodeJS.ErrnoException) => finish(new PingError(
            'unreachable',
            `connection to ${display} failed: ${error.message || error.code}`,
            {cause: error}
        )));
        socket.on('close', () => finish(new PingError(
            'unreachable',
            `connection to ${display} closed before a status response`
        )));

        const tooLarge = () => finish(new PingError(
            'malformed',
            `status response from ${display} too large: over ${maxResponseBytes} bytes`
        ));

        socket.on('data', (chunk) => {
            received = Buffer.concat([received, chunk]);
            if (received.length > maxResponseBytes) {
                tooLarge();
                return;
            }
            try {
                // The packet's length header is enough to know whether it can
                // ever be read under the ceiling. One that declares more is
                // refused now, rather than waiting out the timer for bytes that
                // would only be refused when they arrived — and reporting a
                // peer that did answer as a timeout if it stalls instead.
                const declared = decodeVarInt(received, 0);
                if (declared && declared.bytesRead + declared.value > maxResponseBytes) {
                    tooLarge();
                    return;
                }
                const json = readStatusResponse(received);
                if (json === null) {
                    // Not a whole packet yet. Keep reading.
                    return;
                }
                finish(null, JSON.parse(json));
            } catch (error) {
                // Neither the framer's errors nor JSON.parse's know which server
                // they came from, so name it in the shape of the too-large message
                // above and keep their own wording on the end, with the original
                // as the cause.
                const detail = error instanceof Error ? error.message : String(error);
                finish(new PingError(
                    'malformed',
                    `status response from ${display} is malformed: ${detail}`,
                    {cause: error}
                ));
            }
        });

        // Both of these throw on an endpoint they cannot use. Caught here, the
        // throw settles through `finish`, which clears the deadline; left alone it
        // would reject with a raw error and leave the timer armed. The handshake
        // is built up front because a throw in the connect callback is uncaught.
        //
        // An empty host is refused here as well, because neither of them throws
        // on it: it encodes as a valid zero-length string, and `net` dials
        // localhost for it, so a server on this machine would answer for an
        // endpoint that named none. So is port 0, for the same reason: it
        // encodes as a valid unsigned short, and `net` dials it rather than
        // refusing it, so the kernel's refusal came back as an unreachable
        // server instead of a configuration mistake. `Number` because both of
        // them coerce a string port, and the handshake above has already read
        // it as a number without throwing.
        try {
            const handshake = handshakePacket(endpoint);
            if (endpoint.host === '') {
                throw new Error('host is empty');
            }
            if (Number(endpoint.port) === 0) {
                throw new Error('port 0 is not a usable port');
            }
            socket.connect(endpoint.port, endpoint.host, () => {
                socket.write(handshake);
                socket.write(statusRequestPacket());
            });
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            finish(new PingError(
                'invalid-address',
                `${display} is not a usable Minecraft server endpoint: ${detail}`,
                {cause: error}
            ));
        }
    });

// Ping a server and describe what came back.
//
// This never rejects. Whether a server is up is a fact about the world, not an
// exceptional condition in the caller's program, so it arrives as a value: check
// `outcome.online`, and on a failure `outcome.reason` says which kind it was.
//
//   ping('play.example.com')
//   ping('play.example.com', 25566)
//   ping('play.example.com:25566', undefined, {timeoutMs: 5000})
export const ping = async (
    host: string,
    port?: number,
    options: PingOptions = {}
): Promise<PingOutcome> => {
    const endpoint = resolveEndpoint(host, port);
    if (!endpoint) {
        // Name the argument that was actually rejected. When the string parses on
        // its own, the explicit port is the culprit, and a log line that blamed
        // the host would send an operator to fix the wrong half of the call.
        const portRejected = port !== undefined && resolveEndpoint(host) !== null;
        const error = new PingError(
            'invalid-address',
            portRejected
                ? `port ${printable(port)} is not a usable Minecraft server port for "${printable(host)}"`
                : `"${printable(host)}" is not a usable Minecraft server address`
        );
        return {online: false, host: null, port: null, address: null, reason: error.reason, error};
    }
    try {
        const {payload, latencyMs} = await pingEndpoint(endpoint, options);
        const status = parseStatusPayload(payload);
        if (!status) {
            throw new PingError(
                'malformed',
                `${endpoint.display} answered with something that is not a status response`
            );
        }
        return {
            ...status,
            online: true,
            host: endpoint.host,
            port: endpoint.port,
            address: endpoint.display,
            latencyMs,
            raw: payload
        };
    } catch (error) {
        const pingError = asPingError(error, 'unreachable');
        return {
            online: false,
            host: endpoint.host,
            port: endpoint.port,
            address: endpoint.display,
            reason: pingError.reason,
            error: pingError
        };
    }
};
