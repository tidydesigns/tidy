import type { Ref } from "react";

export function WindDownBanner({ ref }: { ref?: Ref<HTMLElement> }) {
  return (
    <aside ref={ref} className="wind-down-banner" aria-label="Tidy service notice">
      <strong>
        <svg
          aria-hidden="true"
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        >
          <path d="M2 15h20M6 19h12M6 15a6 6 0 0 1 12 0M12 3v2M4 7l1.5 1.5M20 7l-1.5 1.5" />
        </svg>
        Tidy is winding down.
      </strong>{" "}
      New signups are closed. Existing users can still access their work.
    </aside>
  );
}
