import { windingDown } from "@/lib/wind-down";
import type { Metadata } from "next";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { SignUpForm } from "./sign-up-form";
import { authReturnPath, socialSignInError } from "@/lib/auth-return-path";
import { enabledSocialProviders } from "@/lib/auth-social";
import { authEmailConfigured } from "@/lib/auth-email";

export const metadata: Metadata = {
  title: "Create a Tidy account",
  description: "Create an account to start designing in Tidy.",
  robots: { index: false },
};

export default async function SignUpPage({ searchParams }: PageProps<"/sign-up">) {
  const params = await searchParams;
  if (windingDown()) {
    const next = authReturnPath(params.next, "/");
    redirect(next === "/" ? "/login" : `/login?next=${encodeURIComponent(next)}`);
  }
  const next = authReturnPath(params.next, "/onboarding/organization");
  const session = await auth.api.getSession({ headers: await headers() });

  if (session) redirect(next);

  return (
    <SignUpForm
      next={next}
      providers={enabledSocialProviders()}
      emailConfigured={authEmailConfigured()}
      initialError={socialSignInError(params.error)}
    />
  );
}
