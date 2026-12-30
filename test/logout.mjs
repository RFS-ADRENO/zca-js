import { once } from "node:events";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { test } from "node:test";
import toughCookie from "tough-cookie";
import { logoutFactory } from "../dist/apis/logout.js";

function setup(setsid) {
    let stopped = 0;
    const ctx = {
        secretKey: "fixture",
        userAgent: "fixture",
        options: {
            logging: false,
            async polyfill(url, options) {
                const path = new URL(url).pathname;
                if (path === "/jr/logout-token") return Response.json({ error_code: 0, data: { token: "fixture" } });
                if (path === "/account/logout") {
                    return new Response('listSetSidUrls: ["https://chat.zalo.me/a","https://id.zalo.me/b"]');
                }
                assert.equal(options.method, "GET");
                assert.ok(path === "/a" || path === "/b");
                return setsid(path);
            },
        },
    };
    const logout = logoutFactory(ctx, {
        listener: {
            stop() {
                stopped++;
            },
        },
    });
    return { logout, stopped: () => stopped, ctx };
}

test("logout waits for both unread response bodies before stopping", async () => {
    // Arrange two responses with no Content-Length and no automatic reads.
    const closed = [];
    let reads = 0;
    const { logout, stopped } = setup(
        (path) =>
            new Response(
                new ReadableStream(
                    {
                        pull(controller) {
                            reads++;
                            controller.close();
                        },
                        async cancel() {
                            await new Promise((resolve) => setImmediate(resolve));
                            assert.equal(stopped(), 0);
                            closed.push(path);
                        },
                    },
                    { highWaterMark: 0 },
                ),
            ),
    );

    const result = await logout();

    assert.deepEqual(closed.sort(), ["/a", "/b"]);
    assert.equal(reads, 0);
    assert.equal(stopped(), 1);
    assert.deepEqual(result, { status: true });
});

test("logout applies Set-Cookie headers on bodyless responses", async () => {
    const { logout, stopped, ctx } = setup(
        (path) =>
            new Response(null, {
                status: 204,
                headers: {
                    "Set-Cookie":
                        "fixture=; Max-Age=0; Path=/; Domain=" + (path === "/a" ? "chat.zalo.me" : "id.zalo.me"),
                },
            }),
    );
    const hosts = ["https://chat.zalo.me", "https://id.zalo.me"];
    ctx.cookie = new toughCookie.CookieJar();
    for (const host of hosts) {
        await ctx.cookie.setCookie("fixture=active; Path=/", host);
        assert.equal(await ctx.cookie.getCookieString(host), "fixture=active");
    }

    const result = await logout();

    assert.equal(result.status, true);
    for (const host of hosts) assert.equal(await ctx.cookie.getCookieString(host), "");
    assert.equal(stopped(), 1);
});

test("a cancellation failure rejects logout before listener shutdown", async () => {
    const failure = new Error("fixture close failure");
    const { logout, stopped } = setup((path) =>
        path === "/a"
            ? new Response(
                  new ReadableStream(
                      {
                          cancel() {
                              throw failure;
                          },
                      },
                      { highWaterMark: 0 },
                  ),
              )
            : new Response(null),
    );

    await assert.rejects(logout(), (error) => error === failure);

    assert.equal(stopped(), 0);
});

function deferred() {
    let resolve, reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

for (const order of ["reject-first", "cancel-first"]) {
    for (const failClose of [false, true]) {
        test(`${order}, cancellation rejects = ${failClose}`, { timeout: 5000 }, async () => {
            const failed = deferred();
            const survivor = deferred();
            const entered = deferred();
            const release = deferred();
            const reset = new Error("fixture reset");
            const late = new Error("fixture close failure");
            const calls = [];
            let reads = 0,
                closes = 0;
            const { logout, stopped } = setup((path) => {
                calls.push(path);
                return path === "/a" ? failed.promise : survivor.promise;
            });
            const response = new Response(
                new ReadableStream(
                    {
                        pull() {
                            reads++;
                        },
                        async cancel() {
                            closes++;
                            entered.resolve();
                            await release.promise;
                            if (failClose) throw late;
                        },
                    },
                    { highWaterMark: 0 },
                ),
            );

            const rejected = assert.rejects(logout(), (error) => error === reset);
            await new Promise((resolve) => setImmediate(resolve));
            assert.deepEqual(calls, ["/a", "/b"]);
            if (order === "cancel-first") {
                survivor.resolve(response);
                await entered.promise;
            }
            failed.reject(reset);
            await rejected;
            if (order === "reject-first") {
                assert.equal(closes, 0);
                survivor.resolve(response);
                await entered.promise;
            }
            release.resolve();
            await new Promise((resolve) => setImmediate(resolve));

            assert.equal(reads, 0);
            assert.equal(closes, 1);
            assert.equal(stopped(), 0);
        });
    }
}

test("logout releases both unfinished HTTP responses with native fetch", { timeout: 10000 }, async () => {
    const closed = [];
    const requests = [];
    const responses = [];
    const server = createServer((request, response) => {
        requests.push([request.method, request.url]);
        closed.push(once(request.socket, "close"));
        // Send only headers. The server never ends the body or closes the socket.
        response.writeHead(200);
        response.flushHeaders();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = "http://127.0.0.1:" + server.address().port;
    const { logout, stopped } = setup(async (path) => {
        const response = await fetch(origin + path);
        assert.equal(response.status, 200);
        assert.equal(response.headers.has("content-length"), false);
        assert.equal(response.bodyUsed, false);
        responses.push(response);
        return response;
    });

    try {
        const result = await logout();

        assert.deepEqual(result, { status: true });
        assert.equal(stopped(), 1);
        assert.deepEqual(requests.sort(), [
            ["GET", "/a"],
            ["GET", "/b"],
        ]);
        assert.deepEqual(
            responses.map((r) => r.bodyUsed),
            [true, true],
            "unfinished SetSid responses still unused",
        );
        await Promise.all(closed);
        assert.equal(closed.length, 2);
    } finally {
        server.close();
        server.closeAllConnections();
    }
});
