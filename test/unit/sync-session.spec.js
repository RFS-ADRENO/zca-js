// Sync file framing, decryption order, decompression and decoding, from data produced like the phone does.
// Run `npm run build` first, the tests use `dist/`. The decryption tests need ZPROTO_WASM (see helpers.js).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { decodeConversationChunk, decodeMessageChunk } from "../../dist/sync/proto.js";
import { BatchType, decryptSyncBatches, splitChunks } from "../../dist/sync/session.js";
import { instantiateZProto } from "../../dist/sync/zproto.js";
import { zstdDecompress } from "../../dist/sync/zstd.js";
import { frame, hasZstd, pb, skipWithoutWasm, wasmBytes, zstdCompress } from "./helpers.js";

describe("sync file framing", () => {
    test("splits `[uint32 LE length][chunk]` records", () => {
        const chunks = [Uint8Array.of(1, 2, 3), new Uint8Array(0), new Uint8Array(70000).fill(9)];
        const split = splitChunks(frame(chunks));
        assert.equal(split.length, 3);
        split.forEach((chunk, i) => assert.deepEqual([...chunk], [...chunks[i]]));
    });

    test("an empty file has no chunk", () => {
        assert.deepEqual(splitChunks(new Uint8Array(0)), []);
    });

    test("works on a view into a bigger buffer", () => {
        const file = frame([Uint8Array.of(7, 7)]);
        const padded = new Uint8Array(file.length + 10);
        padded.set(file, 5);
        assert.deepEqual([...splitChunks(padded.subarray(5, 5 + file.length))[0]], [7, 7]);
    });

    test("rejects a truncated chunk", () => {
        assert.throws(() => splitChunks(frame([Uint8Array.of(1, 2, 3)]).subarray(0, 6)), /truncated chunk/);
    });
});

const conversationChunk = pb.message(
    pb.varint(1, 1), // platform: mobile
    pb.bytes(
        2,
        pb.message(
            pb.bytes(1, "SI3CK9AF63A7AJAI2BO5GLABA8IAQQ80"),
            pb.varint(2, 2), // group
            pb.varint(3, 1),
            pb.varint(4, 1766400000000),
            pb.varint(5, "7712345678901234567"),
            pb.varint(6, 1766400000123),
        ),
    ),
);

const messageChunk = (content) =>
    pb.message(
        pb.varint(1, 1),
        pb.bytes(
            2,
            pb.message(
                pb.bytes(1, "oneone/ABCDEF"),
                pb.bytes(
                    2,
                    pb.message(
                        pb.bytes(1, "SENDER"),
                        pb.varint(2, 1766400000999),
                        pb.varint(3, 5),
                        pb.varint(4, 1),
                        pb.varint(5, 1766400000000),
                        pb.varint(6, "7712345678901234999"),
                        pb.bytes(7, content),
                    ),
                ),
            ),
        ),
    );

describe("decryptSyncBatches", { skip: skipWithoutWasm || (!hasZstd && "needs zstd in node:zlib") }, () => {
    const setup = () => {
        const zproto = instantiateZProto(wasmBytes);
        const web = { ik: zproto.generateKeyPair(), ek: zproto.generateKeyPair() };
        const phone = zproto.generateKeyPair();
        const metadata = zproto.encryptMetadata(
            zstdCompress(conversationChunk),
            phone,
            web.ik.publicKey,
            web.ek.publicKey,
        );
        return { zproto, web, metadata };
    };

    test("metadata first, then messages, whatever the order of the batches", async () => {
        const { zproto, web, metadata } = setup();
        const encrypt = (content) => zproto.encryptMessage(zstdCompress(messageChunk(content)), metadata.sessionRecord).ciphertext;

        const batches = [
            { idx: 1, batchType: BatchType.Message, file: frame([encrypt("hello"), encrypt("xin chào 👋")]) },
            { idx: 0, batchType: BatchType.MetadataEmbedded, file: frame([metadata.ciphertext]) },
        ];
        const steps = [];
        const plaintexts = decryptSyncBatches(zproto, web.ik, web.ek.privateKey, batches, (step, details) =>
            steps.push({ step, ...details }),
        );
        assert.equal(plaintexts.length, 3);

        const chunks = await Promise.all(plaintexts.map((plaintext) => zstdDecompress(plaintext)));
        const conversations = decodeConversationChunk(chunks[0]).conversations;
        assert.deepEqual(conversations, [
            {
                convId: "SI3CK9AF63A7AJAI2BO5GLABA8IAQQ80",
                convType: 2,
                respondedByMe: true,
                lastTs: 1766400000000,
                lastGlobalId: "7712345678901234567",
                lastClientId: "1766400000123",
            },
        ]);
        const contents = chunks.slice(1).map((chunk) => decodeMessageChunk(chunk).partitions[0].messages[0].content);
        assert.deepEqual(contents, ["hello", "xin chào 👋"]);
        assert.equal(decodeMessageChunk(chunks[1]).partitions[0].messages[0].globalId, "7712345678901234999");

        // debug logs: only metadata about the batches
        assert.deepEqual(
            steps.map(({ step, idx, batchType, chunks }) => ({ step, idx, batchType, chunks })),
            [
                { step: "decrypted batch", idx: 0, batchType: BatchType.MetadataEmbedded, chunks: 1 },
                { step: "decrypted batch", idx: 1, batchType: BatchType.Message, chunks: 2 },
            ],
        );
    });

    test("message batches without metadata cannot be decrypted", () => {
        const { zproto, web, metadata } = setup();
        const file = frame([zproto.encryptMessage(Uint8Array.of(1), metadata.sessionRecord).ciphertext]);
        assert.throws(
            () => decryptSyncBatches(zproto, web.ik, web.ek.privateKey, [{ idx: 0, batchType: BatchType.Message, file }]),
            /did not send the keys/,
        );
    });

    test("a corrupted chunk is reported (and logged) as a libzproto error", () => {
        const { zproto, web, metadata } = setup();
        const corrupted = metadata.ciphertext.slice();
        corrupted[corrupted.length - 1] ^= 0xff;
        const steps = [];
        assert.throws(
            () =>
                decryptSyncBatches(
                    zproto,
                    web.ik,
                    web.ek.privateKey,
                    [{ idx: 0, batchType: BatchType.MetadataEmbedded, file: frame([corrupted]) }],
                    (step, details) => steps.push({ step, ...details }),
                ),
            /libzproto error/,
        );
        assert.equal(steps[0].step, "decrypt failed");
        assert.equal(zproto.trapped, false);
    });
});
