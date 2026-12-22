/**
 * Opt-in step by step logging of the sync flow, to diagnose it when Zalo changes something.
 *
 * Only metadata is logged (steps, sizes, counts, status codes, error messages): never keys, the
 * one-time key, ids of conversations or the content of messages.
 */
export type SyncDebugLogger = (step: string, details?: Record<string, unknown>) => void;

/** Environment variable that turns the debug logs on without code changes */
export const SYNC_DEBUG_ENV = "ZCA_JS_SYNC_DEBUG";

const consoleLogger: SyncDebugLogger = (step, details) => {
    const time = new Date().toISOString();
    if (details) console.log(`[${time}] [zca-js sync] ${step}`, JSON.stringify(details));
    else console.log(`[${time}] [zca-js sync] ${step}`);
};

const envEnabled = () => {
    const value = typeof process === "undefined" ? undefined : process.env?.[SYNC_DEBUG_ENV];
    return !!value && value !== "0" && value.toLowerCase() !== "false";
};

/**
 * @param option `true` to log to the console, a function to receive the logs, `false` to disable them
 * even when the environment variable is set. When omitted, the environment variable decides.
 */
export function createSyncDebugLogger(option?: boolean | SyncDebugLogger): SyncDebugLogger | undefined {
    if (typeof option === "function") return option;
    if (option === true || (option === undefined && envEnabled())) return consoleLogger;
    return undefined;
}

/** A short, non reversible label for an identifier, enough to correlate log lines */
export const shortId = (id: string) => (id.length > 6 ? `${id.slice(0, 6)}…` : id);
