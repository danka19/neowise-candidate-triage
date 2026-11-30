import assert from "node:assert/strict";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createTriageServer } from "./server.mjs";
import { bindTriageForm } from "./triage-ui.mjs";

const MANUAL = { status: "manual_review", topic: null, draft: null };
const DRAFT = "Спасибо за обращение. Уточним детали заявки.";

async function startHttpServer(t, provider, options) {
  const server = createTriageServer(provider, options);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function startServer(t, provider, options) {
  const base = await startHttpServer(t, provider, options);
  return async (body) => {
    const response = await fetch(base + "/api/triage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    return { code: response.status, body: await response.json() };
  };
}

test("API: valid requests return exactly the ready contract", async (t) => {
  const post = await startServer(t);
  for (const [text, topic] of [
    ["Когда будет доставка?", "delivery"],
    ["Какая стоимость?", "pricing"],
    ["Здравствуйте!", "other"],
  ]) {
    assert.deepEqual(await post(JSON.stringify({ text })), {
      code: 200, body: { status: "ready", topic, draft: DRAFT },
    });
  }
});

test("API: invalid input returns 400 without calling the model", async (t) => {
  let calls = 0;
  const post = await startServer(t, async () => { calls++; });
  for (const body of [
    "", "{", "null", "[]", "{}", '{"text":null}', '{"text":42}',
    '{"text":[]}', '{"text":{}}', '{"text":""}', '{"text":"  \\t\\n "}',
  ]) {
    assert.deepEqual(await post(body), { code: 400, body: { status: "invalid_input" } }, body);
  }
  assert.equal(calls, 0);
});

test("API: each mock failure falls back to manual review", async (t) => {
  const post = await startServer(t);
  for (const marker of ["[error]", "[bad-json]", "[bad-topic]", "[empty-draft]", "[timeout]"]) {
    const started = performance.now();
    assert.deepEqual(await post(JSON.stringify({ text: marker })), { code: 200, body: MANUAL }, marker);
    if (marker === "[timeout]") {
      // Allow for scheduling/HTTP overhead but do not wait for the mock's 1200 ms delay.
      assert.ok(performance.now() - started < 900, "model timeout did not return promptly");
    }
  }
  assert.deepEqual(await post(JSON.stringify({ text: "доставка" })), {
    code: 200, body: { status: "ready", topic: "delivery", draft: DRAFT },
  });
});

test("API: malformed model schemas are rejected and extra fields are not exposed", async (t) => {
  let output;
  const post = await startServer(t, async () => output);
  const bad = [null, [], 5, {}, { topic: "delivery" }, { topic: "delivery", draft: 123 },
    { topic: "pricing", draft: "\n \t" }, { topic: "refund", draft: "text" }];
  for (const value of bad) {
    output = JSON.stringify(value);
    assert.deepEqual(await post('{"text":"test"}'), { code: 200, body: MANUAL });
  }
  output = JSON.stringify({ topic: "other", draft: "  ok  ", status: "bad", extra: "ignore" });
  assert.deepEqual(await post('{"text":"test"}'), {
    code: 200, body: { status: "ready", topic: "other", draft: "ok" },
  });
});

test("API: timeout aborts provider even when it ignores the signal", async (t) => {
  let signal;
  const post = await startServer(t, (_, options) => {
    signal = options.signal;
    return new Promise(() => {});
  });
  const started = performance.now();
  assert.deepEqual(await post('{"text":"test"}'), { code: 200, body: MANUAL });
  assert.equal(signal.aborted, true);
  assert.ok(performance.now() - started < 900);
});

test("API: a fast provider succeeds, a valid result after the 300 ms deadline is ignored", async (t) => {
  const signals = [];
  const post = await startServer(t, async (text, { signal }) => {
    signals.push(signal);
    await delay(text === "fast" ? 100 : 425);
    return JSON.stringify({ topic: "other", draft: DRAFT });
  });
  assert.deepEqual(await post('{"text":"fast"}'), {
    code: 200, body: { status: "ready", topic: "other", draft: DRAFT },
  });
  assert.equal(signals[0].aborted, false);
  assert.deepEqual(await post('{"text":"slow"}'), { code: 200, body: MANUAL });
  assert.equal(signals[1].aborted, true);
});

test("HTTP: correct routes, methods, media type and cache policy", async (t) => {
  const base = await startHttpServer(t);
  const unknown = await fetch(base + "/missing");
  assert.equal(unknown.status, 404);
  assert.deepEqual(await unknown.json(), { status: "not_found" });
  const wrongMethod = await fetch(base + "/api/triage");
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("allow"), "POST");
  assert.deepEqual(await wrongMethod.json(), { status: "method_not_allowed" });
  const head = await fetch(base + "/", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.match(head.headers.get("content-type"), /text\/html/);
  assert.equal(await head.text(), "");
  const valid = await fetch(base + "/api/triage?source=ui", {
    method: "POST", headers: { "Content-Type": "application/json; charset=utf-8" },
    body: '{"text":"Доставка"}',
  });
  assert.equal(valid.status, 200);
  assert.equal(valid.headers.get("cache-control"), "no-store");
  assert.match(valid.headers.get("content-type"), /application\/json/);
  assert.equal((await valid.json()).status, "ready");
  const wrongType = await fetch(base + "/api/triage", {
    method: "POST", headers: { "Content-Type": "text/plain" }, body: '{"text":"test"}',
  });
  assert.equal(wrongType.status, 415);
  assert.deepEqual(await wrongType.json(), { status: "unsupported_media_type" });
});

test("API: byte limit applies to fixed-length and streamed input", async (t) => {
  let calls = 0;
  const base = await startHttpServer(t, async () => {
    calls++;
    return JSON.stringify({ topic: "other", draft: "ok" });
  });
  const makeBody = (bytes) => JSON.stringify({ text: "a".repeat(bytes - 11) });
  const exact = makeBody(64 * 1024);
  assert.equal(Buffer.byteLength(exact), 64 * 1024);
  const good = await fetch(base + "/api/triage", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: exact,
  });
  assert.equal(good.status, 200);
  assert.equal((await good.json()).status, "ready");
  const tooLong = makeBody(64 * 1024 + 1);
  const fixed = await fetch(base + "/api/triage", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: tooLong,
  });
  assert.equal(fixed.status, 413);
  assert.deepEqual(await fixed.json(), { status: "payload_too_large" });
  const stream = new ReadableStream({ start(controller) {
    controller.enqueue(Buffer.from(tooLong.slice(0, 32 * 1024)));
    controller.enqueue(Buffer.from(tooLong.slice(32 * 1024)));
    controller.close();
  } });
  const streamed = await fetch(base + "/api/triage", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: stream, duplex: "half",
  });
  assert.equal(streamed.status, 413);
  assert.deepEqual(await streamed.json(), { status: "payload_too_large" });
  assert.equal(calls, 1);
});

test("API: incomplete request body has a finite deadline", { timeout: 2000 }, async (t) => {
  let calls = 0;
  const base = await startHttpServer(t, async () => { calls++; }, { bodyTimeoutMs: 80 });
  const reply = await new Promise((resolve, reject) => {
    const req = httpRequest(base + "/api/triage", {
      method: "POST", headers: { "Content-Type": "application/json" },
    }, async (res) => {
      const chunks = [];
      for await (const chunk of res) chunks.push(chunk);
      resolve({ code: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
    });
    req.on("error", reject);
    t.after(() => req.destroy());
    req.write('{"text":'); // Simulate an interrupted/slow upload, not a complete JSON request.
  });
  assert.deepEqual(reply, { code: 408, body: { status: "request_timeout" } });
  assert.equal(calls, 0);
});

test("API: input is trimmed once and invalid encoding never reaches the provider", async (t) => {
  const texts = [];
  const post = await startServer(t, async (text) => {
    texts.push(text);
    return JSON.stringify({ topic: "other", draft: "ok" });
  });
  assert.equal((await post(JSON.stringify({ text: "  пример \n" }))).body.status, "ready");
  const malformed = Buffer.concat([Buffer.from('{"text":"'), Buffer.from([0xff]), Buffer.from('"}')]);
  assert.deepEqual(await post(malformed), { code: 400, body: { status: "invalid_input" } });
  assert.deepEqual(texts, ["пример"]);
});

test("API: provider output must be a JSON string and failures do not escape the contract", async (t) => {
  const outputs = [undefined, Buffer.from('{"topic":"other","draft":"ok"}'), { topic: "other", draft: "ok" }];
  let index = 0;
  const post = await startServer(t, () => {
    if (index === outputs.length) throw new Error("provider synchronous error");
    return outputs[index++];
  });
  for (let i = 0; i <= outputs.length; i++) {
    assert.deepEqual(await post('{"text":"test"}'), { code: 200, body: MANUAL });
  }
});

test("API: cancelled requests signal the model and a separate request still succeeds", { timeout: 2000 }, async (t) => {
  let notifyStarted;
  let notifyCancelled;
  const started = new Promise(resolve => { notifyStarted = resolve; });
  const cancelled = new Promise(resolve => { notifyCancelled = resolve; });
  const base = await startHttpServer(t, (text, { signal }) => {
    if (text === "cancel") return new Promise((_, reject) => {
      signal.addEventListener("abort", () => { notifyCancelled(); reject(new Error("aborted")); }, { once: true });
      notifyStarted();
    });
    return JSON.stringify({ topic: "other", draft: "ok" });
  });
  const controller = new AbortController();
  const headers = { "Content-Type": "application/json" };
  const pending = fetch(base + "/api/triage", { method: "POST", headers, body: '{"text":"cancel"}', signal: controller.signal });
  const rejected = assert.rejects(pending, { name: "AbortError" });
  await started;
  controller.abort();
  await rejected;
  await Promise.race([cancelled, delay(250).then(() => assert.fail("client cancellation was not propagated promptly"))]);
  const next = await fetch(base + "/api/triage", { method: "POST", headers, body: '{"text":"next"}' });
  assert.deepEqual(await next.json(), { status: "ready", topic: "other", draft: "ok" });
});

test("API: concurrent calls are isolated and late rejections are handled", async (t) => {
  let fastSignal;
  const post = await startServer(t, async (text, { signal }) => {
    if (text === "late") { await delay(420); throw new Error("late provider failure"); }
    fastSignal = signal;
    return JSON.stringify({ topic: "other", draft: text });
  });
  const [slow, fast] = await Promise.all([post('{"text":"late"}'), post('{"text":"fast"}')]);
  assert.deepEqual(slow, { code: 200, body: MANUAL });
  assert.deepEqual(fast, { code: 200, body: { status: "ready", topic: "other", draft: "fast" } });
  await delay(160);
  assert.equal(fastSignal.aborted, false);
  assert.equal((await post('{"text":"again"}')).body.draft, "again");
});

// Minimal DOM double: exercise the exact browser controller without dependencies.
function uiHarness(fetchImpl) {
  let submit;
  const elements = {
    form: { addEventListener: (name, handler) => { assert.equal(name, "submit"); submit = handler; } },
    "#message": { value: "" },
    "#status": { dataset: {}, textContent: "" },
    "#result": { hidden: true },
    "#topic": { textContent: "" },
    "#draft": { textContent: "" },
  };
  bindTriageForm({ querySelector: (selector) => elements[selector] }, fetchImpl);
  return { elements, send: (text) => {
    elements["#message"].value = text;
    return submit({ preventDefault() {} });
  } };
}
const response = (body, status = 200) => ({ ok: status === 200, status, json: async () => body });
const ready = (draft = DRAFT) => response({ status: "ready", topic: "delivery", draft });

test("UI: success then manual review clears the previous topic and draft", async () => {
  let reply = ready();
  const { elements: el, send } = uiHarness(async () => reply);
  await send("доставка");
  assert.equal(el["#draft"].textContent, DRAFT);
  assert.equal(el["#result"].hidden, false);
  reply = response(MANUAL);
  await send("[error]");
  assert.equal(el["#result"].hidden, true);
  assert.equal(el["#topic"].textContent, "");
  assert.equal(el["#draft"].textContent, "");
  assert.equal(el["#status"].dataset.state, "manual_review");
  assert.match(el["#status"].textContent, /вручную/);
});

test("UI: whitespace is not submitted and clears any previous draft", async () => {
  let calls = 0;
  const { elements: el, send } = uiHarness(async () => { calls++; return ready(); });
  await send("valid");
  await send("  \n ");
  assert.equal(calls, 1);
  assert.equal(el["#status"].dataset.state, "invalid_input");
  assert.equal(el["#draft"].textContent, "");
  assert.equal(el["#result"].hidden, true);
});

test("UI: transport, HTTP and malformed payload errors clear the previous draft", async () => {
  for (const [fetchImpl, expectedState] of [
    [async () => { throw new Error("offline"); }, "manual_review"],
    [async () => ({ ok: true, status: 200, json: async () => { throw new Error("invalid JSON"); } }), "manual_review"],
    [async () => response({ status: "server_error" }, 500), "manual_review"],
    [async () => response({ status: "ready", topic: "other", draft: "text" }, 500), "manual_review"],
    [async () => response({ status: "unknown", topic: "other", draft: "text" }), "manual_review"],
    [async () => response({ status: "ready", topic: "refund", draft: "text" }), "manual_review"],
    [async () => response({ status: "ready", topic: "other", draft: "   " }), "manual_review"],
    [async () => response({ status: "invalid_input" }, 400), "invalid_input"],
    [async () => response({ status: "payload_too_large" }, 413), "invalid_input"],
  ]) {
    let first = true;
    const { elements: el, send } = uiHarness(async (...args) => {
      if (first) { first = false; return ready(); }
      return fetchImpl(...args);
    });
    await send("valid");
    assert.equal(el["#draft"].textContent, DRAFT);
    await send("test");
    assert.equal(el["#status"].dataset.state, expectedState);
    assert.equal(el["#topic"].textContent, "");
    assert.equal(el["#draft"].textContent, "");
    assert.equal(el["#result"].hidden, true);
  }
});

test("UI: the latest response wins when responses arrive out of order", async () => {
  const pending = [];
  const { elements: el, send } = uiHarness(() => new Promise(resolve => pending.push(resolve)));
  const first = send("first");
  const second = send("second");
  pending[1](ready("fresh"));
  await second;
  pending[0](ready("stale"));
  await first;
  assert.equal(el["#draft"].textContent, "fresh");
  const third = send("third");
  const fourth = send("fourth");
  pending[3](response(MANUAL));
  await fourth;
  pending[2](ready("stale"));
  await third;
  assert.equal(el["#draft"].textContent, "");
  assert.equal(el["#status"].dataset.state, "manual_review");
});

test("UI: stale transport errors and answers cannot overwrite a newer submit", async () => {
  const pending = [];
  const { elements: el, send } = uiHarness(() => new Promise((resolve, reject) => {
    pending.push({ resolve, reject });
  }));
  const old = send("first");
  const fresh = send("second");
  pending[1].resolve(ready("fresh"));
  await fresh;
  pending[0].reject(new Error("late network error"));
  await old;
  assert.equal(el["#status"].dataset.state, "ready");
  assert.equal(el["#draft"].textContent, "fresh");

  const beforeBlank = send("third");
  await send("  ");
  pending[2].resolve(ready("stale"));
  await beforeBlank;
  assert.equal(el["#status"].dataset.state, "invalid_input");
  assert.equal(el["#draft"].textContent, "");
  assert.equal(el["#result"].hidden, true);
});
