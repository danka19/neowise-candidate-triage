const TOPIC_LABELS = new Map([
  ["delivery", "Доставка"], ["pricing", "Цена"], ["other", "Другое"],
]);
const MANUAL_MESSAGE = "Не удалось разобрать заявку автоматически. Обработайте её вручную или попробуйте ещё раз.";

export function bindTriageForm(document, fetchImpl = globalThis.fetch) {
  const form = document.querySelector("form");
  const message = document.querySelector("#message");
  const status = document.querySelector("#status");
  const result = document.querySelector("#result");
  const topic = document.querySelector("#topic");
  const draft = document.querySelector("#draft");
  let latestRequest = 0;

  function clearResult() {
    topic.textContent = "";
    draft.textContent = "";
    result.hidden = true;
  }

  function showStatus(state, text) {
    status.dataset.state = state;
    status.textContent = text;
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const requestId = ++latestRequest;
    const text = message.value.trim();
    clearResult();

    if (!text) {
      showStatus("invalid_input", "Введите текст заявки.");
      return;
    }

    showStatus("loading", "Разбираем заявку…");
    try {
      const reply = await fetchImpl("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      const data = await reply.json();
      if (requestId !== latestRequest) return;

      if (reply.status === 400 && data?.status === "invalid_input") {
        showStatus("invalid_input", "Введите корректный текст заявки.");
      } else if (reply.status === 413 && data?.status === "payload_too_large") {
        showStatus("invalid_input", "Текст заявки слишком длинный. Сократите его и попробуйте снова.");
      } else if (reply.ok && data?.status === "ready" && TOPIC_LABELS.has(data.topic)
        && typeof data.draft === "string" && data.draft.trim()) {
        topic.textContent = TOPIC_LABELS.get(data.topic);
        draft.textContent = data.draft;
        result.hidden = false;
        showStatus("ready", "Проверьте черновик перед отправкой клиенту.");
      } else {
        showStatus("manual_review", MANUAL_MESSAGE);
      }
    } catch {
      if (requestId !== latestRequest) return;
      showStatus("manual_review", MANUAL_MESSAGE);
    }
  });
}
