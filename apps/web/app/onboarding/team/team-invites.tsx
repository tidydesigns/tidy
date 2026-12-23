"use client";

import { useWindDown } from "@/components/wind-down-notice";
import { useErrorNotice } from "@/lib/use-error-notice";
import { UserFacingError, errorMessage } from "@tidy/ui/errors";

import { useState, type FormEvent } from "react";
import { NavigationLink } from "@/components/ui/navigation-link";
import posthog from "@/lib/posthog-client";
import { authClient } from "@/lib/auth-client";
import { Button } from "@/components/ui/button";
import { FormMessage } from "@/components/ui/form-message";
import { Icon } from "@/components/ui/icon";

export type Invite = { id: string; email: string; role: string | null };
import {
  canAssignRole,
  inviteRoleOptions,
  roleLabel,
  type OrganizationRole,
} from "@/lib/organizations/roles";
import { updateInvitationRole } from "@/app/settings/actions";
import { SelectMenu } from "@/components/ui/select-menu";

export function TeamInvites({
  organizationId,
  currentEmail,
  initialInvites,
  actorRole,
  onboarding = true,
}: {
  organizationId: string;
  currentEmail: string;
  initialInvites: Invite[];
  actorRole: string;
  onboarding?: boolean;
}) {
  const invitesClosed = useWindDown();
  const [role, setRole] = useState<OrganizationRole>("viewer");
  const [addresses, setAddresses] = useState("");
  const [invites, setInvites] = useState(initialInvites);
  const [pending, setPending] = useState(false);
  const [error, setError] = useErrorNotice("", "user_action", "inline");
  const [copiedId, setCopiedId] = useState("");
  const [cancellingId, setCancellingId] = useState("");
  const InviteList = onboarding ? "details" : "div";
  const InviteListTitle = onboarding ? "summary" : "h2";

  async function cancelInvite(invite: Invite) {
    const notifyError = setError("");
    setCancellingId(invite.id);

    try {
      const result = await authClient.organization.cancelInvitation({ invitationId: invite.id });
      if (result.error)
        throw new UserFacingError(errorMessage(result.error, "Could not cancel the invitation."), {
          cause: result.error,
        });
      setInvites((current) => current.filter((item) => item.id !== invite.id));
    } catch (error) {
      notifyError(error, "Could not cancel the invitation.");
    } finally {
      setCancellingId("");
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    const notifyError = setError("");
    event.preventDefault();

    const submittedAddresses = addresses;
    const emails = [
      ...new Set(
        addresses
          .split(/[\s,;]+/)
          .map((item) => item.trim().toLowerCase())
          .filter(Boolean),
      ),
    ];
    const invalid = emails.filter((email) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email));
    if (invalid.length) {
      notifyError(`Check ${invalid.join(", ")} and try again.`);
      return;
    }

    const alreadyInvited = new Set(invites.map((invite) => invite.email.toLowerCase()));
    const newEmails = emails.filter(
      (email) => email !== currentEmail.toLowerCase() && !alreadyInvited.has(email),
    );
    if (newEmails.length === 0) {
      notifyError("Add an email address that hasn't been invited yet.");
      return;
    }

    setPending(true);
    const failed: string[] = [];
    const created: Invite[] = [];
    const failures: unknown[] = [];

    for (const email of newEmails) {
      try {
        const result = await authClient.organization.inviteMember({ email, role, organizationId });
        if (result.error || !result.data) {
          failed.push(email);
          if (result.error) failures.push(result.error);
        } else
          created.push({ id: result.data.id, email: result.data.email, role: result.data.role });
      } catch (cause) {
        failures.push(cause);
        failed.push(email);
      }
    }

    setInvites((current) => [...current, ...created]);
    if (created.length)
      posthog.capture("team_invitations_created", { invitation_count: created.length });
    setAddresses((current) => (current === submittedAddresses ? failed.join("\n") : current));
    if (failed.length)
      notifyError(
        new AggregateError(failures, "Team invitations failed"),
        `Could not invite ${failed.join(", ")}. Please try again.`,
      );
    setPending(false);
  }

  async function copyLink(invite: Invite) {
    const notifyError = setError("");
    try {
      await navigator.clipboard.writeText(
        `${window.location.origin}/accept-invitation/${invite.id}`,
      );
      setCopiedId(invite.id);
    } catch (cause) {
      notifyError(cause, "Could not copy the link. Please try again.");
    }
  }

  if (invitesClosed && !invites.length) return null;

  return (
    <div className="mt-10">
      {invitesClosed ? (
        error && <FormMessage>{error}</FormMessage>
      ) : (
        <form onSubmit={handleSubmit} className="space-y-5">
          <div className="space-y-2">
            <label data-ph-public htmlFor="emails" className="block text-sm font-medium">
              Email addresses
            </label>
            <textarea
              id="emails"
              value={addresses}
              onChange={(event) => setAddresses(event.target.value)}
              placeholder="alex@example.com"
              rows={3}
              className="w-full resize-y rounded-lg border border-primary-grey bg-transparent px-4 py-3 text-sm outline-none placeholder:text-secondary-ink focus-visible:border-primary-black focus-visible:ring-2 focus-visible:ring-primary-orange"
            />
            <p data-ph-public className="text-xs text-secondary-ink">
              Separate addresses with commas or new lines. You’ll get links to share.
            </p>
          </div>
          <div className="space-y-2">
            <SelectMenu
              replayOptions
              replayLabel
              label="Invite role"
              value={role}
              disabled={pending}
              options={inviteRoleOptions.filter((option) => canAssignRole(actorRole, option.value))}
              onChange={(value) => {
                const option = inviteRoleOptions.find((option) => option.value === value);
                if (option) setRole(option.value);
              }}
            />
            <p data-ph-public className="text-xs text-secondary-ink">
              Access applies to every file in this workspace.
            </p>
          </div>
          {error && <FormMessage>{error}</FormMessage>}
          <Button type="submit" disabled={pending || !addresses.trim()}>
            <span data-ph-public style={{ display: "contents" }}>
              {pending ? "Creating links…" : "Create invite links"}
            </span>
          </Button>
        </form>
      )}

      {onboarding && !invitesClosed && (
        <NavigationLink
          href={`/onboarding/mcp?organizationId=${encodeURIComponent(organizationId)}`}
          prefetch={true}
          replace
          onClick={() =>
            posthog.capture("onboarding_team_completed", { invitation_count: invites.length })
          }
          className="mt-8 inline-flex items-center gap-2 text-sm font-medium underline decoration-primary-orange underline-offset-4 hover:text-accent-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-black"
        >
          <span data-ph-public style={{ display: "contents" }}>
            {invites.length ? "Continue to connect your agent" : "Continue on my own"}
          </span>
          <Icon name="arrowRight" size={18} />
        </NavigationLink>
      )}

      {invites.length > 0 && (
        <InviteList className={onboarding ? "mt-6" : "mt-10"}>
          <InviteListTitle
            data-ph-public
            className={
              onboarding
                ? "min-h-11 cursor-pointer rounded-md py-3 text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-black"
                : "text-sm font-semibold"
            }
          >
            {invitesClosed ? "Pending invitations" : "Invite links"}
            {onboarding && ` (${invites.length})`}
          </InviteListTitle>
          <div className={onboarding ? "max-h-56 overflow-y-auto pr-1" : undefined}>
            {!invitesClosed && (
              <p data-ph-public className="mt-1 text-xs text-secondary-ink">
                Share each link with its matching email address. Links expire after 48 hours.
              </p>
            )}
            <ul className="mt-4 divide-y divide-primary-grey/60 border-y border-primary-grey/60">
              {invites.map((invite) => (
                <li
                  key={invite.id}
                  className="flex flex-wrap items-center justify-between gap-4 py-3 text-sm"
                >
                  <span className="min-w-0 truncate">{invite.email}</span>
                  <div className="flex w-full min-w-0 flex-wrap items-center gap-3 sm:w-auto">
                    {!invitesClosed && canAssignRole(actorRole, invite.role ?? "") ? (
                      <SelectMenu
                        replayOptions
                        className="max-w-full"
                        label={`Invite role for ${invite.email}`}
                        value={invite.role === "member" ? "editor" : (invite.role ?? "")}
                        disabled={Boolean(cancellingId)}
                        options={inviteRoleOptions.filter((option) =>
                          canAssignRole(actorRole, option.value),
                        )}
                        onChange={(value) => {
                          const option = inviteRoleOptions.find((option) => option.value === value);
                          if (!option) return;
                          setCancellingId(invite.id);
                          setError("");
                          void updateInvitationRole(organizationId, invite.id, option.value)
                            .then((result) => {
                              if (result.error) setError(result.error);
                              else
                                setInvites((current) =>
                                  current.map((item) =>
                                    item.id === invite.id ? { ...item, role: value } : item,
                                  ),
                                );
                            })
                            .catch((cause) =>
                              setError(cause, "Could not change this invitation's role."),
                            )
                            .finally(() => setCancellingId(""));
                        }}
                      />
                    ) : (
                      <span className="text-secondary-ink">{roleLabel(invite.role)}</span>
                    )}
                    {!invitesClosed && (
                      <button
                        type="button"
                        disabled={cancellingId === invite.id}
                        onClick={() => copyLink(invite)}
                        className="inline-flex shrink-0 items-center gap-2 font-medium text-primary-black underline decoration-primary-orange underline-offset-4 hover:text-accent-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-black"
                      >
                        <Icon name={copiedId === invite.id ? "check" : "copy"} size={18} />
                        <span data-ph-public style={{ display: "contents" }}>
                          {copiedId === invite.id ? "Copied" : "Copy link"}
                        </span>
                      </button>
                    )}
                    <button
                      data-ph-public
                      type="button"
                      disabled={
                        Boolean(cancellingId) || !canAssignRole(actorRole, invite.role ?? "")
                      }
                      onClick={() => void cancelInvite(invite)}
                      className="rounded-lg px-2 py-1 text-sm text-danger hover:bg-danger/5 focus-visible:outline-2 focus-visible:outline-danger disabled:opacity-50"
                    >
                      Cancel invite
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </InviteList>
      )}
    </div>
  );
}
