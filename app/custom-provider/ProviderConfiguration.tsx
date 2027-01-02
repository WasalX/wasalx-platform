"use client";

import { useId, useLayoutEffect, useRef, useState } from "react";
import { customHttpPresets } from "../../packages/connectors/src/custom-http/presets";
import { Button } from "../design-system/primitives";
import { EditorField, EditorForm } from "../EditorForm";
import { useI18n } from "../I18nProvider";
import {
  credentials,
  providerMessages,
  configurationSchema,
  fields,
  newAuth,
  parseTemplate,
  referenceOnly,
  startDraft,
  validEndpoint,
  type Auth,
  type ProviderDraft,
} from "./configuration";
import styles from "./ProviderConfiguration.module.css";

export type { ProviderDraft };
export type ConfigurationStep = 1 | 2 | 3 | 4;
type Props = {
  step: ConfigurationStep;
  value: ProviderDraft | null;
  onChange: (draft: ProviderDraft) => void;
  onBack: () => void;
  onNext: (draft: ProviderDraft) => void;
};

type Definition = ProviderDraft["definition"];
type FormProps = Pick<Props, "step" | "onChange"> & { value: ProviderDraft };

function Settings({ step, value, onChange }: FormProps) {
  const { t, locale } = useI18n();
  const labels: Record<string, string> = providerMessages[locale];
  const { definition } = value;
  const { identity, capabilities, inbound, outbound, auth } = definition;
  const change = (patch: Partial<Definition>) =>
    onChange({ ...value, definition: { ...definition, ...patch } });
  const setAuth = (patch: Partial<Auth>) =>
    change({ auth: { ...auth, ...patch } });
  const setInbound = (patch: Partial<Definition["inbound"]>) =>
    change({ inbound: { ...inbound, ...patch } });
  const setOutbound = (patch: Partial<Definition["outbound"]>) =>
    change({ outbound: { ...outbound, ...patch } });
  const methods = fields.inbound.shape.methods.unwrap().element.options;
  const [invalid, setInvalid] = useState(() => {
    const raw = JSON.stringify(outbound.headers);
    return {
      headers: !parseTemplate("headers", raw, auth.header),
      body: false,
    };
  });
  type Update = (value: string) => void;
  function reference(key: string, ref: string | undefined, update: Update) {
    const supplied = !!referenceOnly(ref ?? "");
    return (
      <EditorField
        key={key}
        label={labels[key]}
        problem={supplied ? null : labels.referenceError}
        help={supplied ? labels.supplied : undefined}
      >
        <input
          title={labels.referenceError}
          type="password"
          dir="ltr"
          required={!supplied}
          autoComplete="new-password"
          onChange={(e) => update(referenceOnly(e.target.value))}
          onBlur={(e) => {
            e.target.value = "";
          }}
        />
      </EditorField>
    );
  }
  function endpoint(key: string, url: string | undefined, update: Update) {
    const problem = validEndpoint(url ?? "")
      ? null
      : t("automation.fields.https");
    return (
      <EditorField label={labels[key]} problem={problem}>
        <input
          type="url"
          dir="ltr"
          required
          defaultValue={url}
          onChange={(e) =>
            update(validEndpoint(e.target.value) ? e.target.value : "")
          }
        />
      </EditorField>
    );
  }
  function input(
    key: string,
    current: string | undefined,
    update: Update,
    rule: { safeParse: (s: string) => { success: boolean } } = fields.inbound
      .shape.signatureHeader,
    error = "headerError",
  ) {
    const duplicate =
      key === "timestampHeader" &&
      current &&
      current.toLowerCase() === inbound.signatureHeader?.toLowerCase();
    const problem = duplicate
      ? labels.distinct
      : current && !rule.safeParse(current).success
        ? labels[error]
        : null;
    return (
      <EditorField key={key} label={labels[key]} problem={problem}>
        <input
          required={key !== "authTimestamp"}
          dir={key === "name" ? "auto" : "ltr"}
          value={current ?? ""}
          onChange={(e) => update(e.target.value)}
        />
      </EditorField>
    );
  }
  function select<T extends string>(
    key: string,
    current: T | undefined,
    rule: { options: T[]; parse: (s: string) => T },
    update: (next: T) => void,
    localized = false,
  ) {
    return (
      <EditorField label={labels[key]}>
        <select
          required
          dir={localized ? undefined : "ltr"}
          value={current ?? ""}
          onChange={(e) => update(rule.parse(e.target.value))}
        >
          {!current && (
            <option value="" disabled>
              {t("automation.fields.choose")}
            </option>
          )}
          {rule.options.map((item) => (
            <option key={item} value={item}>
              {localized ? labels[item] : item}
            </option>
          ))}
        </select>
      </EditorField>
    );
  }
  type NumericKey<T> = {
    [K in keyof T]-?: T[K] extends number ? K : never;
  }[keyof T];
  function limit(
    key: NumericKey<typeof inbound> | NumericKey<typeof outbound>,
  ) {
    const incoming = key === "replayWindowSeconds" || key === "maxBodyBytes";
    const rule = (
      incoming ? fields.inbound.shape[key] : fields.outbound.shape[key]
    ).unwrap();
    const number = incoming ? inbound[key] : outbound[key];
    return (
      <EditorField key={key} label={labels[key]}>
        <input
          required
          dir="ltr"
          type="number"
          min={rule.minValue!}
          max={rule.maxValue!}
          value={Number.isNaN(number) ? "" : number}
          onChange={(event) =>
            (incoming ? setInbound : setOutbound)({
              [key]: event.target.valueAsNumber,
            })
          }
        />
      </EditorField>
    );
  }

  if (step === 2)
    return (
      <>
        <div className="settings-fields">
          {(["name", "id", "version"] as const).map((key) =>
            input(
              key,
              identity[key],
              (next) => change({ identity: { ...identity, [key]: next } }),
              fields.identity.shape[key],
              `${key}Error`,
            ),
          )}
          {select(
            "channelKind",
            definition.channelKind,
            fields.channelKind,
            (channelKind) => change({ channelKind }),
            true,
          )}
        </div>
        <fieldset className="settings-role-grid">
          <legend>{labels.capabilities}</legend>
          {fields.capabilities.keyof().options.map((key) => (
            <label key={key}>
              <input
                type="checkbox"
                checked={capabilities[key]}
                onChange={({ target }) =>
                  change({
                    capabilities: { ...capabilities, [key]: target.checked },
                  })
                }
              />
              {labels[key]}
            </label>
          ))}
        </fieldset>
      </>
    );

  if (step === 3)
    return (
      <>
        <div className="settings-fields">
          {(["path", "dedupePointer"] as const).map((key) =>
            input(
              key,
              inbound[key],
              (next) => setInbound({ [key]: next }),
              fields.inbound.shape[key],
              `${key}Error`,
            ),
          )}
          {(["signatureHeader", "timestampHeader"] as const).map((key) =>
            input(key, inbound[key], (next) => setInbound({ [key]: next })),
          )}
          {select(
            "hmacAlgorithm",
            inbound.hmacAlgorithm,
            fields.inbound.shape.hmacAlgorithm.unwrap(),
            (hmacAlgorithm) => setInbound({ hmacAlgorithm }),
          )}
          {reference(
            "webhookSecretRef",
            value.webhookSecretRef,
            (webhookSecretRef) => onChange({ ...value, webhookSecretRef }),
          )}
        </div>
        <details className={styles.details}>
          <summary>{labels.inboundOptions}</summary>
          <fieldset className="settings-role-grid">
            <legend>{labels.methods}</legend>
            {methods.map((method) => {
              const checked = inbound.methods.includes(method);
              return (
                <label key={method}>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={checked && inbound.methods.length === 1}
                    onChange={() =>
                      setInbound({
                        methods: checked
                          ? inbound.methods.filter((item) => item !== method)
                          : [...inbound.methods, method],
                      })
                    }
                  />
                  <bdi>{method}</bdi>
                </label>
              );
            })}
          </fieldset>
          <div className="settings-fields">
            {limit("replayWindowSeconds")}
            {limit("maxBodyBytes")}
          </div>
        </details>
        <div className="panel-heading">
          <h3>{labels.auth}</h3>
        </div>
        <div className="settings-fields">
          {select(
            "scheme",
            auth.scheme,
            fields.auth.shape.scheme,
            (scheme) => change({ auth: newAuth(scheme) }),
            true,
          )}
          {auth.scheme === "API_KEY_HEADER" &&
            input("header", auth.header, (header) => setAuth({ header }))}
          {auth.scheme === "HMAC" && (
            <>
              {select(
                "algorithm",
                auth.algorithm,
                fields.auth.shape.algorithm.unwrap(),
                (algorithm) => setAuth({ algorithm }),
              )}
              {input("authSignature", auth.signatureHeader, (signatureHeader) =>
                setAuth({ signatureHeader }),
              )}
              {input("authTimestamp", auth.timestampHeader, (v) =>
                setAuth({ timestampHeader: v || undefined }),
              )}
            </>
          )}
          {auth.scheme === "OAUTH2_CLIENT_CREDENTIALS" && (
            <>
              {endpoint("tokenUrl", auth.tokenUrl, (tokenUrl) =>
                setAuth({ tokenUrl }),
              )}
              <EditorField
                label={labels.scopes}
                problem={
                  fields.auth.shape.scopes.safeParse(auth.scopes).success
                    ? null
                    : labels.scopesError
                }
              >
                <input
                  dir="ltr"
                  defaultValue={auth.scopes?.join(" ")}
                  onChange={(event) =>
                    setAuth({
                      scopes: event.target.value.split(/\s+/).filter(Boolean),
                    })
                  }
                />
              </EditorField>
            </>
          )}
          {credentials[auth.scheme].map((key) =>
            reference(key, auth[key], (ref) => setAuth({ [key]: ref })),
          )}
        </div>
      </>
    );

  return (
    <>
      <div className="settings-fields">
        {select(
          "method",
          outbound.method,
          fields.outbound.shape.method,
          (method) => setOutbound({ method }),
        )}
        {endpoint("url", outbound.url, (url) => setOutbound({ url }))}
        {(["headers", "body"] as const).map((key) => (
          <EditorField
            className="settings-wide"
            key={key}
            label={labels[key]}
            problem={invalid[key] ? labels[`${key}Error`] : null}
          >
            <textarea
              required={key === "headers"}
              dir="ltr"
              spellCheck={false}
              rows={key === "headers" ? 3 : 6}
              defaultValue={JSON.stringify(outbound[key], null, 2)}
              onChange={({ target }) => {
                const patch = parseTemplate(key, target.value, auth.header);
                setInvalid({ ...invalid, [key]: !patch });
                if (patch) setOutbound(patch);
              }}
            />
          </EditorField>
        ))}
      </div>
      <details className={styles.details}>
        <summary>{labels.outboundOptions}</summary>
        <div className="settings-fields">
          {input(
            "idempotencyHeader",
            outbound.idempotencyHeader,
            (idempotencyHeader) => setOutbound({ idempotencyHeader }),
          )}
          {limit("retries")}
          {limit("timeoutMs")}
          {limit("maxRequestBytes")}
          {limit("maxResponseBytes")}
        </div>
      </details>
    </>
  );
}

function Picker({ value, onNext, onChange }: Props) {
  const { t, locale } = useI18n();
  const labels: Record<string, string> = providerMessages[locale];
  const name = useId();
  const [choice, choose] = useState<Definition | null>(null);
  const [attempt, setAttempt] = useState(false);
  const missing = attempt && !choice && !value;
  const options: [string, Definition | null][] =
    Object.entries(customHttpPresets);
  if (value) options.unshift(["resume", null]);
  return (
    <EditorForm
      onRevealInvalid={() => setAttempt(true)}
      onSubmit={() => {
        const draft = choice ? startDraft(choice) : value;
        if (!draft) return;
        onChange(draft);
        onNext(draft);
      }}
    >
      {options.map(([key, preset]) => (
        <label key={key} className={styles.preset}>
          <input
            type="radio"
            name={name}
            required
            checked={choice === preset}
            aria-describedby={missing ? name : undefined}
            onChange={() => choose(preset)}
          />
          <bdi>{labels[key]}</bdi>
        </label>
      ))}
      <div className={styles.actions}>
        {missing && (
          <small role="alert" className="field-error" id={name}>
            {t("automation.fields.choose")}
          </small>
        )}
        <Button variant="primary" type="submit">
          {labels.continue}
        </Button>
      </div>
    </EditorForm>
  );
}

export function ProviderConfiguration(props: Props) {
  const { step, value, onChange, onNext, onBack } = props;
  const { t, locale } = useI18n();
  const labels = providerMessages[locale];
  const title = useRef<HTMLHeadingElement>(null);
  const [rejected, setRejected] = useState(false);
  function advance() {
    if (!value) return;
    if (step === 4 && !configurationSchema.safeParse(value).success)
      return setRejected(true);
    onNext(value);
  }
  const previous = useRef(step);
  useLayoutEffect(() => {
    if (previous.current !== step) {
      title.current?.focus();
      setRejected(false);
    }
    previous.current = step;
  }, [step]);
  return (
    <section className={`panel ${styles.wizard}`}>
      <div className="panel-heading">
        <h2 ref={title} tabIndex={-1}>
          {labels[`step${step}`]}
        </h2>
      </div>
      {step === 1 || !value ? (
        <Picker {...props} />
      ) : (
        <EditorForm key={step} onSubmit={advance}>
          <Settings value={value} step={step} onChange={onChange} />
          <div className={styles.actions}>
            {step === 4 && rejected && (
              <small className="field-error" role="alert">
                {labels.invalid}
              </small>
            )}
            <Button onClick={onBack}>{t("shell.back")}</Button>
            <Button variant="primary" type="submit">
              {labels.continue}
            </Button>
          </div>
        </EditorForm>
      )}
    </section>
  );
}
