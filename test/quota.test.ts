import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { toHttpQuotaResponse, isValidProviderInstanceId } from "../quota.ts";
import { makeHandler, makeReader, type QuotaServerConfig } from "../quota-server.ts";
import type { CustomerData } from "../usage.ts";

const customer: CustomerData = {
  balance: 100.4,
  usageFourHourPercentage: 100,
  usageMonthPercentage: 74.9010225,
  usagePeriodPercentage: 70.01,
  usageFourHourNextResetAt: Date.UTC(2026, 11, 4, 4, 0, 0),
  usageMonthNextResetAt: Date.UTC(2026, 11, 26, 0, 0, 0),
  usageBand: "high",
  subTier: "pro",
  isPaid: true,
};

test("maps customer data to a T3 Code HTTP quota response", () => {
  const response = toHttpQuotaResponse(customer, { providerInstanceId: "pi-t3chat" });
  assert.deepEqual(response, {
    version: 1,
    accounts: [
      {
        id: "t3chat",
        label: "T3 Chat · Pro",
        providerInstanceId: "pi-t3chat",
        windows: [
          { id: "t3chat-base-4h", kind: "session", label: "Base (4h)", usedPercent: 100, resetsAt: "2026-12-04T04:00:00.000Z" },
          { id: "t3chat-monthly", kind: "monthly", label: "Monthly", usedPercent: 74.9, resetsAt: "2026-12-26T00:00:00.000Z" },
        ],
      },
    ],
  });
});

test("clamps percentages, drops unusable windows, and omits unknown resets", () => {
  const response = toHttpQuotaResponse({
    ...customer,
    usageFourHourPercentage: 130,
    usageMonthPercentage: Number.NaN,
    usageFourHourNextResetAt: undefined,
    subTier: undefined,
  });
  const [account] = response.accounts;
  assert.equal(account.label, "T3 Chat");
  assert.equal(account.providerInstanceId, undefined);
  assert.deepEqual(account.windows, [{ id: "t3chat-base-4h", kind: "session", label: "Base (4h)", usedPercent: 100 }]);
  assert.equal(toHttpQuotaResponse({ ...customer, usageMonthPercentage: -3 }).accounts[0].windows[1].usedPercent, 0);
});

test("drops a provider instance id T3 Code would reject", () => {
  assert.equal(isValidProviderInstanceId("pi-t3chat"), true);
  assert.equal(isValidProviderInstanceId("1bad"), false);
  assert.equal(isValidProviderInstanceId("bad id"), false);
  assert.equal(toHttpQuotaResponse(customer, { providerInstanceId: "bad id" }).accounts[0].providerInstanceId, undefined);
});

test("reader caches within the TTL, shares in-flight reads, and serves stale on failure", async () => {
  let clock = 0;
  let calls = 0;
  let fail = false;
  const read = makeReader(
    60_000,
    async () => {
      calls++;
      if (fail) throw new Error("boom");
      return customer;
    },
    () => clock,
  );
  const [a, b] = await Promise.all([read(), read()]);
  assert.equal(calls, 1);
  assert.equal(a.reading, b.reading);
  clock = 30_000;
  await read();
  assert.equal(calls, 1);

  clock = 61_000;
  fail = true;
  const stale = await read();
  assert.equal(stale.stale, true);
  assert.equal(calls, 2);

  clock = 16 * 60_000;
  await assert.rejects(read(), /boom/);
});

async function withServer(config: QuotaServerConfig, fn: (base: string, port: number) => Promise<void>, fetcher = async () => customer) {
  const handler = makeHandler(config, makeReader(60_000, fetcher));
  const server: Server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  config.port = port;
  try {
    await fn(`http://127.0.0.1:${port}`, port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("serves /quota, /status and /healthz", async () => {
  await withServer({ port: 0, ttlMs: 60_000, providerInstanceId: "pi-t3chat" }, async (base) => {
    const quota = await fetch(`${base}/quota`);
    assert.equal(quota.status, 200);
    const body = await quota.json();
    assert.equal(body.version, 1);
    assert.equal(body.accounts[0].providerInstanceId, "pi-t3chat");

    const override = await (await fetch(`${base}/quota?instance=other-pi`)).json();
    assert.equal(override.accounts[0].providerInstanceId, "other-pi");
    assert.equal((await fetch(`${base}/quota?instance=bad%20id`)).status, 400);

    const status = await (await fetch(`${base}/status`)).json();
    assert.equal(status.fourHour.usedPercent, 100);
    assert.equal(status.month.resetsAt, "2026-12-26T00:00:00.000Z");

    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    assert.equal((await fetch(`${base}/nope`)).status, 404);
    assert.equal((await fetch(`${base}/quota`, { method: "POST" })).status, 405);
  });
});

test("rejects foreign Host headers and missing tokens", async () => {
  await withServer({ port: 0, ttlMs: 60_000, token: "s3cret" }, async (base, port) => {
    const rebound = await new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: "/quota", headers: { Host: "evil.example:80" } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(rebound, 421);
    assert.equal((await fetch(`${base}/quota`)).status, 401);
    assert.equal((await fetch(`${base}/quota`, { headers: { Authorization: "Bearer wrong!" } })).status, 401);
    assert.equal((await fetch(`${base}/quota`, { headers: { Authorization: "Bearer s3cret" } })).status, 200);
  });
});

test("returns 502 when t3.chat cannot be read and nothing is cached", async () => {
  await withServer(
    { port: 0, ttlMs: 60_000 },
    async (base) => {
      const res = await fetch(`${base}/quota`);
      assert.equal(res.status, 502);
      assert.match((await res.json()).error, /not signed in/);
    },
    async () => {
      throw new Error("not signed in to t3.chat");
    },
  );
});


test("finds the customer object in t3.chat's streamed JSONL tRPC response", async () => {
  const { findTrpcObject } = await import("../usage.ts");
  const body = [
    '{"json":{"0":[[0],[null,0,0]]}}',
    '{"json":[0,0,[[{"result":0}],["result",0,1]]]}',
    '{"json":[1,0,[[{"data":0}],["data",0,2]]]}',
    '{"json":[2,0,[[{"subTier":"pro","subscription":{"status":"active"},"balance":100.4,"usageFourHourPercentage":100,"usageFourHourNextResetAt":1796334110000}]]]}',
  ].join("\n");
  const found = findTrpcObject(body, (o) => "usageFourHourPercentage" in o || "balance" in o);
  assert.equal(found?.subTier, "pro");
  assert.equal(found?.usageFourHourPercentage, 100);

  const plain = '[{"result":{"data":{"json":{"isPaid":true,"subTier":"pro"}}}}]';
  assert.equal(findTrpcObject(plain, (o) => "isPaid" in o)?.subTier, "pro");
  assert.equal(findTrpcObject("not json", () => true), null);
});

test("reader answers from the last good reading when t3.chat hangs", async () => {
  let clock = 0;
  let hang = false;
  const read = makeReader(
    60_000,
    () => (hang ? new Promise<CustomerData>(() => {}) : Promise.resolve(customer)),
    () => clock,
    20,
  );
  await read();
  clock = 61_000;
  hang = true;
  const result = await read();
  assert.equal(result.stale, true);
  assert.equal(result.reading.customer, customer);
});
