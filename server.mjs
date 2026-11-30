import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { classify } from "./mock-ai.mjs";

const html = await readFile(new URL("./index.html", import.meta.url));
const ui = await readFile(new URL("./triage-ui.mjs", import.meta.url));
const MODEL_TIMEOUT_MS = 300;
const TOPICS = new Set(["delivery", "pricing", "other"]);
const MANUAL_REVIEW = { status: "manual_review", topic: null, draft: null };

function json(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

function isValidResult(result) {
  return result !== null && typeof result === "object" && !Array.isArray(result)
    && TOPICS.has(result.topic)
    && typeof result.draft === "string" && result.draft.trim().length > 0;
}

async function classifyWithTimeout(text, provider) {
  const controller = new AbortController();
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error("Model timeout"));
        controller.abort();
      }, MODEL_TIMEOUT_MS);
    });
    const output = await Promise.race([
      Promise.resolve().then(() => provider(text, { signal: controller.signal })),
      timeout,
    ]);
    const result = JSON.parse(output);
    if (!isValidResult(result)) return MANUAL_REVIEW;
    return { status: "ready", topic: result.topic, draft: result.draft.trim() };
  } catch {
    return MANUAL_REVIEW;
  } finally {
    clearTimeout(timer);
  }
}

async function handleTriage(request, response, provider) {
  let input;
  try {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return json(response, 400, { status: "invalid_input" });
  }

  if (typeof input?.text !== "string" || input.text.trim().length === 0) {
    return json(response, 400, { status: "invalid_input" });
  }

  return json(response, 200, await classifyWithTimeout(input.text.trim(), provider));
}

export function createTriageServer(provider = classify) {
  return createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(html);
      return;
    }
    if (request.method === "GET" && request.url === "/triage-ui.mjs") {
      response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
      response.end(ui);
      return;
    }
    if (request.method !== "POST" || request.url !== "/api/triage") {
      return json(response, 404, { status: "not_found" });
    }
    await handleTriage(request, response, provider);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createTriageServer().listen(Number(process.env.PORT || 3000), "127.0.0.1");
}
