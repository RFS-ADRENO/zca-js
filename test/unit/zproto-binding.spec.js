// Binding of a libzproto-like module (imports / runtime exports), with synthetic wasm modules:
// does not need Zalo's module. Run `npm run build` first, the tests use `dist/`.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { instantiateZProto } from "../../dist/sync/zproto.js";
import { buildWasm, REQUIRED_EXPORT_STUBS } from "./helpers.js";

const NEW_RUNTIME = {
    __wbindgen_export_0: { params: 1 }, // exn_store
    __wbindgen_export_1: { params: 2, result: true }, // malloc
    __wbindgen_export_2: { params: 4, result: true }, // realloc
    __wbindgen_export_3: { params: 3 }, // free
};
const OLD_RUNTIME = {
    __wbindgen_export_0: { params: 1 }, // exn_store
    __wbindgen_export_1: { params: 3 }, // free
    __wbindgen_export_2: { params: 2, result: true }, // malloc
    __wbindgen_export_3: { params: 4, result: true }, // realloc
};

const build = (imports, runtime = NEW_RUNTIME) =>
    buildWasm({ imports, exports: { ...REQUIRED_EXPORT_STUBS, ...runtime } });

describe("libzproto binding", () => {
    test("identifies the runtime exports of the current numbering (e4c599f8: 1 = malloc, 3 = free)", () => {
        const zproto = instantiateZProto(build([]));
        assert.deepEqual(zproto.info.runtime, {
            malloc: "__wbindgen_export_1",
            free: "__wbindgen_export_3",
            exnStore: "__wbindgen_export_0",
        });
    });

    test("identifies the runtime exports of the previous numbering (1 = free, 2 = malloc)", () => {
        const zproto = instantiateZProto(build([], OLD_RUNTIME));
        assert.deepEqual(zproto.info.runtime, {
            malloc: "__wbindgen_export_2",
            free: "__wbindgen_export_1",
            exnStore: "__wbindgen_export_0",
        });
    });

    test("prefers the non minified runtime names", () => {
        const zproto = instantiateZProto(
            build([], {
                __wbindgen_malloc: { params: 2, result: true },
                __wbindgen_realloc: { params: 4, result: true },
                __wbindgen_free: { params: 3 },
                __wbindgen_exn_store: { params: 1 },
            }),
        );
        assert.deepEqual(zproto.info.runtime, {
            malloc: "__wbindgen_malloc",
            free: "__wbindgen_free",
            exnStore: "__wbindgen_exn_store",
        });
    });

    test("refuses an ambiguous runtime instead of guessing", () => {
        assert.throws(
            () => instantiateZProto(build([], { ...NEW_RUNTIME, __wbindgen_export_4: { params: 2 } })),
            /cannot identify the malloc export/,
        );
    });

    test("binds __wbindgen_error_new (issue #407) and the other standard intrinsics", () => {
        const intrinsics = [
            "__wbindgen_error_new",
            "__wbindgen_string_new",
            "__wbindgen_string_get",
            "__wbindgen_number_get",
            "__wbindgen_boolean_get",
            "__wbindgen_debug_string",
            "__wbindgen_is_null",
            "__wbindgen_is_falsy",
            "__wbindgen_jsval_eq",
            "__wbindgen_rethrow",
            "__wbindgen_typeof",
            "__wbindgen_bigint_from_u64",
        ];
        const zproto = instantiateZProto(build(intrinsics));
        assert.equal(zproto.info.imports.total, intrinsics.length);
        // the ones zca-js 2.4.0 already knew are not reported as generic
        assert.ok(zproto.info.imports.generic.includes("__wbindgen_error_new"));
        assert.ok(!zproto.info.imports.generic.includes("__wbindgen_string_new"));
    });

    test("binds the hashed intrinsic names of newer wasm-bindgen versions", () => {
        const zproto = instantiateZProto(
            build([
                "__wbg___wbindgen_throw_b855445ff6a94295",
                "__wbg___wbindgen_is_function_8d400b8b1af978cd",
                "__wbg_wbindgenisundefined_c4b71d073b92f3c5",
                "__wbg___wbindgen_memory_a342e963fbcabd68",
            ]),
        );
        assert.equal(zproto.info.imports.total, 4);
    });

    test("binds js-sys imports whatever the naming style and hash", () => {
        const zproto = instantiateZProto(
            build([
                "__wbg_buffer_609cc3eee51ed158",
                "__wbg_buffer_0123456789abcdef",
                "__wbg_newwithlength_a381634e90c276d4",
                "__wbg_new_with_length_12ab34cd56ef7890",
                "__wbg_new_with_byte_offset_and_length_d97e637ebe145a9a",
                "__wbg_new_from_slice_f9c22b9153b26992",
                "__wbg_prototypesetcall_dfe9b766cdc1f1fd",
                "__wbg_getRandomValues_bcb4912f16000dc4",
            ]),
        );
        assert.equal(zproto.info.imports.total, 8);
    });

    test("reports an unknown import clearly", () => {
        assert.throws(
            () => instantiateZProto(build(["__wbg_somethingNew_0123456789abcdef"])),
            /unknown import wbg\.__wbg_somethingNew_0123456789abcdef/,
        );
    });

    test("an ambiguous js-sys name with an unknown hash is not guessed", () => {
        assert.throws(() => instantiateZProto(build(["__wbg_new_0123456789abcdef"])), /unknown import/);
    });

    test("reports a reference types (externref) build clearly", () => {
        assert.throws(() => instantiateZProto(build(["__wbindgen_init_externref_table"])), /reference types/);
    });
});
