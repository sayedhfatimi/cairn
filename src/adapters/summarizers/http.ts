/** Characters of a non-JSON error body quoted in an HTTP failure message. */
const ERROR_BODY_SNIPPET_CHARS = 200;

export type FetchLike = (
  input: string,
  init?: {
    readonly method?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly signal?: AbortSignal;
  },
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
  text?(): Promise<string>;
}>;

export function getDefaultFetch(customFetch?: FetchLike): FetchLike {
  if (customFetch !== undefined) return customFetch;
  if (typeof globalThis.fetch !== "function") {
    throw new Error(
      "Global fetch is unavailable; pass a custom `fetch` implementation in summarizer options.",
    );
  }
  return globalThis.fetch as unknown as FetchLike;
}

export function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

function extractErrorMessage(body: unknown, status: number): string {
  if (body !== null && typeof body === "object") {
    const err = (body as { readonly error?: unknown }).error;
    if (typeof err === "string" && err.length > 0) return err;
    if (
      err !== null &&
      typeof err === "object" &&
      "message" in err &&
      typeof (err as { readonly message?: unknown }).message === "string"
    ) {
      return (err as { readonly message: string }).message;
    }
  }
  return `HTTP ${status}`;
}

/** A request signal linked to the caller's signal and the timeout, and its cleanup. */
interface LinkedAbortSignal {
  /** `undefined` when there is neither a timeout nor a caller signal. */
  readonly signal: AbortSignal | undefined;
  /** Clears the timer and detaches from the caller's signal. */
  dispose(): void;
}

/**
 * Links an AbortController to `options.signal` (aborting with its reason, at once if it
 * already fired) and to a finite positive `timeoutMs` (aborting with a
 * "<label> summarizer timed out after Nms" error).
 */
function linkAbortSignal(
  providerLabel: string,
  options: {
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  },
): LinkedAbortSignal {
  const hasFiniteTimeout =
    typeof options.timeoutMs === "number" &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0;
  const needsController = hasFiniteTimeout || options.signal !== undefined;
  const controller = needsController ? new AbortController() : undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onParentAbort = (): void => {
    controller?.abort(options.signal?.reason);
  };

  if (controller !== undefined) {
    if (options.signal !== undefined) {
      if (options.signal.aborted) {
        controller.abort(options.signal.reason);
      } else {
        options.signal.addEventListener("abort", onParentAbort, { once: true });
      }
    }
    if (hasFiniteTimeout) {
      timer = setTimeout(() => {
        controller.abort(
          new Error(
            `${providerLabel} summarizer timed out after ${options.timeoutMs}ms`,
          ),
        );
      }, options.timeoutMs);
    }
  }

  return {
    signal: controller?.signal,
    dispose(): void {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (options.signal !== undefined) {
        options.signal.removeEventListener("abort", onParentAbort);
      }
    },
  };
}

/**
 * Reads the body once: via `text()` when the response has it (blank → `null` body,
 * non-JSON → `null` body, raw text kept for error messages), otherwise via `json()`
 * (a failure → `null` body). A rejected `text()` propagates.
 */
async function readResponseBody(
  res: Awaited<ReturnType<FetchLike>>,
): Promise<{ readonly body: unknown; readonly rawText: string | undefined }> {
  let body: unknown = null;
  let rawText: string | undefined;
  if (typeof res.text === "function") {
    rawText = await res.text();
    if (rawText.trim().length > 0) {
      try {
        body = JSON.parse(rawText);
      } catch {
        body = null;
      }
    }
  } else {
    try {
      body = await res.json();
    } catch {
      body = null;
    }
  }
  return { body, rawText };
}

/** The detail of an HTTP failure: the JSON error message, a raw-text snippet, or the status. */
function httpFailureDetail(
  body: unknown,
  rawText: string | undefined,
  status: number,
): string {
  return body !== null
    ? extractErrorMessage(body, status)
    : rawText !== undefined && rawText.trim().length > 0
      ? `HTTP ${status}: ${rawText.trim().slice(0, ERROR_BODY_SNIPPET_CHARS)}`
      : `HTTP ${status}`;
}

export async function fetchJsonSafely(
  fetchFn: FetchLike,
  url: string,
  init: {
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
  },
  providerLabel: string,
  options: {
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  },
): Promise<unknown> {
  const abort = linkAbortSignal(providerLabel, options);

  try {
    const res = await fetchFn(url, {
      ...init,
      ...(abort.signal !== undefined ? { signal: abort.signal } : {}),
    });

    const { body, rawText } = await readResponseBody(res);

    if (!res.ok) {
      throw new Error(
        `${providerLabel} summarizer failed: ${httpFailureDetail(body, rawText, res.status)}`,
      );
    }

    if (body === null) {
      throw new Error(
        `${providerLabel} summarizer returned invalid JSON (HTTP ${res.status}).`,
      );
    }
    return body;
  } finally {
    abort.dispose();
  }
}
