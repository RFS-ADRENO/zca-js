import crypto from "node:crypto";
import fs from "node:fs";
import zlib from "node:zlib";

/**
 * Zalo's libzproto module is never bundled with zca-js. Tests that need it read it from the path in
 * `ZPROTO_WASM`, or download it from chat.zalo.me when `ZPROTO_WASM=fetch`, and are skipped otherwise.
 */
export async function loadWasmBytes() {
    const source = process.env.ZPROTO_WASM;
    if (!source) return null;
    if (source !== "fetch") return new Uint8Array(fs.readFileSync(source));

    const base = "https://chat.zalo.me/";
    const html = await (await fetch(base)).text();
    const worker = html.match(/sync-v2-worker\.[0-9a-f]+\.js/)?.[0];
    if (!worker) throw new Error("sync worker not found on chat.zalo.me");
    const script = await (await fetch(new URL(worker, base))).text();
    const wasm = script.match(/libs\/libzproto_wasm_bg\.[0-9a-f]+\.wasm/)?.[0];
    if (!wasm) throw new Error("libzproto not found in the sync worker");
    return new Uint8Array(await (await fetch(new URL(wasm, base))).arrayBuffer());
}

export const wasmBytes = await loadWasmBytes();
export const skipWithoutWasm = wasmBytes
    ? false
    : "set ZPROTO_WASM to the path of libzproto_wasm_bg.*.wasm (or to `fetch`)";
export const wasmSha256 = wasmBytes && crypto.createHash("sha256").update(wasmBytes).digest("hex");

/** sha256 of `libzproto_wasm_bg.e4c599f8d29b5a48057db445a6f7a7d7.wasm`, the build of issue #407 */
export const BUILD_E4C599F8 = "c4e52f3f3d60194fd0b914d13c65d89b266567854e171627b677dbd0d2b4431f";

export const hasZstd = typeof zlib.zstdCompressSync === "function";
export const zstdCompress = (data) => new Uint8Array(zlib.zstdCompressSync(data));

/** `[uint32 little endian length][chunk]...`, the framing of the files uploaded by the phone */
export function frame(chunks) {
    const total = chunks.reduce((sum, chunk) => sum + 4 + chunk.length, 0);
    const out = new Uint8Array(total);
    const view = new DataView(out.buffer);
    let offset = 0;
    for (const chunk of chunks) {
        view.setUint32(offset, chunk.length, true);
        out.set(chunk, offset + 4);
        offset += 4 + chunk.length;
    }
    return out;
}

// ---- minimal protobuf encoder ----
const varint = (value) => {
    let v = BigInt(value);
    const bytes = [];
    do {
        let byte = Number(v & 0x7fn);
        v >>= 7n;
        if (v > 0n) byte |= 0x80;
        bytes.push(byte);
    } while (v > 0n);
    return bytes;
};
const concat = (parts) => Uint8Array.from(parts.flatMap((part) => [...part]));

export const pb = {
    varint: (field, value) => Uint8Array.from([...varint((field << 3) | 0), ...varint(value)]),
    bytes: (field, data) => {
        const payload = typeof data === "string" ? new TextEncoder().encode(data) : data;
        return Uint8Array.from([...varint((field << 3) | 2), ...varint(payload.length), ...payload]);
    },
    message: (...fields) => concat(fields),
};

// ---- minimal wasm module builder, to test the import/export binding without Zalo's module ----
const name = (text) => {
    const bytes = new TextEncoder().encode(text);
    return [...varint(bytes.length), ...bytes];
};
const vec = (items) => [...varint(items.length), ...items.flat()];
const section = (id, payload) => [id, ...varint(payload.length), ...payload];

/**
 * @param {{ imports: string[], exports: Record<string, { params: number, result?: boolean }> }} spec
 * every import is `() -> ()` in module `wbg`, every export a function returning 0 (or nothing),
 * plus an exported memory
 */
export function buildWasm({ imports, exports }) {
    const types = [];
    const typeIndex = (params, result) => {
        const key = `${params}:${result}`;
        let index = types.findIndex((type) => type.key === key);
        if (index < 0) {
            types.push({ key, bytes: [0x60, ...vec(Array(params).fill([0x7f])), ...vec(result ? [[0x7f]] : [])] });
            index = types.length - 1;
        }
        return index;
    };

    const voidType = typeIndex(0, false);
    const exportList = Object.entries(exports);
    const functionTypes = exportList.map(([, { params, result }]) => typeIndex(params, !!result));

    const importSection = vec(imports.map((field) => [...name("wbg"), ...name(field), 0x00, ...varint(voidType)]));
    const functionSection = vec(functionTypes.map((type) => varint(type)));
    const memorySection = vec([[0x00, 0x01]]);
    const exportSection = vec([
        [...name("memory"), 0x02, 0x00],
        ...exportList.map(([field], i) => [...name(field), 0x00, ...varint(imports.length + i)]),
    ]);
    const codeSection = vec(
        exportList.map(([, { result }]) => {
            const body = [0x00, ...(result ? [0x41, 0x00] : []), 0x0b];
            return [...varint(body.length), ...body];
        }),
    );

    const header = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]; // "\0asm", version 1
    return Uint8Array.from([
        ...header,
        ...section(1, vec(types.map((type) => type.bytes))),
        ...section(2, importSection),
        ...section(3, functionSection),
        ...section(5, memorySection),
        ...section(7, exportSection),
        ...section(10, codeSection),
    ]);
}

/** the exports zca-js requires, as stubs */
export const REQUIRED_EXPORT_STUBS = {
    __wbindgen_add_to_stack_pointer: { params: 1, result: true },
    zprotoEd25519GenerateKeyPair: { params: 1 },
    zprotoed25519keypair_publicKey: { params: 1, result: true },
    zprotoed25519keypair_privateKey: { params: 1, result: true },
    __wbg_zprotoed25519keypair_free: { params: 2 },
    zprotoSync2DecryptMetadata: { params: 13 },
    zprotosyncmetadatadecrypted_sessionId: { params: 1, result: true },
    zprotosyncmetadatadecrypted_plaintext: { params: 1, result: true },
    zprotosyncmetadatadecrypted_senderIdentity: { params: 1, result: true },
    zprotosyncmetadatadecrypted_sessionRecord: { params: 1, result: true },
    __wbg_zprotosyncmetadatadecrypted_free: { params: 2 },
    zprotoSync2DecryptMessage: { params: 5 },
    zprotosyncmessagedecrypted_sessionId: { params: 1, result: true },
    zprotosyncmessagedecrypted_plaintext: { params: 1, result: true },
    __wbg_zprotosyncmessagedecrypted_free: { params: 2 },
};
