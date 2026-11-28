// Debounce admitted user input, never an event already delivered to the executor.
export const isProcessingInput = action => !action.resume && ["/api/answer", "/api/discuss"].includes(action.route);
export function processingDelay(value) {
  if (!Number.isInteger(value) || value < 0 || value > 30) throw [400, "Пауза должна быть целым числом от 0 до 30 секунд"];
  return value;
}
export function mapSettings(input, previous = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw [400, "Неизвестная настройка"];
  const next = { delaySeconds: previous.delaySeconds ?? 0, autoReread: previous.autoReread ?? true, theme: previous.theme ?? "system", autoCenter: previous.autoCenter ?? false };
  if (Object.hasOwn(input, "delaySeconds")) next.delaySeconds = processingDelay(input.delaySeconds);
  if (Object.hasOwn(input, "autoReread")) {
    if (typeof input.autoReread !== "boolean") throw [400, "Некорректный режим перечитывания"];
    next.autoReread = input.autoReread;
  }
  if (Object.hasOwn(input, "autoCenter")) {
    if (typeof input.autoCenter !== "boolean") throw [400, "Некорректный режим центрирования"];
    next.autoCenter = input.autoCenter;
  }
  if (Object.hasOwn(input, "theme")) {
    if (!["system", "light", "dark", "blue"].includes(input.theme)) throw [400, "Неизвестная тема"];
    next.theme = input.theme;
  }
  if (!Object.keys(input).length || Object.keys(input).some(key => !["delaySeconds", "autoReread", "theme", "autoCenter"].includes(key))) throw [400, "Неизвестная настройка"];
  return next;
}
export function processingWindow(state, executable, now = Date.now()) {
  const delaySeconds = state.processing?.delaySeconds ?? 0;
  const first = executable[0];
  if (!delaySeconds || !first || !isProcessingInput(first) || first.sequence <= (state.processingReleasedThrough || 0)) return null;
  const inputs = [];
  for (const action of executable) {
    if (!isProcessingInput(action)) break;
    inputs.push(action);
  }
  const until = Math.max(...inputs.map(action => action.at)) + delaySeconds * 1000;
  return { until, remainingSeconds: Math.max(0, Math.ceil((until - now) / 1000)), through: inputs.at(-1).sequence };
}
