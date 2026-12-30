import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import {
  isPlatformSettingKey,
  parsePlatformSetting,
  type PlatformSettingKey,
} from "@wasalx/core/platform-settings";
import {
  PRODUCT_FEATURES,
  productFeatureDefault,
  type ProductFeature,
} from "@wasalx/core/product-features";
import { metaSignupConfigured } from "./meta-signup.service.js";
import { loadMetaWebhookApps } from "./meta-webhook-apps.js";
import { PlatformOperationsRepository } from "./platform-operations.repository.js";
import type { PlatformOperatorPrincipal } from "./tenant-provisioning.types.js";
import {
  WebhookSecretResolutionError,
  WebhookSecretService,
} from "./webhook-secret.service.js";

type Actor = { operator: PlatformOperatorPrincipal; requestId: string };
type StoredRollout = {
  key: string;
  mode: string;
  version: number;
  updatedAt: string;
};
type StoredMetaApp = {
  appId: string;
  secretReference: string;
  verifyTokenReference: string;
  enabled: boolean;
  version: number;
  updatedAt: string;
};
export type MetaAppInput = {
  appId: string;
  secretReference: string;
  verifyTokenReference: string;
  enabled: boolean;
  expectedVersion: number;
};

@Injectable()
export class PlatformSettingsService {
  private readonly mainAppId = process.env.META_APP_ID ?? "";
  private readonly serverApps = loadMetaWebhookApps(
    process.env.META_WEBHOOK_APPS_FILE,
    process.env.META_APP_ID,
    process.env.META_APP_SECRET_REFERENCE,
  );

  constructor(
    private readonly repository: PlatformOperationsRepository,
    private readonly secrets: WebhookSecretService,
  ) {}

  features() {
    return this.execute(async () => {
      const stored = (await this.repository.featureRollouts()) as {
        rollouts: StoredRollout[];
        overrides: Array<{ key: string; on: number; off: number }>;
      };
      const rollouts = new Map(stored.rollouts.map((row) => [row.key, row]));
      const overrides = new Map(stored.overrides.map((row) => [row.key, row]));
      return {
        items: PRODUCT_FEATURES.keys().map((value) => {
          const key = value as ProductFeature,
            rollout = rollouts.get(key),
            counts = overrides.get(key);
          return {
            key,
            mode: rollout?.mode ?? null,
            version: rollout?.version ?? 0,
            updatedAt: rollout?.updatedAt ?? null,
            defaultEnabled: productFeatureDefault(key),
            configured: serverConfigured(key),
            workspacesOn: counts?.on ?? 0,
            workspacesOff: counts?.off ?? 0,
          };
        }),
      };
    });
  }

  workspaces(
    key: ProductFeature,
    page: { query: string | null; cursor: string | null; limit: number },
    actor: Actor,
  ) {
    return this.execute(() =>
      this.repository.featureWorkspaces(
        key,
        page,
        actor.operator,
        actor.requestId,
      ),
    );
  }

  history(key: ProductFeature, page: { cursor: string | null; limit: number }) {
    return this.execute(() => this.repository.featureHistory(key, page));
  }

  setMode(
    key: ProductFeature,
    mode: string,
    expectedVersion: number,
    actor: Actor,
  ) {
    return this.execute(() =>
      this.repository.setFeatureMode(
        key,
        mode,
        expectedVersion,
        actor.operator,
        actor.requestId,
      ),
    );
  }

  setWorkspace(
    key: ProductFeature,
    tenantId: string,
    enabled: boolean | null,
    expectedVersion: number,
    actor: Actor,
  ) {
    return this.execute(() =>
      this.repository.setTenantFeature(
        key,
        tenantId,
        enabled,
        expectedVersion,
        actor.operator,
        actor.requestId,
      ),
    );
  }

  platformSettings() {
    return this.execute(() => this.repository.platformSettings());
  }

  setPlatformSetting(
    key: string,
    value: unknown,
    expectedVersion: number,
    actor: Actor,
  ) {
    if (!isPlatformSettingKey(key))
      throw new NotFoundException("The platform setting was not found");
    const parsed = parsePlatformSetting(key, value);
    if ("problem" in parsed)
      throw new BadRequestException({
        code: "PLATFORM_SETTING_INVALID",
        message: parsed.problem,
      });
    return this.execute(() =>
      this.repository.setPlatformSetting(
        key as PlatformSettingKey,
        parsed.value,
        expectedVersion,
        actor.operator,
        actor.requestId,
      ),
    );
  }

  metaApps() {
    return this.execute(async () => {
      const stored = (
        (await this.repository.metaWebhookApps()) as { items: StoredMetaApp[] }
      ).items;
      const saved = new Set(stored.map((app) => app.appId));
      const server = [...(this.serverApps?.values() ?? [])]
        .filter((app) => app.appId !== this.mainAppId && !saved.has(app.appId))
        .map((app) => ({
          ...app,
          enabled: true,
          version: 0,
          updatedAt: null,
          source: "SERVER",
        }));
      return {
        mainAppId: this.mainAppId || null,
        items: [
          ...stored.map((app) => ({ ...app, source: "CONSOLE" })),
          ...server,
        ].sort((a, b) => (a.appId < b.appId ? -1 : 1)),
      };
    });
  }

  async saveMetaApp(input: MetaAppInput, actor: Actor) {
    if (input.appId === this.mainAppId)
      throw invalidApp(
        "META_APP_IS_MAIN",
        "The main Meta app is set in the server configuration",
      );
    const references = [input.secretReference, input.verifyTokenReference];
    const taken = [
      process.env.META_APP_SECRET_REFERENCE,
      ...[...(this.serverApps?.values() ?? [])]
        .filter((app) => app.appId !== input.appId)
        .flatMap((app) => [app.secretReference, app.verifyTokenReference]),
    ];
    if (references.some((reference) => taken.includes(reference)))
      throw new ConflictException({
        code: "META_APP_REFERENCE_IN_USE",
        message: "Another Meta app uses this secret reference",
      });
    // An app that is switched on must be able to check a webhook straight away.
    if (input.enabled)
      await Promise.all(
        references.map((reference) => this.requireSecret(reference)),
      );
    return this.execute(() =>
      this.repository.saveMetaWebhookApp(
        input,
        actor.operator,
        actor.requestId,
      ),
    );
  }

  private async requireSecret(reference: string) {
    try {
      await this.secrets.resolveHmac(reference, {
        kind: "exact",
        expectedReference: reference,
      });
    } catch (error) {
      if (error instanceof WebhookSecretResolutionError && !error.retryable)
        throw invalidApp(
          "META_APP_SECRET_MISSING",
          "The secret store has no usable secret at this reference",
        );
      throw new ServiceUnavailableException(
        "The secret store is temporarily unavailable",
      );
    }
  }

  private async execute<T>(operation: () => Promise<T>) {
    if (!this.repository.isConfigured())
      throw new ServiceUnavailableException(
        "Platform settings are not configured",
      );
    try {
      return await operation();
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === "40001")
        throw new ConflictException({
          code: "PLATFORM_SETTING_CHANGED",
          message: "Someone else changed this setting",
        });
      if (code === "23505")
        throw new ConflictException({
          code: "META_APP_REFERENCE_IN_USE",
          message: "Another Meta app uses this secret reference",
        });
      if (code === "P0002")
        throw new NotFoundException("The workspace was not found");
      if (code === "22023")
        throw new BadRequestException({
          code: "PLATFORM_SETTING_INVALID",
          message: "The platform setting is invalid",
        });
      throw new ServiceUnavailableException(
        "Platform settings are temporarily unavailable",
      );
    }
  }
}

function serverConfigured(key: ProductFeature) {
  if (key === "meta.guided-signup") return metaSignupConfigured();
  if (key === "meta.coexistence") return metaSignupConfigured("BUSINESS_APP");
  return true;
}
function invalidApp(code: string, message: string) {
  return new BadRequestException({ code, message });
}
