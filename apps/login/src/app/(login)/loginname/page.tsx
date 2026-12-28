import { DynamicTheme } from "@/components/dynamic-theme";
import { SignInWithIdp } from "@/components/sign-in-with-idp";
import { Translated } from "@/components/translated";
import { UsernameForm } from "@/components/username-form";
import { resolveOrganization } from "@/lib/server/org-resolution";
import { getServiceConfig } from "@/lib/server/service-url";
import { getActiveIdentityProviders, getBrandingSettings, getLoginSettings } from "@/lib/server/zitadel";
import { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { headers } from "next/headers";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("loginname");
  return { title: t("title") };
}

export default async function Page(props: { searchParams: Promise<Record<string | number | symbol, string | undefined>> }) {
  const searchParams = await props.searchParams;

  const loginName = searchParams?.loginName;
  const requestId = searchParams?.requestId;
  const orgDomain = searchParams?.orgDomain;
  const primaryDomain = searchParams?.primaryDomain;
  const submit: boolean = searchParams?.submit === "true";

  // With an org domain suffix the login name may only be the local part (the
  // form shows the suffix separately), so put it back together for the IdP
  // login hint the same way sendLoginname does for the username form.
  const idpLoginHint = loginName && orgDomain && !loginName.includes("@") ? `${loginName}@${orgDomain}` : loginName;

  const _headers = await headers();
  const { serviceConfig } = getServiceConfig(_headers);

  // The loginname form supports two distinct org concepts:
  //   - `explicitOrganization` is the org the user (or upstream auth request)
  //     explicitly asked for via `?organization=<id>`. We pass it through to
  //     the form so user discovery is scoped to that org.
  //   - `effectiveOrganization` is the org we picked for fetching settings,
  //     branding and IDPs. When no explicit org is given we use the resolver
  //     (primaryDomain query → host inference → instance default).
  // Email-domain discovery in `sendLoginname` runs independently and may pick
  // yet another org based on the entered username.
  const explicitOrganization = searchParams?.organization;
  const { organization: resolvedOrganization, defaultOrganization } = await resolveOrganization({
    headers: _headers,
    serviceConfig,
    queryOrganization: explicitOrganization,
    queryPrimaryDomain: primaryDomain,
  });
  const effectiveOrganization = explicitOrganization ?? resolvedOrganization;
  // Carry the resolver outcome through to the form as the fallback org so
  // `sendLoginname` keeps using the right loginPolicy when the user hasn't
  // picked an org explicitly.
  const fallbackOrganization = explicitOrganization ? defaultOrganization : resolvedOrganization;

  const loginSettings = await getLoginSettings({ serviceConfig, organization: effectiveOrganization });

  const identityProviders = await getActiveIdentityProviders({
    serviceConfig,
    orgId: effectiveOrganization,
  }).then((resp) => {
    return resp.identityProviders;
  });

  const branding = await getBrandingSettings({ serviceConfig, organization: effectiveOrganization });

  return (
    <DynamicTheme branding={branding}>
      <div className="flex flex-col space-y-4">
        <h1>
          <Translated i18nKey="title" namespace="loginname" />
        </h1>
        <p className="ztdl-p">
          <Translated i18nKey="description" namespace="loginname" />
        </p>
      </div>

      <div className="w-full">
        {loginSettings?.allowLocalAuthentication && (
          <UsernameForm
            loginName={loginName}
            requestId={requestId}
            organization={explicitOrganization}
            defaultOrganization={fallbackOrganization}
            primaryDomain={primaryDomain}
            loginSettings={loginSettings}
            suffix={orgDomain}
            hideSuffix={branding?.hideLoginNameSuffix}
            submit={submit}
            allowRegister={!!loginSettings?.allowRegister}
          ></UsernameForm>
        )}

        {loginSettings?.allowExternalIdp && !!identityProviders?.length && (
          <div className="w-full pt-6 pb-4">
            <SignInWithIdp
              identityProviders={identityProviders}
              requestId={requestId}
              organization={effectiveOrganization}
              postErrorRedirectUrl="/loginname"
              loginHint={idpLoginHint}
              showLabel={loginSettings?.allowLocalAuthentication}
            ></SignInWithIdp>
          </div>
        )}
      </div>
    </DynamicTheme>
  );
}
