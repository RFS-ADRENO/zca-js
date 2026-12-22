import nodeCrypto from "node:crypto";
import type { ContextBase } from "../context.js";
import { ZaloApiError } from "../Errors/ZaloApiError.js";
import { logger, request } from "../utils.js";
import type { SyncDebugLogger } from "./debug.js";

/**
 * Zalo encrypts the "sync from another device" payloads with its own protocol library (libzproto),
 * which the web client ships as a wasm-bindgen WebAssembly module.
 *
 * This file locates that module on chat.zalo.me, downloads it and exposes the few functions the
 * sync flow needs. Nothing from Zalo is bundled with zca-js.
 */

const ZALO_WEB_URL = "https://chat.zalo.me/";

export type ZProtoKeyPair = {
    publicKey: Uint8Array;
    privateKey: Uint8Array;
};

export type ZProtoMetadataDecrypted = {
    sessionId: Uint8Array;
    plaintext: Uint8Array;
    senderIdentity: Uint8Array;
    sessionRecord: Uint8Array;
};

export type ZProtoMessageDecrypted = {
    sessionId: Uint8Array;
    plaintext: Uint8Array;
};

export type ZProtoMetadataEncrypted = {
    sessionId: Uint8Array;
    ciphertext: Uint8Array;
    receiverIdentity: Uint8Array;
    sessionRecord: Uint8Array;
};

export type ZProtoMessageEncrypted = {
    sessionId: Uint8Array;
    ciphertext: Uint8Array;
};

/** How the module was bound, for debug logs */
export type ZProtoInfo = {
    /** name of the export used for each wasm-bindgen runtime function */
    runtime: { malloc: string; free: string; exnStore: string };
    imports: {
        total: number;
        /** imports bound through the generic wasm-bindgen intrinsics instead of a known name */
        generic: string[];
    };
    /** number of parameters of `zprotoSync2DecryptMetadata`, including the return pointer */
    decryptMetadataParams: number;
};

export type ZProto = {
    generateKeyPair(): ZProtoKeyPair;
    decryptMetadata(
        ciphertext: Uint8Array,
        identityKey: ZProtoKeyPair,
        ephemeralPrivateKey: Uint8Array,
    ): ZProtoMetadataDecrypted;
    decryptMessage(ciphertext: Uint8Array, sessionRecord: Uint8Array): ZProtoMessageDecrypted;
    /** `true` once a call trapped: the instance is in an undefined state and must not be used anymore */
    readonly trapped: boolean;
    readonly info: ZProtoInfo;
};

/**
 * @internal The phone side of the protocol. zca-js never sends sync data, this only exists so that the
 * tests can produce encrypted data with the real module.
 */
export type ZProtoInternal = ZProto & {
    encryptMetadata(
        plaintext: Uint8Array,
        senderIdentity: ZProtoKeyPair,
        receiverIdentityPublicKey: Uint8Array,
        receiverEphemeralPublicKey: Uint8Array,
    ): ZProtoMetadataEncrypted;
    encryptMessage(plaintext: Uint8Array, sessionRecord: Uint8Array): ZProtoMessageEncrypted;
};

type AnyFunction = (...args: unknown[]) => unknown;
type WasmFunction = (...args: number[]) => number;
type WasmExports = Record<string, WasmFunction> & { memory: WebAssembly.Memory };

const REQUIRED_EXPORTS = [
    "memory",
    "__wbindgen_add_to_stack_pointer",
    "zprotoEd25519GenerateKeyPair",
    "zprotoed25519keypair_publicKey",
    "zprotoed25519keypair_privateKey",
    "__wbg_zprotoed25519keypair_free",
    "zprotoSync2DecryptMetadata",
    "zprotosyncmetadatadecrypted_sessionId",
    "zprotosyncmetadatadecrypted_plaintext",
    "zprotosyncmetadatadecrypted_senderIdentity",
    "zprotosyncmetadatadecrypted_sessionRecord",
    "__wbg_zprotosyncmetadatadecrypted_free",
    "zprotoSync2DecryptMessage",
    "zprotosyncmessagedecrypted_sessionId",
    "zprotosyncmessagedecrypted_plaintext",
    "__wbg_zprotosyncmessagedecrypted_free",
];

const unsupported = (detail: string) =>
    new ZaloApiError(
        `Zalo's sync crypto module (libzproto) is not compatible with this version of zca-js: ${detail}. ` +
            "Zalo probably shipped a new web build, please update zca-js or report this issue.",
    );

/**
 * Normalized form of an import name, so that one implementation matches every spelling wasm-bindgen
 * used over time: `__wbg_buffer_609cc3eee51ed158` / `__wbg_buffer`, `__wbg_newwithlength_…` /
 * `__wbg_new_with_length_…`, and for the intrinsics `__wbindgen_throw` / `__wbg_wbindgenthrow_…` /
 * `__wbg___wbindgen_throw_…`.
 */
const normalizeImportName = (name: string) =>
    name
        .replace(/_[0-9a-f]{16}$/, "")
        .replace(/^__wbg_(?=_*wbindgen)/, "")
        .replace(/_/g, "")
        .toLowerCase();

type RuntimeExports = {
    /** `__wbindgen_malloc(size, align)` */
    malloc: (size: number, align: number) => number;
    /** `__wbindgen_free(ptr, size, align)` */
    free: (ptr: number, size: number, align: number) => void;
    /** `__wbindgen_exn_store(idx)`, keeps a JS exception thrown by an import */
    exnStore: (idx: number) => void;
    names: ZProtoInfo["runtime"];
};

/**
 * Find the wasm-bindgen runtime functions. Minified builds name them `__wbindgen_export_<n>`, and the
 * numbering changes between wasm-bindgen versions: libzproto used `1` = free, `2` = malloc,
 * `3` = realloc until the build `e4c599f8…` (December 2026) which uses `1` = malloc, `2` = realloc,
 * `3` = free. Their number of parameters does not change, so use that to tell them apart.
 */
function resolveRuntime(wasm: WasmExports): RuntimeExports {
    const anonymous = Object.keys(wasm).filter(
        (name) => /^__wbindgen_export_\d+$/.test(name) && typeof wasm[name] === "function",
    );

    const find = (role: string, namedAs: string, params: number) => {
        if (typeof wasm[namedAs] === "function") return namedAs;
        const candidates = anonymous.filter((name) => wasm[name].length === params);
        if (candidates.length !== 1) {
            throw unsupported(
                `cannot identify the ${role} export (${candidates.length} candidates among ${anonymous.join(", ") || "none"})`,
            );
        }
        return candidates[0];
    };

    const names = {
        malloc: find("malloc", "__wbindgen_malloc", 2),
        free: find("free", "__wbindgen_free", 3),
        exnStore: find("exception store", "__wbindgen_exn_store", 1),
    };

    return {
        malloc: (size, align) => wasm[names.malloc](size, align),
        free: (ptr, size, align) => void wasm[names.free](ptr, size, align),
        exnStore: (idx) => void wasm[names.exnStore](idx),
        names,
    };
}

/** Same output as wasm-bindgen's `debugString`, reduced: only used for error messages */
function debugString(value: unknown): string {
    if (typeof value === "string") return JSON.stringify(value);
    if (typeof value === "function") return `Function(${value.name || "anonymous"})`;
    if (Array.isArray(value)) return `[${value.map(debugString).join(", ")}]`;
    if (value instanceof Error) return `${value.name}: ${value.message}\n${value.stack}`;
    if (typeof value === "object" && value !== null) {
        try {
            return `Object(${JSON.stringify(value)})`;
        } catch {
            return "Object";
        }
    }
    return String(value);
}

/**
 * Instantiate the wasm-bindgen module. This is a port of the glue code generated by wasm-bindgen
 * (found in Zalo's sync-v2-worker bundle), reduced to what the sync flow uses.
 */
function instantiate(bytes: Uint8Array): ZProtoInternal {
    // assigned once the module is instantiated, the imports below close over them
    // eslint-disable-next-line prefer-const
    let wasm: WasmExports;
    // eslint-disable-next-line prefer-const
    let runtime: RuntimeExports;
    let lastPanic = "";
    let trapped = false;

    // ---- JS object table shared with the wasm module ----
    const heap: unknown[] = new Array(128).fill(undefined);
    heap.push(undefined, null, true, false);
    let heapNext = heap.length;

    const getObject = (idx: number) => heap[idx];
    const addHeapObject = (obj: unknown) => {
        if (heapNext === heap.length) heap.push(heap.length + 1);
        const idx = heapNext;
        heapNext = heap[idx] as number;
        heap[idx] = obj;
        return idx;
    };
    const takeObject = (idx: number) => {
        const obj = getObject(idx);
        if (idx >= 132) {
            heap[idx] = heapNext;
            heapNext = idx;
        }
        return obj;
    };

    // ---- memory helpers ----
    const textDecoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });
    const textEncoder = new TextEncoder();
    // always fresh views: the memory buffer is replaced when it grows
    const memU8 = () => new Uint8Array(wasm.memory.buffer);
    const memView = () => new DataView(wasm.memory.buffer);
    const getString = (ptr: number, len: number) => textDecoder.decode(memU8().subarray(ptr >>> 0, (ptr >>> 0) + len));
    const getBytes = (ptr: number, len: number) => memU8().subarray(ptr >>> 0, (ptr >>> 0) + len);

    let lastLength = 0;
    const passBytes = (data: Uint8Array) => {
        const ptr = runtime.malloc(data.length, 1) >>> 0;
        memU8().set(data, ptr);
        lastLength = data.length;
        return ptr;
    };
    const passString = (value: string) => passBytes(textEncoder.encode(value));
    /** write a `(ptr, len)` pair at `ret`, as returned by the `*_get` intrinsics */
    const writePtrLen = (ret: number, ptr: number, len: number) => {
        memView().setInt32(ret + 4, len, true);
        memView().setInt32(ret + 0, ptr, true);
    };

    const handleError = <T>(fn: () => T): T | undefined => {
        try {
            return fn();
        } catch (error) {
            runtime.exnStore(addHeapObject(error));
            return undefined;
        }
    };

    // ---- imports ----
    // wasm-bindgen suffixes every import with a hash of its signature, e.g. `__wbg_buffer_609cc3eee51ed158`.
    type ImportFn = (...args: never[]) => unknown;
    const exact: Record<string, ImportFn> = {
        __wbg_new_405e22f390576ce2: () => addHeapObject(new Object()),
        __wbg_new_78feb108b6472713: () => addHeapObject([]),
        __wbg_new_8a6f238a6ece86ea: () => addHeapObject(new Error()),
        __wbg_new_a12002a7f91c75be: (a: number) => addHeapObject(new Uint8Array(getObject(a) as ArrayBuffer)),
        __wbg_call_672a4d21634d4a24: (a: number, b: number) =>
            handleError(() => addHeapObject(Reflect.apply(getObject(a) as AnyFunction, getObject(b), []))),
        __wbg_call_7cccdd69e0791ae2: (a: number, b: number, c: number) =>
            handleError(() => addHeapObject(Reflect.apply(getObject(a) as AnyFunction, getObject(b), [getObject(c)]))),
        __wbg_set_3f1d0b984ed272ed: (a: number, b: number, c: number) => {
            (getObject(a) as Record<string, unknown>)[takeObject(b) as string] = takeObject(c);
        },
        __wbg_set_65595bdd868b3009: (a: number, b: number, c: number) => {
            (getObject(a) as Uint8Array).set(getObject(b) as Uint8Array, c >>> 0);
        },
    };
    // js-sys / web-sys imports whose name (without the hash) is unambiguous
    const byName: Record<string, ImportFn> = {
        __wbg_apply: (a: number, b: number, c: number) =>
            handleError(() =>
                addHeapObject(Reflect.apply(getObject(a) as AnyFunction, getObject(b), getObject(c) as unknown[])),
            ),
        __wbg_buffer: (a: number) => addHeapObject((getObject(a) as { buffer: unknown }).buffer),
        __wbg_crypto: (a: number) => addHeapObject((getObject(a) as { crypto: unknown }).crypto),
        __wbg_msCrypto: (a: number) => addHeapObject((getObject(a) as { msCrypto: unknown }).msCrypto),
        __wbg_error: (ptr: number, len: number) => {
            try {
                // console_error_panic_hook: keep the message, it is attached to the next thrown error
                lastPanic = getString(ptr, len);
            } finally {
                runtime.free(ptr, len, 1);
            }
        },
        __wbg_getRandomValues: (a: number, b: number) =>
            handleError(() => {
                (getObject(a) as Crypto).getRandomValues(getObject(b) as Uint8Array);
            }),
        __wbg_randomFillSync: (a: number, b: number) =>
            handleError(() => {
                (getObject(a) as typeof nodeCrypto).randomFillSync(takeObject(b) as Uint8Array);
            }),
        __wbg_length: (a: number) => (getObject(a) as { length: number }).length,
        __wbg_newnoargs: (ptr: number, len: number) => addHeapObject(new Function(getString(ptr, len))),
        __wbg_newwithbyteoffsetandlength: (a: number, b: number, c: number) =>
            addHeapObject(new Uint8Array(getObject(a) as ArrayBuffer, b >>> 0, c >>> 0)),
        __wbg_newwithlength: (a: number) => addHeapObject(new Uint8Array(a >>> 0)),
        __wbg_newfromslice: (ptr: number, len: number) => addHeapObject(getBytes(ptr, len).slice()),
        __wbg_node: (a: number) => addHeapObject((getObject(a) as { node: unknown }).node),
        __wbg_process: (a: number) => addHeapObject((getObject(a) as { process: unknown }).process),
        __wbg_prototypesetcall: (ptr: number, len: number, a: number) => {
            getBytes(ptr, len).set(getObject(a) as Uint8Array);
        },
        __wbg_versions: (a: number) => addHeapObject((getObject(a) as { versions: unknown }).versions),
        __wbg_push: (a: number, b: number) => (getObject(a) as unknown[]).push(getObject(b)),
        // the module only ever requires "crypto" (to get randomFillSync)
        __wbg_require: () => handleError(() => addHeapObject(() => nodeCrypto)),
        __wbg_stack: (ret: number, a: number) => {
            const ptr = passString(String((getObject(a) as Error).stack));
            writePtrLen(ret, ptr, lastLength);
        },
        __wbg_static_accessor_GLOBAL: () => (typeof global === "undefined" ? 0 : addHeapObject(global)),
        __wbg_static_accessor_GLOBAL_THIS: () => addHeapObject(globalThis),
        __wbg_static_accessor_SELF: () => 0,
        __wbg_static_accessor_WINDOW: () => 0,
        __wbg_subarray: (a: number, b: number, c: number) =>
            addHeapObject((getObject(a) as Uint8Array).subarray(b >>> 0, c >>> 0)),
    };
    // the standard wasm-bindgen intrinsics (for the "heap" ABI, without reference types), so that a
    // rebuild that starts using another one keeps working
    const intrinsics: Record<string, ImportFn> = {
        __wbindgen_bigint_from_i64: (a: bigint) => addHeapObject(a),
        __wbindgen_bigint_from_u64: (a: bigint) => addHeapObject(BigInt.asUintN(64, a)),
        __wbindgen_boolean_get: (a: number) => {
            const value = getObject(a);
            return typeof value === "boolean" ? (value ? 1 : 0) : 2;
        },
        __wbindgen_debug_string: (ret: number, a: number) => {
            const ptr = passString(debugString(getObject(a)));
            writePtrLen(ret, ptr, lastLength);
        },
        __wbindgen_error_new: (ptr: number, len: number) => addHeapObject(new Error(getString(ptr, len))),
        __wbindgen_in: (a: number, b: number) => (getObject(a) as PropertyKey) in (getObject(b) as object),
        __wbindgen_is_bigint: (a: number) => typeof getObject(a) === "bigint",
        __wbindgen_is_falsy: (a: number) => !getObject(a),
        __wbindgen_is_function: (a: number) => typeof getObject(a) === "function",
        __wbindgen_is_null: (a: number) => getObject(a) === null,
        __wbindgen_is_object: (a: number) => typeof getObject(a) === "object" && getObject(a) !== null,
        __wbindgen_is_string: (a: number) => typeof getObject(a) === "string",
        __wbindgen_is_symbol: (a: number) => typeof getObject(a) === "symbol",
        __wbindgen_is_undefined: (a: number) => getObject(a) === undefined,
        __wbindgen_jsval_eq: (a: number, b: number) => getObject(a) === getObject(b),
        __wbindgen_jsval_loose_eq: (a: number, b: number) => getObject(a) == getObject(b),
        __wbindgen_memory: () => addHeapObject(wasm.memory),
        __wbindgen_number_get: (ret: number, a: number) => {
            const value = getObject(a);
            const number = typeof value === "number" ? value : undefined;
            memView().setFloat64(ret + 8, number ?? 0, true);
            memView().setInt32(ret + 0, number === undefined ? 0 : 1, true);
        },
        __wbindgen_number_new: (a: number) => addHeapObject(a),
        __wbindgen_object_clone_ref: (a: number) => addHeapObject(getObject(a)),
        __wbindgen_object_drop_ref: (a: number) => {
            takeObject(a);
        },
        __wbindgen_rethrow: (a: number) => {
            throw takeObject(a);
        },
        __wbindgen_string_get: (ret: number, a: number) => {
            const value = getObject(a);
            if (typeof value === "string") writePtrLen(ret, passString(value), lastLength);
            else writePtrLen(ret, 0, 0);
        },
        __wbindgen_string_new: (ptr: number, len: number) => addHeapObject(getString(ptr, len)),
        __wbindgen_throw: (ptr: number, len: number) => {
            throw new Error(getString(ptr, len));
        },
        __wbindgen_typeof: (a: number) => addHeapObject(typeof getObject(a)),
    };

    const normalized = new Map<string, ImportFn>();
    for (const [name, impl] of Object.entries(byName)) normalized.set(normalizeImportName(name), impl);
    const intrinsicNames = new Set<string>();
    for (const [name, impl] of Object.entries(intrinsics)) {
        normalized.set(normalizeImportName(name), impl);
        intrinsicNames.add(normalizeImportName(name));
    }
    // names of the intrinsics zca-js 2.4.0 knew, logged apart from the new ones
    const knownIntrinsics = new Set(
        [
            "__wbindgen_is_function",
            "__wbindgen_is_object",
            "__wbindgen_is_string",
            "__wbindgen_is_undefined",
            "__wbindgen_memory",
            "__wbindgen_number_new",
            "__wbindgen_object_clone_ref",
            "__wbindgen_object_drop_ref",
            "__wbindgen_string_new",
            "__wbindgen_throw",
        ].map(normalizeImportName),
    );

    const module = new WebAssembly.Module(bytes as BufferSource);
    const imports: Record<string, Record<string, ImportFn>> = {};
    const genericImports: string[] = [];
    let importCount = 0;
    for (const entry of WebAssembly.Module.imports(module)) {
        if (entry.kind !== "function") throw unsupported(`unexpected import ${entry.module}.${entry.name}`);
        const key = normalizeImportName(entry.name);
        if (key === normalizeImportName("__wbindgen_init_externref_table")) {
            throw unsupported(
                "the module uses wasm-bindgen reference types (externref), which zca-js does not support yet",
            );
        }
        const impl = exact[entry.name] ?? normalized.get(key);
        if (!impl) throw unsupported(`unknown import ${entry.module}.${entry.name}`);
        if (!exact[entry.name] && intrinsicNames.has(key) && !knownIntrinsics.has(key)) genericImports.push(entry.name);
        (imports[entry.module] ??= {})[entry.name] = impl;
        importCount++;
    }

    wasm = new WebAssembly.Instance(module, imports as WebAssembly.Imports).exports as WasmExports;
    for (const name of REQUIRED_EXPORTS) {
        if (!(name in wasm)) throw unsupported(`missing export ${name}`);
    }
    runtime = resolveRuntime(wasm);

    const info: ZProtoInfo = {
        runtime: runtime.names,
        imports: { total: importCount, generic: genericImports },
        decryptMetadataParams: wasm.zprotoSync2DecryptMetadata.length,
    };

    /** Call an export that returns `Result<pointer, JsValue>` through the stack return area */
    const callForPointer = (name: string, fn: (retPtr: number) => void) => {
        if (trapped) throw new ZaloApiError("libzproto is unusable after a previous crash, load it again");
        const retPtr = wasm.__wbindgen_add_to_stack_pointer(-16);
        try {
            try {
                fn(retPtr);
            } catch (error) {
                if (!(error instanceof WebAssembly.RuntimeError)) throw error;
                // a trap inside the module, a Rust panic is an `unreachable` trap when the build has no panic hook
                trapped = true;
                const detail = lastPanic || error.message;
                lastPanic = "";
                throw new ZaloApiError(`libzproto crashed in ${name}: ${detail}`);
            }
            const view = memView();
            const value = view.getInt32(retPtr + 0, true);
            const error = view.getInt32(retPtr + 4, true);
            const isError = view.getInt32(retPtr + 8, true);
            if (isError) {
                const thrown = takeObject(error);
                let detail: string;
                if (thrown instanceof Error) detail = thrown.message;
                else if (typeof thrown === "object" && thrown !== null) detail = JSON.stringify(thrown);
                else detail = String(thrown);
                throw new ZaloApiError(`libzproto error in ${name}: ${detail}`);
            }
            return value >>> 0;
        } finally {
            wasm.__wbindgen_add_to_stack_pointer(16);
        }
    };
    const readBytes = (getter: string, ptr: number) => (takeObject(wasm[getter](ptr)) as Uint8Array).slice();
    const requireExport = (name: string) => {
        if (typeof wasm[name] !== "function") throw unsupported(`missing export ${name}`);
    };

    return {
        get trapped() {
            return trapped;
        },
        info,
        generateKeyPair() {
            const ptr = callForPointer("zprotoEd25519GenerateKeyPair", (ret) => wasm.zprotoEd25519GenerateKeyPair(ret));
            try {
                return {
                    publicKey: readBytes("zprotoed25519keypair_publicKey", ptr),
                    privateKey: readBytes("zprotoed25519keypair_privateKey", ptr),
                };
            } finally {
                wasm.__wbg_zprotoed25519keypair_free(ptr, 0);
            }
        },
        decryptMetadata(ciphertext, identityKey, ephemeralPrivateKey) {
            const ptr = callForPointer("zprotoSync2DecryptMetadata", (ret) => {
                const p0 = passBytes(ciphertext);
                const l0 = lastLength;
                const p1 = passBytes(identityKey.publicKey);
                const l1 = lastLength;
                const p2 = passBytes(identityKey.privateKey);
                const l2 = lastLength;
                const p3 = passBytes(ephemeralPrivateKey);
                const l3 = lastLength;
                // then two optional arguments that the web client never passes (`None` is a null pointer):
                // a string, and since the build e4c599f8… a byte array. Older builds ignore the extra pair.
                wasm.zprotoSync2DecryptMetadata(ret, p0, l0, p1, l1, p2, l2, p3, l3, 0, 0, 0, 0);
            });
            try {
                return {
                    sessionId: readBytes("zprotosyncmetadatadecrypted_sessionId", ptr),
                    plaintext: readBytes("zprotosyncmetadatadecrypted_plaintext", ptr),
                    senderIdentity: readBytes("zprotosyncmetadatadecrypted_senderIdentity", ptr),
                    sessionRecord: readBytes("zprotosyncmetadatadecrypted_sessionRecord", ptr),
                };
            } finally {
                wasm.__wbg_zprotosyncmetadatadecrypted_free(ptr, 0);
            }
        },
        decryptMessage(ciphertext, sessionRecord) {
            const ptr = callForPointer("zprotoSync2DecryptMessage", (ret) => {
                const p0 = passBytes(ciphertext);
                const l0 = lastLength;
                const p1 = passBytes(sessionRecord);
                const l1 = lastLength;
                wasm.zprotoSync2DecryptMessage(ret, p0, l0, p1, l1);
            });
            try {
                return {
                    sessionId: readBytes("zprotosyncmessagedecrypted_sessionId", ptr),
                    plaintext: readBytes("zprotosyncmessagedecrypted_plaintext", ptr),
                };
            } finally {
                wasm.__wbg_zprotosyncmessagedecrypted_free(ptr, 0);
            }
        },
        encryptMetadata(plaintext, senderIdentity, receiverIdentityPublicKey, receiverEphemeralPublicKey) {
            requireExport("zprotoSync2CreateMetadataCipher");
            const ptr = callForPointer("zprotoSync2CreateMetadataCipher", (ret) => {
                const p0 = passBytes(plaintext);
                const l0 = lastLength;
                const p1 = passBytes(senderIdentity.publicKey);
                const l1 = lastLength;
                const p2 = passBytes(senderIdentity.privateKey);
                const l2 = lastLength;
                const p3 = passBytes(receiverIdentityPublicKey);
                const l3 = lastLength;
                const p4 = passBytes(receiverEphemeralPublicKey);
                const l4 = lastLength;
                wasm.zprotoSync2CreateMetadataCipher(ret, p0, l0, p1, l1, p2, l2, p3, l3, p4, l4, 0, 0);
            });
            try {
                return {
                    sessionId: readBytes("zprotosyncmetadataencrypted_sessionId", ptr),
                    ciphertext: readBytes("zprotosyncmetadataencrypted_ciphertext", ptr),
                    receiverIdentity: readBytes("zprotosyncmetadataencrypted_receiverIdentity", ptr),
                    sessionRecord: readBytes("zprotosyncmetadataencrypted_sessionRecord", ptr),
                };
            } finally {
                wasm.__wbg_zprotosyncmetadataencrypted_free(ptr, 0);
            }
        },
        encryptMessage(plaintext, sessionRecord) {
            requireExport("zprotoSync2EncryptMessage");
            const ptr = callForPointer("zprotoSync2EncryptMessage", (ret) => {
                const p0 = passBytes(plaintext);
                const l0 = lastLength;
                const p1 = passBytes(sessionRecord);
                const l1 = lastLength;
                wasm.zprotoSync2EncryptMessage(ret, p0, l0, p1, l1);
            });
            try {
                return {
                    sessionId: readBytes("zprotosyncmessageencrypted_sessionId", ptr),
                    ciphertext: readBytes("zprotosyncmessageencrypted_ciphertext", ptr),
                };
            } finally {
                wasm.__wbg_zprotosyncmessageencrypted_free(ptr, 0);
            }
        },
    };
}

const SCRIPT_HEADERS = {
    accept: "*/*",
    "sec-fetch-dest": "script",
    "sec-fetch-mode": "no-cors",
    "sec-fetch-site": "same-origin",
};

async function fetchOk(ctx: ContextBase, url: string, headers: Record<string, string>) {
    const response = await request(ctx, url, { method: "GET", headers });
    if (!response.ok) throw new ZaloApiError(`Failed to load ${url}: ${response.status} ${response.statusText}`);
    return response;
}

/**
 * chat.zalo.me (html) -> sync-v2-worker.<hash>.js -> libs/libzproto_wasm_bg.<hash>.wasm
 */
async function findWasmUrl(ctx: ContextBase) {
    const html = await (
        await fetchOk(ctx, ZALO_WEB_URL, { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" })
    ).text();

    const workerName = html.match(/sync-v2-worker\.[0-9a-f]+\.js/)?.[0];
    if (!workerName) throw unsupported("cannot find the sync worker script on chat.zalo.me");

    const worker = await (await fetchOk(ctx, new URL(workerName, ZALO_WEB_URL).href, SCRIPT_HEADERS)).text();
    const wasmPath = worker.match(/libs\/libzproto_wasm_bg\.[0-9a-f]+\.wasm/)?.[0];
    if (!wasmPath) throw unsupported("cannot find the libzproto module in the sync worker script");

    return new URL(wasmPath, ZALO_WEB_URL).href;
}

type LoadedModule = { url: string; bytes: Uint8Array; zproto: ZProto };

let loaded: LoadedModule | null = null;
let pending: Promise<ZProto> | null = null;

const describe = (module: LoadedModule) => ({
    url: module.url,
    bytes: module.bytes.length,
    sha256: nodeCrypto.createHash("sha256").update(module.bytes).digest("hex"),
    ...module.zproto.info,
});

/**
 * Download (once per process) and instantiate Zalo's libzproto module.
 *
 * A crash leaves the instance in an undefined state (Zalo Web disables the module until the page is
 * reloaded), so a crashed instance is replaced by a new one on the next call.
 */
export async function loadZProto(ctx: ContextBase, debug?: SyncDebugLogger): Promise<ZProto> {
    if (loaded && !loaded.zproto.trapped) return loaded.zproto;
    if (loaded) {
        loaded.zproto = instantiate(loaded.bytes);
        debug?.("libzproto reinstantiated after a crash", describe(loaded));
        return loaded.zproto;
    }
    if (pending) return pending;

    pending = (async () => {
        const url = await findWasmUrl(ctx);
        debug?.("libzproto download", { url });
        const bytes = new Uint8Array(await (await fetchOk(ctx, url, { accept: "*/*" })).arrayBuffer());
        const module: LoadedModule = { url, bytes, zproto: instantiate(bytes) };
        loaded = module;
        logger(ctx).verbose("Loaded libzproto from", url);
        debug?.("libzproto loaded", describe(module));
        return module.zproto;
    })();

    try {
        return await pending;
    } finally {
        pending = null;
    }
}

/** @internal exposed for tests */
export const instantiateZProto = instantiate;
