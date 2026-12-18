import {
  expectBackendError,
  installArabicHooks,
  open,
  role,
} from "./arabic-spec.fixture";
import { registerMetaSignupUnavailableJourneys } from "./meta-signup-unavailable.fixture";

installArabicHooks();

registerMetaSignupUnavailableJourneys("ar", role, open, expectBackendError);
