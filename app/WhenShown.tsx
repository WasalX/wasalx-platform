"use client";

import { useEffect } from "react";

/**
 * Runs `run` once the lazy content beside it is on screen. Effects inside a Suspense boundary wait while it shows its
 * fallback, so a screen that focuses something in a lazy child puts this in the same boundary.
 */
export function WhenShown({ run }: { run: () => void | (() => void) }) {
  useEffect(run, [run]);
  return null;
}
