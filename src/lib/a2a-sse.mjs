export const SSE_HEADERS = Object.freeze({
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-store, no-transform',
  'X-Accel-Buffering': 'no',
});

export const KEEP_ALIVE_MS = 2_000;

const OPEN_COMMENT = ': stream open\n\n';
const KEEP_ALIVE_COMMENT = ': keep-alive\n\n';

export function closeStream(controller) {
  try {
    controller.close();
    return true;
  } catch {
    return false;
  }
}

export function sseEvent(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

/**
 * @param {AsyncGenerator<object, any>} events
 * @param {{ signal?: { aborted: boolean }, keepAliveMs?: number, onEvent?: (payload: object) => void, onEnd?: (result: any, info: { events: number, aborted: boolean, error?: unknown }) => void }} [options]
 * @returns {ReadableStream<Uint8Array>}
 */
export function sseBody(events, { signal = { aborted: false }, keepAliveMs = KEEP_ALIVE_MS, onEvent, onEnd } = {}) {
  const encoder = new TextEncoder();
  let timer;
  let closed = false;
  const stop = () => {
    closed = true;
    clearInterval(timer);
  };
  return new ReadableStream({
    start(controller) {
      const write = (text) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          stop();
          signal.aborted = true;
        }
      };
      write(OPEN_COMMENT);
      timer = setInterval(() => write(KEEP_ALIVE_COMMENT), keepAliveMs);
      (async () => {
        let count = 0;
        let result;
        let error;
        try {
          for (;;) {
            const next = await events.next();
            if (next.done) {
              result = next.value;
              break;
            }
            count += 1;
            write(sseEvent(next.value));
            if (!closed && onEvent) {
              try {
                onEvent(next.value);
              } catch {
                continue;
              }
            }
          }
        } catch (caught) {
          error = caught;
        }
        const wasClosed = closed;
        stop();
        if (!wasClosed) closeStream(controller);
        try {
          onEnd?.(result, { events: count, aborted: signal.aborted, ...(error === undefined ? {} : { error }) });
        } catch {
          return;
        }
      })();
    },
    cancel() {
      stop();
      signal.aborted = true;
    },
  });
}
