"use client";

import { useState } from "react";
import {
  type Row,
  type SupportTeam,
  type SupportOwner,
  type BotMediaAsset,
  isolate,
  actionPart,
  pluginLabel,
  groupActions,
} from "../shared";
import {
  NODE_TYPES,
  nodeForType,
  nextChoiceId,
  nextActionInputKey,
  renameActionInput,
  nodeTitle,
  workflowStepLabel,
} from "./flow-model";
import { useI18n } from "../../I18nProvider";
import { formatNumber } from "../../../lib/i18n/format";
import { operatorFailureMessage } from "../../../lib/operator-ui";
import { replaceWorkflowHandoffTarget } from "../../../lib/workflow-graph";
import { IconButton, Tag } from "../../design-system/kit";
import { MarketingIcon } from "../../MarketingIcon";
import styles from "./editor.module.css";
import { type BotFlowNode } from "../../../packages/core/src/bot-flow";
export function BotNodeEditor({
  node,
  nodes,
  actions,
  mediaAssets,
  uploadMediaAsset,
  supportTeams,
  supportOwners,
  isStart,
  isEntry,
  mainMenuEnabled,
  replace,
  patch,
  remove,
  canRemove,
  moveUp,
  moveDown,
  first,
  last,
}: {
  node: BotFlowNode;
  nodes: BotFlowNode[];
  actions: Row[];
  mediaAssets: BotMediaAsset[];
  uploadMediaAsset: (
    file: File,
    replacedAssetId?: string,
  ) => Promise<BotMediaAsset | null>;
  supportTeams: SupportTeam[];
  supportOwners: SupportOwner[];
  isStart: boolean;
  isEntry: boolean;
  mainMenuEnabled: boolean;
  replace: (node: BotFlowNode) => void;
  /** Changes the step as it is when an upload ends, not as it was when it began. */
  patch: (change: (node: BotFlowNode) => BotFlowNode) => void;
  remove: () => void;
  canRemove: boolean;
  moveUp: () => void;
  moveDown: () => void;
  first: boolean;
  last: boolean;
}) {
  const { locale, t } = useI18n();
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState("");
  const id = `bot-node-${node.id}`;
  const fallback = nodes.find((item) => item.id !== node.id)?.id ?? node.id;
  const changeType = (type: BotFlowNode["type"]) =>
    replace(nodeForType(type, node.id, fallback, actions, mediaAssets, t));
  const replaceOption = (
    choice: Extract<BotFlowNode, { type: "choice" }>,
    index: number,
    change: Partial<{ id: string; label: string; next: string }>,
  ) =>
    replace({
      ...choice,
      options: choice.options.map((item, itemIndex) =>
        itemIndex === index ? { ...item, ...change } : item,
      ),
    });
  return (
    <fieldset
      id={id}
      className={`bot-node-card ${styles.step}`}
      disabled={uploading}
      aria-busy={uploading}
    >
      <legend className="sr-only">
        {workflowStepLabel(node.id, { nodes }, "start", locale, t)}
      </legend>
      {isStart || isEntry ? (
        <p className={styles.stepTags}>
          {isStart ? <Tag hue="violet">{t("bot.node.first")}</Tag> : null}
          {isEntry ? <Tag hue="coral">{t("bot.entry.point")}</Tag> : null}
        </p>
      ) : null}
      <div className={`bot-node-fields ${styles.fields}`}>
        <label htmlFor={`${id}-type`}>
          {t("bot.node.type")}
          <select
            id={`${id}-type`}
            value={node.type}
            onChange={(event) =>
              changeType(event.target.value as BotFlowNode["type"])
            }
          >
            {!NODE_TYPES.includes(node.type) ? (
              <option value={node.type} disabled>
                {nodeTitle(node.type, t)}
              </option>
            ) : null}
            {NODE_TYPES.map((type) => (
              <option key={type} value={type}>
                {nodeTitle(type, t)}
              </option>
            ))}
          </select>
        </label>
        {node.type === "send_text" ? (
          <>
            <label htmlFor={`${id}-text`}>
              {t("bot.node.message")}
              <textarea
                id={`${id}-text`}
                required
                maxLength={4096}
                dir="auto"
                value={node.text}
                onChange={(event) =>
                  replace({ ...node, text: event.target.value })
                }
              />
            </label>
            <NextNodeSelect
              id={`${id}-next`}
              value={node.next}
              nodes={nodes}
              onChange={(next) => replace({ ...node, next })}
            />
          </>
        ) : null}
        {node.type === "send_media" ? (
          <>
            <label htmlFor={`${id}-asset`}>
              {t("bot.media.file")}
              <select
                id={`${id}-asset`}
                required
                value={node.assetId}
                onChange={(event) =>
                  replace({ ...node, assetId: event.target.value })
                }
              >
                <option value="">{t("bot.media.choose")}</option>
                {mediaAssets.map((asset) => (
                  <option key={asset.id} value={asset.id}>
                    {asset.filename}
                  </option>
                ))}
              </select>
            </label>
            <label htmlFor={`${id}-upload`}>
              {t("bot.media.upload")}
              <input
                id={`${id}-upload`}
                type="file"
                disabled={uploading}
                accept="image/png,image/jpeg,image/gif,image/webp,application/pdf,application/zip,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.openxmlformats-officedocument.presentationml.presentation,audio/ogg,audio/mpeg,audio/mp4,audio/webm,video/mp4"
                aria-describedby={`${id}-upload-help`}
                onChange={async (event) => {
                  const file = event.target.files?.[0];
                  if (!file) return;
                  setUploading(true);
                  setUploadError("");
                  try {
                    const asset = await uploadMediaAsset(
                      file,
                      node.assetId || undefined,
                    );
                    if (asset)
                      patch((current) =>
                        current.type === "send_media"
                          ? { ...current, assetId: asset.id }
                          : current,
                      );
                  } catch (problem) {
                    setUploadError(
                      operatorFailureMessage(
                        problem,
                        t("bot.media.uploadFailed"),
                      ),
                    );
                  } finally {
                    setUploading(false);
                    event.target.value = "";
                  }
                }}
              />
              <small id={`${id}-upload-help`}>
                {t(uploading ? "bot.media.uploading" : "bot.media.uploadHelp")}
              </small>
              {uploadError ? <small role="alert">{uploadError}</small> : null}
            </label>
            <label className="bot-form-wide" htmlFor={`${id}-caption`}>
              {t("bot.media.caption")}
              <textarea
                id={`${id}-caption`}
                maxLength={1024}
                dir="auto"
                value={node.caption ?? ""}
                onChange={(event) =>
                  replace({ ...node, caption: event.target.value || undefined })
                }
              />
              <small>{t("bot.media.captionHelp")}</small>
            </label>
            <NextNodeSelect
              id={`${id}-next`}
              value={node.next}
              nodes={nodes}
              onChange={(next) => replace({ ...node, next })}
            />
          </>
        ) : null}
        {node.type === "choice" ? (
          <>
            <label className="bot-form-wide" htmlFor={`${id}-prompt`}>
              {t("bot.node.question")}
              <textarea
                id={`${id}-prompt`}
                required
                maxLength={1024}
                dir="auto"
                value={node.prompt}
                onChange={(event) =>
                  replace({ ...node, prompt: event.target.value })
                }
              />
            </label>
            <fieldset className={`bot-choice-editor ${styles.choices}`}>
              <legend>{t("bot.node.options")}</legend>
              {node.options.map((option, index) => (
                <div className={`bot-choice-row ${styles.choice}`} key={index}>
                  <label htmlFor={`${id}-choice-${index}-label`}>
                    {t("bots.choice.label", {
                      number: formatNumber(index + 1, locale),
                    })}
                    <input
                      id={`${id}-choice-${index}-label`}
                      required
                      maxLength={80}
                      dir="auto"
                      value={option.label}
                      onChange={(event) =>
                        replaceOption(node, index, {
                          label: event.target.value,
                        })
                      }
                    />
                  </label>
                  <NextNodeSelect
                    id={`${id}-choice-${index}-next`}
                    label={t("bots.choice.then")}
                    value={option.next}
                    nodes={nodes}
                    onChange={(next) => replaceOption(node, index, { next })}
                  />
                  <IconButton
                    icon="trash"
                    label={t("bots.choice.remove", {
                      number: formatNumber(index + 1, locale),
                    })}
                    disabled={node.options.length === 1}
                    onClick={() =>
                      replace({
                        ...node,
                        options: node.options.filter(
                          (_, itemIndex) => itemIndex !== index,
                        ),
                      })
                    }
                  />
                </div>
              ))}
              <button
                type="button"
                className="button secondary small icon-action"
                disabled={node.options.length >= 10}
                onClick={() =>
                  replace({
                    ...node,
                    options: [
                      ...node.options,
                      {
                        id: nextChoiceId(node),
                        label: t("bot.node.newOption"),
                        next: fallback,
                      },
                    ],
                  })
                }
              >
                <MarketingIcon name="plus" />
                {t("bot.node.addOption")}
              </button>
            </fieldset>
          </>
        ) : null}
        {node.type === "request_location" ? (
          <>
            <label htmlFor={`${id}-prompt`}>
              {t("bot.node.requestMessage")}
              <textarea
                id={`${id}-prompt`}
                required
                maxLength={1024}
                dir="auto"
                value={node.prompt}
                onChange={(event) =>
                  replace({ ...node, prompt: event.target.value })
                }
              />
            </label>
            <NextNodeSelect
              id={`${id}-next`}
              value={node.next}
              nodes={nodes}
              onChange={(next) => replace({ ...node, next })}
            />
          </>
        ) : null}
        {node.type === "send_location" ? (
          <>
            <label htmlFor={`${id}-latitude`}>
              {t("bot.node.latitude")}
              <input
                id={`${id}-latitude`}
                required
                type="number"
                min={-90}
                max={90}
                step="any"
                inputMode="decimal"
                value={node.latitude}
                onChange={(event) =>
                  replace({ ...node, latitude: Number(event.target.value) })
                }
              />
            </label>
            <label htmlFor={`${id}-longitude`}>
              {t("bot.node.longitude")}
              <input
                id={`${id}-longitude`}
                required
                type="number"
                min={-180}
                max={180}
                step="any"
                inputMode="decimal"
                value={node.longitude}
                onChange={(event) =>
                  replace({ ...node, longitude: Number(event.target.value) })
                }
              />
            </label>
            <label htmlFor={`${id}-name`}>
              {t("bot.node.locationName")}
              <input
                id={`${id}-name`}
                maxLength={160}
                dir="auto"
                value={node.name ?? ""}
                onChange={(event) =>
                  replace({ ...node, name: event.target.value || undefined })
                }
              />
            </label>
            <label htmlFor={`${id}-address`}>
              {t("bot.node.address")}
              <input
                id={`${id}-address`}
                maxLength={500}
                dir="auto"
                value={node.address ?? ""}
                onChange={(event) =>
                  replace({ ...node, address: event.target.value || undefined })
                }
              />
            </label>
            <NextNodeSelect
              id={`${id}-next`}
              value={node.next}
              nodes={nodes}
              onChange={(next) => replace({ ...node, next })}
            />
          </>
        ) : null}
        {node.type === "send_template" ? (
          <>
            <label htmlFor={`${id}-template-name`}>
              {t("bot.node.templateName")}
              <input
                id={`${id}-template-name`}
                required
                pattern="[a-z0-9_]{1,512}"
                maxLength={512}
                dir="ltr"
                value={node.templateName}
                onChange={(event) =>
                  replace({ ...node, templateName: event.target.value })
                }
              />
            </label>
            <label htmlFor={`${id}-template-language`}>
              {t("bot.node.templateLanguage")}
              <input
                id={`${id}-template-language`}
                required
                pattern="[a-z]{2,3}(_[A-Z]{2})?"
                maxLength={16}
                dir="ltr"
                value={node.languageCode}
                onChange={(event) =>
                  replace({ ...node, languageCode: event.target.value })
                }
              />
            </label>
            <label
              className="bot-form-wide"
              htmlFor={`${id}-template-transcript`}
            >
              {t("bot.node.templateTranscript")}
              <textarea
                id={`${id}-template-transcript`}
                required
                maxLength={4096}
                dir="auto"
                value={node.transcriptText}
                onChange={(event) =>
                  replace({ ...node, transcriptText: event.target.value })
                }
              />
              <small>{t("bot.node.templateTranscriptHelp")}</small>
            </label>
            <fieldset className="bot-action-inputs">
              <legend>{t("bot.node.templateParameters")}</legend>
              {node.bodyParameters.map((parameter, index) => (
                <div key={index}>
                  <label htmlFor={`${id}-template-parameter-${index}`}>
                    {t("bot.node.templateParameter", {
                      number: formatNumber(index + 1, locale),
                    })}
                    <input
                      id={`${id}-template-parameter-${index}`}
                      required
                      maxLength={1024}
                      dir="auto"
                      value={parameter}
                      onChange={(event) =>
                        replace({
                          ...node,
                          bodyParameters: node.bodyParameters.map(
                            (value, itemIndex) =>
                              itemIndex === index ? event.target.value : value,
                          ),
                        })
                      }
                    />
                  </label>
                  <button
                    type="button"
                    className="button secondary small"
                    onClick={() =>
                      replace({
                        ...node,
                        bodyParameters: node.bodyParameters.filter(
                          (_, itemIndex) => itemIndex !== index,
                        ),
                      })
                    }
                  >
                    {t("bot.node.removeValue")}
                  </button>
                </div>
              ))}
              <button
                type="button"
                className="button secondary small"
                disabled={node.bodyParameters.length >= 20}
                onClick={() =>
                  replace({
                    ...node,
                    bodyParameters: [
                      ...node.bodyParameters,
                      t("bot.node.newParameter"),
                    ],
                  })
                }
              >
                {t("bot.node.addParameter")}
              </button>
              <small>{t("bot.node.templateParametersHelp")}</small>
            </fieldset>
            <NextNodeSelect
              id={`${id}-next`}
              value={node.next}
              nodes={nodes}
              onChange={(next) => replace({ ...node, next })}
            />
          </>
        ) : null}
        {node.type === "whatsapp_flow" ? (
          <>
            <label htmlFor={`${id}-flow-id`}>
              {t("bot.node.flowId")}
              <input
                id={`${id}-flow-id`}
                required
                pattern="[1-9][0-9]{0,31}"
                maxLength={32}
                inputMode="numeric"
                dir="ltr"
                value={node.flowId}
                onChange={(event) =>
                  replace({ ...node, flowId: event.target.value })
                }
              />
            </label>
            <label htmlFor={`${id}-flow-screen`}>
              {t("bot.node.flowScreen")}
              <input
                id={`${id}-flow-screen`}
                pattern="[A-Za-z][A-Za-z0-9_]{0,63}"
                maxLength={64}
                dir="ltr"
                value={node.screen ?? ""}
                onChange={(event) =>
                  replace({ ...node, screen: event.target.value || undefined })
                }
              />
            </label>
            <label className="bot-form-wide" htmlFor={`${id}-flow-prompt`}>
              {t("bot.node.flowPrompt")}
              <textarea
                id={`${id}-flow-prompt`}
                required
                maxLength={1024}
                dir="auto"
                value={node.prompt}
                onChange={(event) =>
                  replace({ ...node, prompt: event.target.value })
                }
              />
            </label>
            <label htmlFor={`${id}-flow-button`}>
              {t("bot.node.flowButton")}
              <input
                id={`${id}-flow-button`}
                required
                maxLength={30}
                dir="auto"
                value={node.buttonLabel}
                onChange={(event) =>
                  replace({ ...node, buttonLabel: event.target.value })
                }
              />
            </label>
            <NextNodeSelect
              id={`${id}-next`}
              value={node.next}
              nodes={nodes}
              onChange={(next) => replace({ ...node, next })}
            />
            <fieldset className="bot-action-inputs">
              <legend>{t("bot.node.flowData")}</legend>
              {Object.entries(node.data).map(([key, inputValue], index) => (
                <div key={index}>
                  <label htmlFor={`${id}-flow-data-${index}-key`}>
                    {t("bot.node.field")}
                    <input
                      id={`${id}-flow-data-${index}-key`}
                      required
                      pattern="[a-z][a-z0-9_.\-]{0,127}"
                      dir="ltr"
                      value={key}
                      onChange={(event) =>
                        replace({
                          ...node,
                          data: renameActionInput(
                            node.data,
                            key,
                            event.target.value,
                          ),
                        })
                      }
                    />
                  </label>
                  <label htmlFor={`${id}-flow-data-${index}-value`}>
                    {t("bot.node.template")}
                    <input
                      id={`${id}-flow-data-${index}-value`}
                      required
                      maxLength={2000}
                      dir="auto"
                      value={inputValue}
                      onChange={(event) =>
                        replace({
                          ...node,
                          data: { ...node.data, [key]: event.target.value },
                        })
                      }
                    />
                  </label>
                  <button
                    type="button"
                    className="button secondary small"
                    onClick={() =>
                      replace({
                        ...node,
                        data: Object.fromEntries(
                          Object.entries(node.data).filter(
                            ([inputKey]) => inputKey !== key,
                          ),
                        ),
                      })
                    }
                  >
                    {t("bot.node.removeValue")}
                  </button>
                </div>
              ))}
              <button
                type="button"
                className="button secondary small"
                disabled={Object.keys(node.data).length >= 25}
                onClick={() => {
                  const key = nextActionInputKey(node.data);
                  replace({
                    ...node,
                    data: { ...node.data, [key]: "{{message.text}}" },
                  });
                }}
              >
                {t("bot.node.addFlowData")}
              </button>
              <small>{t("bot.node.flowDataHelp")}</small>
            </fieldset>
          </>
        ) : null}
        {node.type === "action" ? (
          <>
            <label htmlFor={`${id}-action`}>
              {t("bot.node.action")}
              <select
                id={`${id}-action`}
                required
                value={node.actionId}
                onChange={(event) =>
                  replace({ ...node, actionId: event.target.value })
                }
              >
                {!actions.some(
                  (action) => String(action.action_key) === node.actionId,
                ) ? (
                  <option value={node.actionId}>
                    {node.actionId} · {t("automation.common.unavailable")}
                  </option>
                ) : null}
                {groupActions(
                  actions.filter((action) => action.state === "ACTIVE"),
                ).map((plugin) => (
                  <optgroup key={plugin.key} label={pluginLabel(plugin.key)}>
                    {plugin.actions.map((action) => (
                      <option
                        key={String(action.id)}
                        value={String(action.action_key)}
                      >
                        {String(action.name)} · {actionPart(action.action_key)}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </label>
            <NextNodeSelect
              id={`${id}-success`}
              label={t("bot.node.onSuccess")}
              value={node.onSuccess}
              nodes={nodes}
              onChange={(onSuccess) => replace({ ...node, onSuccess })}
            />
            <NextNodeSelect
              id={`${id}-failure`}
              label={t("bot.node.onFailure")}
              value={node.onFailure}
              nodes={nodes}
              onChange={(onFailure) => replace({ ...node, onFailure })}
            />
            <fieldset className="bot-action-inputs">
              <legend>{t("bot.node.requestValues")}</legend>
              {Object.entries(node.input).map(([key, inputValue], index) => (
                <div key={index}>
                  <label htmlFor={`${id}-input-${index}-key`}>
                    {t("bot.node.field")}
                    <input
                      id={`${id}-input-${index}-key`}
                      required
                      pattern={"[a-z][a-z0-9_.\\-]{0,127}"}
                      dir="ltr"
                      value={key}
                      onChange={(event) =>
                        replace({
                          ...node,
                          input: renameActionInput(
                            node.input,
                            key,
                            event.target.value,
                          ),
                        })
                      }
                    />
                  </label>
                  <label htmlFor={`${id}-input-${index}-value`}>
                    {t("bot.node.template")}
                    <input
                      id={`${id}-input-${index}-value`}
                      required
                      maxLength={2000}
                      dir="auto"
                      value={inputValue}
                      onChange={(event) =>
                        replace({
                          ...node,
                          input: { ...node.input, [key]: event.target.value },
                        })
                      }
                    />
                  </label>
                  <button
                    type="button"
                    className="button secondary small"
                    onClick={() =>
                      replace({
                        ...node,
                        input: Object.fromEntries(
                          Object.entries(node.input).filter(
                            ([inputKey]) => inputKey !== key,
                          ),
                        ),
                      })
                    }
                  >
                    {t("bot.node.removeValue")}
                  </button>
                </div>
              ))}
              <button
                type="button"
                className="button secondary small"
                onClick={() => {
                  const key = nextActionInputKey(node.input);
                  replace({
                    ...node,
                    input: { ...node.input, [key]: "{{message.text}}" },
                  });
                }}
              >
                {t("bot.node.addValue")}
              </button>
              <small>
                {t("bot.node.templateHelp", {
                  example: isolate("{{message.text}}"),
                })}
              </small>
            </fieldset>
          </>
        ) : null}
        {node.type === "handoff" ? (
          <>
            <label htmlFor={`${id}-target`}>
              {t("bot.node.handoffDestination")}
              <select
                id={`${id}-target`}
                value={node.target}
                onChange={(event) =>
                  replace(
                    replaceWorkflowHandoffTarget(
                      node,
                      event.target.value as
                        "FIXED" | "CLIENT_PRIMARY" | "CLIENT_ESCALATION",
                      supportTeams[0]?.id ?? "",
                    ),
                  )
                }
              >
                <option value="CLIENT_PRIMARY">
                  {t("bot.node.clientPrimary")}
                </option>
                <option value="CLIENT_ESCALATION">
                  {t("bot.node.clientEscalation")}
                </option>
                <option value="FIXED">{t("bot.node.fixedTeam")}</option>
              </select>
              <small>{t("bot.node.escalationHelp")}</small>
            </label>
            {node.target === "FIXED" ? (
              <>
                <label htmlFor={`${id}-group`}>
                  {t("bot.node.teamReference")}
                  <select
                    id={`${id}-group`}
                    required
                    value={node.zammadGroupId}
                    onChange={(event) =>
                      replace({ ...node, zammadGroupId: event.target.value })
                    }
                  >
                    {!supportTeams.some(
                      (team) => team.id === node.zammadGroupId,
                    ) ? (
                      <option value={node.zammadGroupId}>
                        {node.zammadGroupId
                          ? t("bot.node.unavailableTeam")
                          : t("bot.assignments.selectTeam")}
                      </option>
                    ) : null}
                    {supportTeams.map((team) => (
                      <option key={team.id} value={team.id}>
                        {team.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label htmlFor={`${id}-owner`}>
                  {t("bot.node.fixedOwner")}
                  <select
                    id={`${id}-owner`}
                    value={node.zammadOwnerId ?? ""}
                    onChange={(event) => {
                      const { zammadOwnerId: _previousOwner, ...fixed } = node;
                      void _previousOwner;
                      replace({
                        ...fixed,
                        ...(event.target.value
                          ? { zammadOwnerId: event.target.value }
                          : {}),
                      });
                    }}
                  >
                    <option value="">{t("bot.node.automaticOwner")}</option>
                    {node.zammadOwnerId &&
                    !supportOwners.some(
                      (owner) =>
                        owner.id === node.zammadOwnerId &&
                        owner.active &&
                        owner.groupIds.includes(node.zammadGroupId),
                    ) ? (
                      <option value={node.zammadOwnerId}>
                        {t("bot.node.unavailableOwner")}
                      </option>
                    ) : null}
                    {supportOwners
                      .filter(
                        (owner) =>
                          owner.active &&
                          owner.groupIds.includes(node.zammadGroupId),
                      )
                      .map((owner) => (
                        <option key={owner.id} value={owner.id}>
                          {owner.name}
                        </option>
                      ))}
                  </select>
                  <small>{t("bot.node.fixedOwnerHelp")}</small>
                  {node.zammadOwnerId &&
                  !supportOwners.some(
                    (owner) =>
                      owner.id === node.zammadOwnerId &&
                      owner.active &&
                      owner.groupIds.includes(node.zammadGroupId),
                  ) ? (
                    <small className="bot-inline-error" role="alert">
                      {t("bot.node.unavailableOwner")}
                    </small>
                  ) : null}
                </label>
              </>
            ) : null}
            <label className="bot-form-wide" htmlFor={`${id}-main-menu-mode`}>
              {t("bot.mainMenu.handoff")}
              <select
                id={`${id}-main-menu-mode`}
                name={`${node.id}_main_menu_mode`}
                aria-describedby={`${id}-main-menu-help`}
                value={node.mainMenuReturn ? "custom" : "generated"}
                onChange={(event) => {
                  const next = { ...node };
                  if (event.target.value === "custom")
                    next.mainMenuReturn = {
                      label: t("bot.mainMenu.defaultLabel"),
                    };
                  else delete next.mainMenuReturn;
                  replace(next);
                }}
              >
                <option value="generated">{t("bot.mainMenu.generated")}</option>
                <option value="custom" disabled={!mainMenuEnabled}>
                  {t("bot.mainMenu.custom")}
                </option>
              </select>
              <small id={`${id}-main-menu-help`}>
                {t(
                  mainMenuEnabled
                    ? "bot.mainMenu.handoffHelp"
                    : "bot.mainMenu.enableHelp",
                )}
              </small>
            </label>
            {node.mainMenuReturn ? (
              <label
                className="bot-form-wide"
                htmlFor={`${id}-main-menu-label`}
              >
                {t("bot.mainMenu.label")}
                <input
                  id={`${id}-main-menu-label`}
                  name={`${node.id}_main_menu_label`}
                  dir="auto"
                  required
                  value={node.mainMenuReturn.label}
                  aria-invalid={
                    !mainMenuEnabled ||
                    !node.mainMenuReturn.label ||
                    node.mainMenuReturn.label !==
                      node.mainMenuReturn.label.trim() ||
                    [...node.mainMenuReturn.label].length > 20
                  }
                  aria-describedby={`${id}-main-menu-label-help`}
                  onChange={(event) =>
                    replace({
                      ...node,
                      mainMenuReturn: { label: event.target.value },
                    })
                  }
                />
                <small id={`${id}-main-menu-label-help`}>
                  {t("bot.mainMenu.labelError", {
                    min: formatNumber(1, locale),
                    max: formatNumber(20, locale),
                  })}
                </small>
              </label>
            ) : null}
            <label htmlFor={`${id}-priority`}>
              {t("bot.node.priority")}
              <select
                id={`${id}-priority`}
                value={node.priority}
                onChange={(event) =>
                  replace({
                    ...node,
                    priority: event.target.value as typeof node.priority,
                  })
                }
              >
                <option value="1 low">{t("bot.node.low")}</option>
                <option value="2 normal">{t("bot.node.normal")}</option>
                <option value="3 high">{t("bot.node.high")}</option>
              </select>
            </label>
            <label className="bot-form-wide" htmlFor={`${id}-message`}>
              {t("bot.node.customerMessage")}
              <textarea
                id={`${id}-message`}
                maxLength={1024}
                dir="auto"
                value={node.message ?? ""}
                onChange={(event) =>
                  replace({ ...node, message: event.target.value || undefined })
                }
              />
            </label>
          </>
        ) : null}
        {node.type === "end" ? (
          <p className="bot-node-note">{t("bot.node.endHelp")}</p>
        ) : null}
      </div>
      <details className={styles.advanced}>
        <summary>{t("bots.step.advanced")}</summary>
        <div className={styles.fields}>
          {node.type === "choice" ? (
            <>
              <label htmlFor={`${id}-button-label`}>
                {t("bot.node.listButtonLabel")}
                <input
                  id={`${id}-button-label`}
                  maxLength={20}
                  dir="auto"
                  aria-describedby={`${id}-button-label-help`}
                  value={node.buttonLabel ?? ""}
                  onChange={(event) =>
                    replace({
                      ...node,
                      buttonLabel: event.target.value || undefined,
                    })
                  }
                />
                <small id={`${id}-button-label-help`}>
                  {t("bot.node.listButtonLabelHelp", {
                    max: formatNumber(20, locale),
                  })}
                </small>
              </label>
              {node.options.map((option, index) => (
                <label key={index} htmlFor={`${id}-choice-${index}-id`}>
                  {t("bots.choice.id", {
                    number: formatNumber(index + 1, locale),
                  })}
                  <input
                    id={`${id}-choice-${index}-id`}
                    required
                    pattern={"[a-z][a-z0-9_\\-]{0,63}"}
                    dir="ltr"
                    value={option.id}
                    onChange={(event) =>
                      replaceOption(node, index, { id: event.target.value })
                    }
                  />
                </label>
              ))}
            </>
          ) : null}
          <span className={styles.order}>
            <button
              type="button"
              className="button secondary small"
              disabled={first}
              onClick={moveUp}
            >
              {t("bot.node.moveUp")}
            </button>
            <button
              type="button"
              className="button secondary small"
              disabled={last}
              onClick={moveDown}
            >
              {t("bot.node.moveDown")}
            </button>
          </span>
        </div>
      </details>
      <button
        type="button"
        className={`button secondary small icon-action ${styles.remove}`}
        disabled={!canRemove}
        title={
          canRemove ? t("bot.node.removeTitle") : t("bot.node.removeBlocked")
        }
        onClick={remove}
      >
        <MarketingIcon name="trash" />
        {t("bot.node.remove")}
      </button>
    </fieldset>
  );
}

export function NextNodeSelect({
  id,
  value,
  nodes,
  onChange,
  label,
}: {
  id: string;
  value: string;
  nodes: BotFlowNode[];
  onChange: (value: string) => void;
  label?: string;
}) {
  const { locale, t } = useI18n();
  return (
    <label htmlFor={id}>
      {label ?? t("bot.node.next")}
      <select
        id={id}
        required
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        {nodes.map((node) => (
          <option key={node.id} value={node.id}>
            {workflowStepLabel(node.id, { nodes }, "start", locale, t)}
          </option>
        ))}
      </select>
    </label>
  );
}
