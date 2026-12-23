"use client";

import { WindDownBanner } from "@tidy/ui/wind-down-banner";
import { useLayoutEffect, useRef } from "react";

export function WindDownNotice() {
  const ref = useRef<HTMLElement>(null);

  useLayoutEffect(() => {
    const banner = ref.current!;
    const root = document.documentElement;
    // Keep sticky navigation and the editor below the notice as its text wraps.
    const measure = () => root.style.setProperty("--notice-height", `${banner.offsetHeight}px`);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(banner);
    return () => {
      observer.disconnect();
      root.style.removeProperty("--notice-height");
    };
  }, []);

  return <WindDownBanner ref={ref} />;
}
