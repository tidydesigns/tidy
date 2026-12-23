export function authReturnPath(value: string | string[] | undefined, fallback: string) {
  return typeof value === "string" &&
    (value === "/" ||
      value === "/onboarding/organization" ||
      value === "/account/privacy" ||
      value === "/settings#account-data" ||
      /^\/api\/feedback\/attachments\/[0-9a-f-]{36}\/[0-2]$/.test(value) ||
      /^\/accept-invitation\/[a-zA-Z0-9_-]+$/.test(value) ||
      /^\/mcp\/consent\?[^\r\n#]*$/.test(value))
    ? value
    : fallback;
}

export function verificationCallbackPath(next: string) {
  return `/verify-email?next=${encodeURIComponent(authReturnPath(next, "/"))}`;
}

const verifyLocalEmail =
  "Verify your Tidy email using its inbox link, then try this sign-in provider again.";
const socialErrors = new Map([
  [
    "signup_disabled",
    "Sign in with the email or provider you used for your existing Tidy account.",
  ],
  ["email_not_verified", "Verify your email with your sign-in provider before continuing."],
  ["account_not_linked", verifyLocalEmail],
  ["email_not_verified_local", verifyLocalEmail],
]);

export function socialSignInError(error: unknown) {
  if (typeof error !== "string" || !error) return "";
  return (
    socialErrors.get(error) ??
    "Unable to complete sign-in. Try again or use your email and password."
  );
}

export function closedSignupLoginPath(params: {
  next?: string | string[];
  error?: string | string[];
}) {
  const next = authReturnPath(params.next, "/");
  const query = new URLSearchParams();
  if (next !== "/") query.set("next", next);
  // A social sign-in started before closure may still return to the signup page.
  // Carry the recovery code without copying arbitrary provider details into another URL.
  if (typeof params.error === "string" && params.error)
    query.set("error", socialErrors.has(params.error) ? params.error : "oauth_error");
  return query.size ? `/login?${query}` : "/login";
}
