import { DynamicTheme } from "@/components/dynamic-theme";
import { SetRegisterPasswordForm } from "@/components/set-register-password-form";
import { Translated } from "@/components/translated";
import { resolveOrganization } from "@/lib/server/org-resolution";
import { getServiceConfig } from "@/lib/server/service-url";
import {
  getBrandingSettings,
  getLegalAndSupportSettings,
  getLoginSettings,
  getPasswordComplexitySettings,
} from "@/lib/server/zitadel";
import { headers } from "next/headers";

export default async function Page(props: { searchParams: Promise<Record<string | number | symbol, string | undefined>> }) {
  const searchParams = await props.searchParams;

  const { firstname, lastname, email, requestId, primaryDomain } = searchParams;

  const _headers = await headers();
  const { serviceConfig } = getServiceConfig(_headers);

  const { organization } = await resolveOrganization({
    headers: _headers,
    serviceConfig,
    queryOrganization: searchParams.organization,
    queryPrimaryDomain: primaryDomain,
  });

  const missingData = !firstname || !lastname || !email || !organization;

  const legal = await getLegalAndSupportSettings({ serviceConfig, organization });
  const passwordComplexitySettings = await getPasswordComplexitySettings({ serviceConfig, organization });

  const branding = await getBrandingSettings({ serviceConfig, organization });

  const loginSettings = await getLoginSettings({ serviceConfig, organization });

  return missingData ? (
    <DynamicTheme branding={branding}>
      <div className="flex flex-col items-center space-y-4">
        <h1>
          <Translated i18nKey="missingdata.title" namespace="register" />
        </h1>
        <p className="ztdl-p">
          <Translated i18nKey="missingdata.description" namespace="register" />
        </p>
      </div>
      <div className="w-full"></div>
    </DynamicTheme>
  ) : loginSettings?.allowRegister && loginSettings.allowLocalAuthentication ? (
    <DynamicTheme branding={branding}>
      <div className="flex flex-col space-y-4">
        <h1>
          <Translated i18nKey="password.title" namespace="register" />
        </h1>
        <p className="ztdl-p">
          <Translated i18nKey="description" namespace="register" />
        </p>
      </div>

      <div className="w-full">
        {legal && passwordComplexitySettings && (
          <SetRegisterPasswordForm
            passwordComplexitySettings={passwordComplexitySettings}
            email={email}
            firstname={firstname}
            lastname={lastname}
            organization={organization as string} // organization is guaranteed to be a string here otherwise we would have returned earlier
            requestId={requestId}
          ></SetRegisterPasswordForm>
        )}
      </div>
    </DynamicTheme>
  ) : (
    <DynamicTheme branding={branding}>
      <div className="flex flex-col space-y-4">
        <h1>
          <Translated i18nKey="disabled.title" namespace="register" />
        </h1>
        <p className="ztdl-p">
          <Translated i18nKey="disabled.description" namespace="register" />
        </p>
      </div>
      <div className="w-full"></div>
    </DynamicTheme>
  );
}
