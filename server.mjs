import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { classify } from "./mock-ai.mjs";

const html = await readFile(new URL("./index.html", import.meta.url));
const ui = await readFile(new URL("./triage-ui.mjs", import.meta.url));
const MODEL_TIMEOUT_MS = 300;
const BODY_TIMEOUT_MS = 5_000;
const MAX_BODY_BYTES = 64 * 1024;
const TOPICS = new Set(["delivery", "pricing", "other"]);
const MANUAL_REVIEW = { status: "manual_review", topic: null, draft: null };

function json(response, status, body, headers = {}) {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  response.end(JSON.stringify(body));
}

function isValidResult(result) {
  return result !== null && typeof result === "object" && !Array.isArray(result)
    && TOPICS.has(result.topic)
    && typeof result.draft === "string" && result.draft.trim().length > 0;
}

async function classifyWithTimeout(text, provider, clientSignal) {
  if (clientSignal.aborted) return MANUAL_REVIEW;
  const controller = new AbortController();
  const deadline = performance.now() + MODEL_TIMEOUT_MS;
  let timer;
  let onDisconnect;
  try {
    const interrupted = new Promise((_, reject) => {
      function cancel() {
        reject(new Error("Model execution interrupted"));
        controller.abort();
      }
      onDisconnect = cancel;
      clientSignal.addEventListener("abort", onDisconnect, { once: true });
      timer = setTimeout(cancel, MODEL_TIMEOUT_MS);
    });
    const output = await Promise.race([
      Promise.resolve().then(() => provider(text, { signal: controller.signal })),
      interrupted,
    ]);
    // Timer callbacks can run late. A result past the deadline is never accepted.
    if (clientSignal.aborted || performance.now() >= deadline) {
      controller.abort();
      return MANUAL_REVIEW;
    }
    if (typeof output !== "string") return MANUAL_REVIEW;
    const result = JSON.parse(output);
    if (!isValidResult(result)) return MANUAL_REVIEW;
    return { status: "ready", topic: result.topic, draft: result.draft.trim() };
  } catch {
    return MANUAL_REVIEW;
  } finally {
    clearTimeout(timer);
    clientSignal.removeEventListener("abort", onDisconnect);
  }
}

class InputError extends Error {
  constructor(code, status) {
    super(status);
    this.code = code;
    this.status = status;
  }
}

// Bound the bytes actually received, including streamed bodies without Content-Length.
function readInput(request, clientSignal, bodyTimeoutMs) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    let settled = false;
    const timer = setTimeout(() => finish(new InputError(408, "request_timeout")), bodyTimeoutMs);

    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("error", onError);
      clientSignal.removeEventListener("abort", onDisconnect);
      if (error) {
        request.resume(); // Discard remaining data, without buffering it.
        reject(error);
      } else {
        resolve(value);
      }
    }
    function onData(chunk) {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        finish(new InputError(413, "payload_too_large"));
        return;
      }
      chunks.push(chunk);
    }
    function onEnd() {
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
        finish(null, JSON.parse(text));
      } catch {
        finish(new InputError(400, "invalid_input"));
      }
    }
    function onError() { finish(new InputError(400, "invalid_input")); }
    function onDisconnect() { finish(new InputError(400, "invalid_input")); }

    request.on("data", onData);
    request.once("end", onEnd);
    request.once("error", onError);
    clientSignal.addEventListener("abort", onDisconnect, { once: true });
    if (clientSignal.aborted) onDisconnect();
  });
}

async function handleTriage(request, response, provider, clientSignal, bodyTimeoutMs) {
  // Missing Content-Type is accepted for simple/legacy JSON clients.
  const mediaType = request.headers["content-type"]?.split(";")[0].trim().toLowerCase();
  if (mediaType && mediaType !== "application/json") {
    request.resume();
    return json(response, 415, { status: "unsupported_media_type" }, { Connection: "close" });
  }

  if (Number(request.headers["content-length"]) > MAX_BODY_BYTES) {
    request.resume();
    return json(response, 413, { status: "payload_too_large" }, { Connection: "close" });
  }

  let input;
  try {
    input = await readInput(request, clientSignal, bodyTimeoutMs);
  } catch (error) {
    if (clientSignal.aborted) return;
    if (error instanceof InputError) {
      const headers = error.code === 408 || error.code === 413 ? { Connection: "close" } : {};
      return json(response, error.code, { status: error.status }, headers);
    }
    throw error;
  }

  if (typeof input?.text !== "string" || input.text.trim().length === 0) {
    return json(response, 400, { status: "invalid_input" });
  }

  const result = await classifyWithTimeout(input.text.trim(), provider, clientSignal);
  if (!clientSignal.aborted) json(response, 200, result);
}

const STATIC = new Map([
  ["/", { body: html, contentType: "text/html; charset=utf-8" }],
  ["/triage-ui.mjs", { body: ui, contentType: "text/javascript; charset=utf-8" }],
]);

export function createTriageServer(provider = classify, { bodyTimeoutMs = BODY_TIMEOUT_MS } = {}) {
  const server = createServer({
    headersTimeout: 10_000,
    requestTimeout: 15_000,
    connectionsCheckingInterval: 1_000,
  }, async (request, response) => {
    const client = new AbortController();
    const onClose = () => {
      if (!response.writableEnded) client.abort();
    };
    // A stream may emit an error after we have stopped reading its body.
    request.on("error", () => client.abort());
    response.once("close", onClose);
    try {
      const pathname = new URL(request.url, "http://localhost").pathname;
      const isTriage = pathname === "/api/triage";
      const asset = STATIC.get(pathname);
      if (!isTriage && !asset) return json(response, 404, { status: "not_found" });
      const allowed = isTriage ? ["POST"] : ["GET", "HEAD"];
      if (!allowed.includes(request.method)) {
        return json(response, 405, { status: "method_not_allowed" }, { Allow: allowed.join(", ") });
      }
      if (asset) {
        response.writeHead(200, {
          "Content-Type": asset.contentType,
          "Content-Length": asset.body.length,
        });
        response.end(request.method === "HEAD" ? undefined : asset.body);
        return;
      }
      await handleTriage(request, response, provider, client.signal, bodyTimeoutMs);
    } catch {
      // Unexpected application errors are distinct from normal model fallbacks.
      if (!client.signal.aborted) json(response, 500, { status: "server_error" });
    } finally {
      response.off("close", onClose);
    }
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createTriageServer().listen(Number(process.env.PORT || 3000), "127.0.0.1");
}
