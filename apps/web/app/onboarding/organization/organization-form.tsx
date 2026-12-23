"use client";

import { useWindDown } from "@/components/wind-down-notice";
import { useErrorNotice } from "@/lib/use-error-notice";

import { unstable_rethrow } from "next/navigation";
import { isRedirectError } from "next/dist/client/components/redirect-error";
import { useRef, useTransition, useState, type FormEvent } from "react";
import posthog from "@/lib/posthog-client";
import { createOrganizationAndContinue } from "./actions";
import { Button } from "@/components/ui/button";
import { FormMessage } from "@/components/ui/form-message";
import { TextField } from "@/components/ui/text-field";

export function OrganizationForm({
  inviteTeam = true,
  onPendingChange,
}: {
  inviteTeam?: boolean;
  onPendingChange?: (pending: boolean) => void;
}) {
  const invitesClosed = useWindDown();
  const [, startTransition] = useTransition();
  const submitting = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useErrorNotice("", "user_action", "inline");

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    submitting.current = true;
    setPending(true);
    onPendingChange?.(true);
    setError("");
    const name = String(new FormData(event.currentTarget).get("name")).trim();
    startTransition(() => submit(name));
  }

  async function submit(name: string) {
    const notifyError = setError("");
    try {
      const result = await createOrganizationAndContinue({
        name,
        destination: inviteTeam ? "team" : "files",
      });
      notifyError(result.error);
    } catch (cause) {
      if (isRedirectError(cause)) {
        // Match file creation: count only committed mutations, and preserve the
        // redirect even if optional analytics throws.
        try {
          posthog.capture("organization_created", { invite_team: inviteTeam && !invitesClosed });
        } finally {
          throw cause;
        }
      }
      unstable_rethrow(cause);
      notifyError(cause, "Unable to create your organisation. Please try again.");
    } finally {
      submitting.current = false;
      setPending(false);
      onPendingChange?.(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="mt-10 space-y-5">
      <TextField
        replayLabel
        id="name"
        name="name"
        label="Workspace name"
        placeholder="Your name, team or studio"
        maxLength={100}
        autoFocus
        required
      />
      {error && <FormMessage>{error}</FormMessage>}
      <Button type="submit" disabled={pending}>
        <span data-ph-public style={{ display: "contents" }}>
          {pending ? "Creating workspace…" : "Create workspace"}
        </span>
      </Button>
    </form>
  );
}
