// One-time sync key of the `transfer_after_login` event. Run `npm run build` first, the tests use `dist/`.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Listener } from "../../dist/apis/listen.js";

const fakeContext = () => ({
    cookie: { getCookieStringSync: () => "" },
    userAgent: "test",
    API_TYPE: 30,
    API_VERSION: 700,
    options: { selfListen: false, logging: false },
    settings: { features: { socket: { retries: {} } } },
});

const newListener = () => new Listener(fakeContext(), ["wss://example.invalid/"]);
// what the websocket handler does with a `transfer_after_login` control event
const receive = (listener, data) => listener["keepSyncTempKey"](data);

describe("Listener.takeSyncTempKey", () => {
    test("keeps the key of a web transfer_after_login event, and gives it once", () => {
        const listener = newListener();
        receive(listener, { temp_key: "k1", pc: 0, ts: Date.now() });
        assert.equal(listener.takeSyncTempKey(), "k1");
        assert.equal(listener.takeSyncTempKey(), undefined);
    });

    test("ignores keys for PC clients, empty keys and replayed events", () => {
        const listener = newListener();
        receive(listener, { temp_key: "pc", pc: 1, ts: Date.now() });
        assert.equal(listener.takeSyncTempKey(), undefined);
        receive(listener, { temp_key: "", pc: 0, ts: Date.now() });
        assert.equal(listener.takeSyncTempKey(), undefined);
        receive(listener, { temp_key: "old", pc: 0, ts: Date.now() - 3_600_000 });
        assert.equal(listener.takeSyncTempKey(), undefined);
    });

    test("a key older than maxAge is not used", async () => {
        const listener = newListener();
        receive(listener, { temp_key: "k2" });
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(listener.takeSyncTempKey(10), undefined);
    });
});
