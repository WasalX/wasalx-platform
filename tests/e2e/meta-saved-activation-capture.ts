import type { Locator, Page } from "@playwright/test";
import { captureViewport, type HeldCaptureRead } from "./viewport-capture.ts";

export function captureSavedAccessViewport(
  page: Page,
  subject: Locator,
  upstream: Locator[],
  routingRead: HeldCaptureRead,
) {
  return captureViewport(page, subject, [], {
    ready: [routingRead.result, ...upstream],
    heldRead: routingRead,
  });
}
