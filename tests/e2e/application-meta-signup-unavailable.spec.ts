import { registerMetaSignupUnavailableJourneys } from "./meta-signup-unavailable.fixture";
import {
  expectPathFailure,
  installApplicationHooks,
  open,
  role,
} from "./application-spec.fixture";

installApplicationHooks();

registerMetaSignupUnavailableJourneys("en", role, open, expectPathFailure);
