// A whole request (runSyncSession) against a simulated phone and server, with the real libzproto module.
// Run `npm run build` first, the tests use `dist/`. Needs ZPROTO_WASM (see helpers.js).
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, test } from "node:test";
import { decodeConversationChunk } from "../../dist/sync/proto.js";
import { BatchType, runSyncSession, SyncDeviceStatus, SyncTaskPriority } from "../../dist/sync/session.js";
import { instantiateZProto } from "../../dist/sync/zproto.js";
import { frame, hasZstd, pb, skipWithoutWasm, wasmBytes, zstdCompress } from "./helpers.js";

const conversation = (id) => pb.message(pb.varint(1, 1), pb.bytes(2, pb.message(pb.bytes(1, id), pb.varint(2, 1))));

/**
 * Plays the server and the phone: answers the sync request, reports the statuses, encrypts and uploads
 * the batches for the keys of the request.
 */
function simulate(zproto, { failMessageBatch = false } = {}) {
    const files = new Map();
    const requests = [];
    const phone = zproto.generateKeyPair();

    const listener = new EventEmitter();
    listener.sendRequest = async (cmd, subCmd, data) => {
        requests.push({ cmd, data });
        if (cmd != 590) return { code: 0, message: "", data: {} };

        const { syncId } = data;
        const ik = new Uint8Array(Buffer.from(data.ik, "base64"));
        const ek = new Uint8Array(Buffer.from(data.ek, "base64"));
        const emit = (act, payload) => listener.emit("sync_event", { act, data: { syncId, ...payload } });

        setTimeout(() => {
            // an event of another request, must be ignored
            listener.emit("sync_event", { act: "transfer_status", data: { syncId: "other", status: 6 } });
            if (data.tempKey) emit("transfer_status", { status: SyncDeviceStatus.BypassConfirmed });
            else {
                emit("transfer_status", { status: SyncDeviceStatus.WaitingConfirm });
                emit("transfer_status", { status: SyncDeviceStatus.Confirmed });
            }

            const metadata = zproto.encryptMetadata(zstdCompress(conversation("META")), phone, ik, ek);
            files.set(`https://files.invalid/${syncId}/0`, frame([metadata.ciphertext]));
            const message = zproto.encryptMessage(zstdCompress(conversation("MSG")), metadata.sessionRecord);
            files.set(`https://files.invalid/${syncId}/1`, frame([message.ciphertext]));

            const scopes = [{ partition: "oneone/X", from: 0, to: 1 }];
            emit("upload_batch", {
                idx: 0,
                isLast: false,
                err: 0,
                batchType: BatchType.MetadataEmbedded,
                msgUrl: `https://files.invalid/${syncId}/0`,
                scopes,
            });
            emit("upload_batch", {
                idx: 1,
                isLast: false,
                err: 0,
                batchType: BatchType.Message,
                msgUrl: `https://files.invalid/${syncId}/1`,
                scopes,
            });
            if (failMessageBatch) emit("transfer_error", { idx: 2, isLast: true, errorCode: 403, batchType: 1, scopes: [{ partition: "group/Y" }] });
            else emit("upload_batch", { idx: 2, isLast: true, err: 0, batchType: 1, msgUrl: `https://files.invalid/${syncId}/1`, scopes });
        }, 5);

        return { code: 0, message: "", data: { err: 0 } };
    };

    const ctx = {
        cookie: { getCookieString: async () => "" },
        userAgent: "test",
        options: {
            logging: false,
            polyfill: async (url) => {
                const file = files.get(url);
                return file ? new Response(file) : new Response("not found", { status: 404 });
            },
        },
    };

    return { ctx, listener, requests };
}

const settings = (extra) => ({
    type: "conversation",
    priority: SyncTaskPriority.High,
    queries: [{ partition: "", from: 0, to: 1, limit: 10 }],
    index: 0,
    deviceName: "test",
    confirmTimeout: 2000,
    batchTimeout: 2000,
    ...extra,
});

describe("runSyncSession", { skip: skipWithoutWasm || (!hasZstd && "needs zstd in node:zlib") }, () => {
    test("requests, waits for the phone, downloads, decrypts and releases the session", async () => {
        const zproto = instantiateZProto(wasmBytes);
        const { ctx, listener, requests } = simulate(zproto);
        const statuses = [];
        const steps = [];

        const result = await runSyncSession(
            ctx,
            listener,
            zproto,
            zproto.generateKeyPair(),
            settings({ onDeviceStatus: (status) => statuses.push(status), debug: (step) => steps.push(step) }),
        );

        assert.deepEqual(statuses, [SyncDeviceStatus.WaitingConfirm, SyncDeviceStatus.Confirmed]);
        assert.deepEqual(
            result.chunks.map((chunk) => decodeConversationChunk(chunk).conversations[0].convId),
            ["META", "MSG", "MSG"],
        );
        assert.deepEqual(result.errors, []);

        assert.equal(requests[0].cmd, 590);
        assert.equal(requests[0].data.tempKey, "");
        const dispose = requests.find((request) => request.cmd == 591);
        assert.equal(dispose.data.syncId, requests[0].data.syncId);
        assert.equal(dispose.data.reason, 1); // success

        for (const step of ["request", "request ack", "device status", "batch", "downloaded batch", "decrypted batch", "decompressed"]) {
            assert.ok(steps.includes(step), `debug step ${step}`);
        }
        assert.equal(listener.listenerCount("sync_event"), 0);
    });

    test("sends the one-time key, the phone does not ask for a confirmation", async () => {
        const zproto = instantiateZProto(wasmBytes);
        const { ctx, listener, requests } = simulate(zproto);
        const statuses = [];

        await runSyncSession(ctx, listener, zproto, zproto.generateKeyPair(), settings({
            tempKey: "one-time",
            onDeviceStatus: (status) => statuses.push(status),
        }));

        assert.equal(requests[0].data.tempKey, "one-time");
        assert.deepEqual(statuses, [SyncDeviceStatus.BypassConfirmed]);
    });

    test("a batch that the phone failed to send is reported, the others are kept", async () => {
        const zproto = instantiateZProto(wasmBytes);
        const { ctx, listener } = simulate(zproto, { failMessageBatch: true });

        const result = await runSyncSession(ctx, listener, zproto, zproto.generateKeyPair(), settings());
        assert.equal(result.chunks.length, 2);
        assert.deepEqual(result.errors, [{ partition: "group/Y", code: 403 }]);
    });
});
