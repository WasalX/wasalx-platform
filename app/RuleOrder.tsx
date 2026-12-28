"use client";
import { busyButton } from "./design-system/primitives";

import { useState } from "react";
import { inOrder } from "../lib/rule-editing";
import { formatNumber } from "../lib/i18n/format.ts";
import {
  operatorFailureMessage,
  operatorLocalFailure,
} from "../lib/operator-ui.ts";
import { IconButton } from "./design-system/kit";
import { useI18n } from "./I18nProvider";
import { ModalDialog } from "./ModalDialog";
import {
  readActiveRuleSets,
  useActiveRuleSets,
  useRuleDraft,
} from "./rule-sets-client";
import styles from "./Rules.module.css";

/** Moves the rules of one list; the new order is a draft until it is published. */
export function RuleOrder({
  close,
  mutationHeaders,
  saved,
}: {
  close: () => void;
  mutationHeaders: Record<string, string>;
  saved: (draftId: string) => void;
}) {
  const { locale, t } = useI18n();
  const { error: loadError, load, sets } = useActiveRuleSets();
  const drafts = useRuleDraft(mutationHeaders);
  const [setId, setSetId] = useState<string | null>(null);
  const [order, setOrder] = useState<string[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lists = (sets ?? []).filter((set) => (set.rules?.length ?? 0) > 1);
  const list = lists.find((set) => set.id === setId) ?? lists[0];
  const rules = (list?.rules ?? []).toSorted(
    (left, right) => left.priority - right.priority,
  );
  const savedOrder = rules.map((rule) => String(rule.id));
  const ids = order ?? savedOrder;
  const move = (index: number, by: -1 | 1) => {
    const next = [...ids];
    [next[index], next[index + by]] = [next[index + by]!, next[index]!];
    setOrder(next);
    setError(null);
  };
  const save = async () => {
    if (!list || saving) return;
    setSaving(true);
    setError(null);
    try {
      const current = (await readActiveRuleSets()).find(
        (set) => set.id === list.id,
      );
      if (!current)
        throw operatorLocalFailure(t("library.rule.changedElsewhere"));
      saved(
        await drafts.saveNextVersion(
          current.id,
          inOrder(current.rules ?? [], ids),
        ),
      );
    } catch (problem) {
      setError(operatorFailureMessage(problem, t("tenant.rules.errors.save")));
    } finally {
      setSaving(false);
    }
  };
  return (
    <ModalDialog
      aria-labelledby="rule-order-title"
      className="modal-backdrop"
      close={saving ? () => {} : close}
    >
      <div className="modal">
        <div className="modal-head">
          <h2 id="rule-order-title">{t("library.rule.changeOrder")}</h2>
          <button
            aria-label={t("common.actions.close")}
            disabled={saving}
            {...busyButton(saving)}
            onClick={close}
            type="button"
          >
            ×
          </button>
        </div>
        <div className={styles.order}>
          {lists.length > 1 ? (
            <label htmlFor="rule-order-list">
              {t("library.rule.list")}
              <select
                disabled={saving}
                id="rule-order-list"
                onChange={(event) => {
                  setSetId(event.target.value);
                  setOrder(null);
                }}
                value={list?.id}
              >
                {lists.map((set) => (
                  <option key={set.id} value={set.id}>
                    {set.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {sets === null && !loadError ? (
            <p role="status">{t("library.loading")}</p>
          ) : null}
          <ol aria-label={t("library.rule.list")}>
            {ids.map((id, index) => {
              const name = rules.find((rule) => rule.id === id)?.name ?? "";
              return (
                <li key={id}>
                  <span>{formatNumber(index + 1, locale)}</span>
                  <b>
                    <bdi>{name}</bdi>
                  </b>
                  <IconButton
                    className={styles.up}
                    disabled={saving || index === 0}
                    icon="chevrondown"
                    label={t("library.rule.moveUp", { name })}
                    onClick={() => move(index, -1)}
                  />
                  <IconButton
                    disabled={saving || index === ids.length - 1}
                    icon="chevrondown"
                    label={t("library.rule.moveDown", { name })}
                    onClick={() => move(index, 1)}
                  />
                </li>
              );
            })}
          </ol>
          {(error ?? loadError) ? (
            <div className="settings-feedback error" role="alert">
              <span>!</span>
              <p>{error ?? loadError}</p>
              {loadError ? (
                <button
                  className="button small"
                  onClick={() => void load()}
                  type="button"
                >
                  {t("common.actions.retry")}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
        <div className="modal-actions">
          <button
            className="button secondary"
            disabled={saving}
            {...busyButton(saving)}
            onClick={close}
            type="button"
          >
            {t("tenant.rules.actions.cancel")}
          </button>
          <button
            className="button primary"
            disabled={saving || !list || ids.join() === savedOrder.join()}
            onClick={() => void save()}
            type="button"
          >
            {t(saving ? "tenant.rules.actions.saving" : "library.rule.publish")}
          </button>
        </div>
      </div>
    </ModalDialog>
  );
}
