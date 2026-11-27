/**
 * Screen-aware chat across adapters: observes page context (including a screenshot
 * when supported) and asks the brain a question without mutating page state.
 */
export async function askAboutPage({ adapter, driver, question, brain, includeScreenshot = true }) {
  const target = adapter ?? driver;
  if (!target || typeof target.observe !== "function") {
    throw new TypeError("askAboutPage requires an adapter or driver with observe()");
  }

  const perception = await target.observe({ includeScreenshot });
  let screenshot = perception.screenshot ?? null;
  if (includeScreenshot && !screenshot && typeof target.screenshot === "function") {
    screenshot = await target.screenshot().catch(() => null);
  }

  const answer = await brain.ask({
    question,
    perception,
    pageText: perception.text ?? "",
    title: perception.title ?? "",
    url: perception.url ?? "",
    screenshotBase64: screenshot?.data ?? null,
    screenshotMimeType: screenshot?.mimeType ?? (screenshot?.format === "jpeg" ? "image/jpeg" : "image/png"),
  });

  return {
    answer,
    context: {
      url: perception.url ?? "",
      title: perception.title ?? "",
      textLength: String(perception.text ?? "").length,
      elementCount: Array.isArray(perception.elements) ? perception.elements.length : 0,
      hasScreenshot: Boolean(screenshot?.data),
      screenshotBytes: screenshot?.bytes ?? 0,
      screenshotFormat: screenshot?.format ?? null,
    },
  };
}
