import { ProjectInfoSuite } from "../IProjectInfoData";

type SuiteConfig = {
  performAddOnValidations: boolean;
  performPlatformVersionValidations: boolean;
  identifierOverridesAreErrors: boolean;
  /** Enables the real-format (PNG/JPEG byte) checks in CPACKICON, CWI and CSPJ. */
  performMarketplacePackagingValidations: boolean;
};

export const SuiteConfigs: Record<ProjectInfoSuite, SuiteConfig> = {
  [ProjectInfoSuite.cooperativeAddOn]: {
    performAddOnValidations: true,
    performPlatformVersionValidations: false,
    identifierOverridesAreErrors: true,
    performMarketplacePackagingValidations: false,
  },
  [ProjectInfoSuite.currentPlatformVersions]: {
    performAddOnValidations: false,
    performPlatformVersionValidations: true,
    identifierOverridesAreErrors: false,
    performMarketplacePackagingValidations: false,
  },
  [ProjectInfoSuite.sharing]: {
    performAddOnValidations: false,
    performPlatformVersionValidations: false,
    identifierOverridesAreErrors: false,
    performMarketplacePackagingValidations: false,
  },
  [ProjectInfoSuite.sharingStrict]: {
    performAddOnValidations: false,
    performPlatformVersionValidations: false,
    identifierOverridesAreErrors: false,
    performMarketplacePackagingValidations: false,
  },
  [ProjectInfoSuite.defaultInDevelopment]: {
    performAddOnValidations: false,
    performPlatformVersionValidations: false,
    identifierOverridesAreErrors: false,
    performMarketplacePackagingValidations: false,
  },
  [ProjectInfoSuite.marketplace]: {
    performAddOnValidations: false,
    performPlatformVersionValidations: false,
    identifierOverridesAreErrors: false,
    performMarketplacePackagingValidations: true,
  },
} as const;
