// Zalo's real libzproto module through zca-js' glue. Needs ZPROTO_WASM (see helpers.js).
// Run `npm run build` first, the tests use `dist/`.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, test } from "node:test";
import { instantiateZProto } from "../../dist/sync/zproto.js";
import { BUILD_E4C599F8, skipWithoutWasm, wasmBytes, wasmSha256 } from "./helpers.js";

const encoder = new TextEncoder();
const equal = (a, b) => Buffer.from(a).equals(Buffer.from(b));

/** the phone encrypts for the web client: its identity key + the web identity and ephemeral public keys */
function newSession(zproto) {
    return { web: { ik: zproto.generateKeyPair(), ek: zproto.generateKeyPair() }, phone: zproto.generateKeyPair() };
}

describe("libzproto (real module)", { skip: skipWithoutWasm }, () => {
    test("instantiates and binds every import", () => {
        const zproto = instantiateZProto(wasmBytes);
        assert.equal(zproto.info.imports.total, WebAssembly.Module.imports(new WebAssembly.Module(wasmBytes)).length);
        assert.equal(zproto.trapped, false);
        const { malloc, free, exnStore } = zproto.info.runtime;
        assert.equal(new Set([malloc, free, exnStore]).size, 3);
    });

    test("build e4c599f8: new runtime numbering, __wbindgen_error_new, 13 parameter decryptMetadata", {
        skip: wasmSha256 !== BUILD_E4C599F8 && "not the build of issue #407",
    }, () => {
        const zproto = instantiateZProto(wasmBytes);
        assert.deepEqual(zproto.info.runtime, {
            malloc: "__wbindgen_export_1",
            free: "__wbindgen_export_3",
            exnStore: "__wbindgen_export_0",
        });
        assert.deepEqual(zproto.info.imports.generic, ["__wbindgen_error_new"]);
        assert.equal(zproto.info.decryptMetadataParams, 13);
    });

    test("generateKeyPair", () => {
        const zproto = instantiateZProto(wasmBytes);
        const a = zproto.generateKeyPair();
        const b = zproto.generateKeyPair();
        assert.equal(a.publicKey.length, 33);
        assert.equal(a.privateKey.length, 32);
        assert.ok(!equal(a.publicKey, b.publicKey));
        assert.ok(!equal(a.privateKey, b.privateKey));
    });

    test("decrypts metadata then messages encrypted the way the phone does", () => {
        const zproto = instantiateZProto(wasmBytes);
        const { web, phone } = newSession(zproto);

        const metadata = zproto.encryptMetadata(encoder.encode("embedded data"), phone, web.ik.publicKey, web.ek.publicKey);
        const decrypted = zproto.decryptMetadata(metadata.ciphertext, web.ik, web.ek.privateKey);
        assert.equal(new TextDecoder().decode(decrypted.plaintext), "embedded data");
        assert.ok(equal(decrypted.senderIdentity, phone.publicKey));
        assert.ok(equal(decrypted.sessionId, metadata.sessionId));
        assert.ok(decrypted.sessionRecord.length > 0);

        // empty, tiny, and big enough to make the wasm memory grow (stale memory views)
        for (const size of [0, 1, 1000, 4 * 1024 * 1024]) {
            const plaintext = crypto.randomBytes(size);
            const message = zproto.encryptMessage(plaintext, metadata.sessionRecord);
            const result = zproto.decryptMessage(message.ciphertext, decrypted.sessionRecord);
            assert.ok(equal(result.plaintext, plaintext), `message of ${size} bytes`);
        }
        assert.equal(zproto.trapped, false);
    });

    test("bad input is a libzproto error, not a crash, and the instance stays usable", () => {
        const zproto = instantiateZProto(wasmBytes);
        const { web, phone } = newSession(zproto);

        assert.throws(
            () => zproto.decryptMetadata(crypto.randomBytes(300), web.ik, web.ek.privateKey),
            /libzproto error in zprotoSync2DecryptMetadata/,
        );
        assert.throws(() => zproto.decryptMessage(crypto.randomBytes(100), crypto.randomBytes(78)), /libzproto error/);

        // keys of another request
        const metadata = zproto.encryptMetadata(encoder.encode("x"), phone, web.ik.publicKey, web.ek.publicKey);
        const other = zproto.generateKeyPair();
        assert.throws(() => zproto.decryptMetadata(metadata.ciphertext, web.ik, other.privateKey), /libzproto error/);

        assert.equal(zproto.trapped, false);
        const ok = zproto.decryptMetadata(metadata.ciphertext, web.ik, web.ek.privateKey);
        assert.equal(new TextDecoder().decode(ok.plaintext), "x");
    });

    test("many calls in a row (allocator / object table bookkeeping)", () => {
        const zproto = instantiateZProto(wasmBytes);
        const { web, phone } = newSession(zproto);
        for (let i = 0; i < 300; i++) {
            const plaintext = crypto.randomBytes(1 + (i % 50) * 97);
            const metadata = zproto.encryptMetadata(plaintext, phone, web.ik.publicKey, web.ek.publicKey);
            const decrypted = zproto.decryptMetadata(metadata.ciphertext, web.ik, web.ek.privateKey);
            assert.ok(equal(decrypted.plaintext, plaintext));
            const message = zproto.decryptMessage(
                zproto.encryptMessage(plaintext, metadata.sessionRecord).ciphertext,
                decrypted.sessionRecord,
            );
            assert.ok(equal(message.plaintext, plaintext));
        }
    });
});
