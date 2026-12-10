---
name: WasalX
description: The operator portal for WhatsApp and email customer service on top of a help desk.
colors:
  # Light theme (.theme-light). Dark values are in the Colors section. Source: app/design-system/tokens.css
  page: "#f7f7f8"
  sidebar: "#ffffff"
  surface: "#ffffff"
  surface-raised: "#f7f7f8"
  surface-selected: "#efeff1"
  border: "#e4e4e7"
  border-strong: "#cfcfd5"
  text: "#18181b"
  text-muted: "#696970"
  text-subtle: "#6f6f76"
  accent: "#6557d8"
  accent-strong: "#5141c8"
  accent-solid: "#6557d8"
  accent-solid-hover: "#5141c8"
  success: "#14744d"
  warning: "#965608"
  danger: "#b73737"
  danger-solid: "#7b2a2a"
  on-solid: "#ffffff"
  provider-whatsapp-groups: "#16855a" # token --wx-color-provider-waha
  provider-meta: "#1769e0"
typography:
  heading:
    fontFamily: "Geist Sans, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1.5rem"
    fontWeight: 650
    lineHeight: 1.25
    letterSpacing: "-0.03em"
  title:
    fontFamily: "Geist Sans, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1rem"
    fontWeight: 650
    lineHeight: 1.25
  body:
    fontFamily: "Geist Sans, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.43
  label:
    fontFamily: "Geist Sans, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 550
    lineHeight: 1.25
  mono:
    fontFamily: "Geist Mono, ui-monospace, Consolas, monospace"
    fontSize: "0.75rem"
    fontWeight: 400
  display:
    fontFamily: "Geist Sans, ui-sans-serif, system-ui, sans-serif"
    fontSize: "3.75rem"
    fontWeight: 750
    lineHeight: 1.1
    letterSpacing: "-0.04em"
  arabic:
    fontFamily: "Noto Sans Arabic, Geist Sans, ui-sans-serif, system-ui, sans-serif"
rounded:
  control: "0.375rem"
  panel: "0.5rem"
  dialog: "0.75rem"
spacing:
  "1": "0.25rem"
  "2": "0.5rem"
  "3": "0.75rem"
  "4": "1rem"
  "6": "1.5rem"
  "8": "2rem"
  "12": "3rem"
  "16": "4rem"
components:
  button:
    backgroundColor: "{colors.surface-raised}"
    textColor: "{colors.text}"
    rounded: "{rounded.control}"
    height: "2.25rem"
    padding: "0 0.75rem"
  button-primary:
    backgroundColor: "{colors.accent-solid}"
    textColor: "{colors.on-solid}"
    rounded: "{rounded.control}"
    height: "2.25rem"
  button-primary-hover:
    backgroundColor: "{colors.accent-solid-hover}"
  status-badge:
    backgroundColor: "{colors.surface-raised}"
    textColor: "{colors.text-muted}"
    rounded: "{rounded.dialog}"
    padding: "0.25rem 0.5rem"
  data-panel:
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.panel}"
  dialog:
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.dialog}"
    width: "min(520px, 100%)"
---

# Design System: WasalX

The look-and-feel contract for the WasalX portal: what ships, as built from `app/design-system/tokens.css`, `primitives.css`, `primitives.tsx`, `app/globals.css` and the Storybook stories. When this file and the code disagree, the code is the fact and this file is updated.

## Overview

**Creative North Star: "The Quiet Control Room"**

WasalX is an Operate surface. Operators route WhatsApp and email conversations, manage groups and connections, and recover failed deliveries. The interface is a dense, calm, neutral workspace: zinc greys, one violet accent, thin borders, small type and almost no decoration. Status color carries meaning, and nothing else is colorful. Brand lives in precise details (the violet accent, Geist type, tight letter-spacing on headings), never in ornament.

The public pages (marketing, invitations, privacy) share the tokens but may be more expressive. The signed-in portal (`/app`, `/platform`) stays quiet.

**Key Characteristics:**
- Dark and light themes, chosen by the user or by `prefers-color-scheme` (`app/boundary-preferences.ts`); both are first-class. Pages outside the app shells (the tenant and platform sign-in error pages, the tenant access-denied and role-unavailable pages, the not-found page and the platform loading screen) follow the same stored or system preference through `BoundaryThemeScope`, which takes the surface from the request path as a whole first segment (`/apps` is public), so the first paint already has that theme. No page outside the public site hard-codes a theme. Pages on the public surface, including the privacy pages, every page under `/invitations` and a not-found page on a public path, stay light, like the public site. The root canvas (`html`) takes the active theme's page color, so overscroll and the area past the content never show the browser default.
- English and Arabic, with `dir` set on `<html>` from the locale (`app/layout.tsx`). Every layout must mirror correctly.
- Density over whitespace: 12-14 px working text, 34-36 px controls, tables as the main pattern.
- Tonal layering, not shadows, separates surfaces.
- Accessibility target: WCAG 2.2 AA on every screen, in both themes and both languages.

## Colors

One neutral zinc ramp, one violet accent, three status colors and two provider marks.

### Primary
- **Signal Violet** (light `#6557d8`, dark `#8c7cf4`; solid `#6557d8`/`#6d5ce7`): focus rings, links, selected state, the primary action. `accent-wash` (9-12 % violet) is for selected or focused fills.

### Neutral
- **Page / Sidebar / Surface / Raised / Selected**: light `#f7f7f8 / #ffffff / #ffffff / #f7f7f8 / #efeff1`; dark `#09090b / #0d0d0f / #111113 / #161619 / #1d1d21`.
- **Border / Border strong**: light `#e4e4e7 / #cfcfd5`; dark `#29292e / #3a3a42`.
- **Text / Muted / Subtle**: light `#18181b / #696970 / #6f6f76`; dark `#f3f3f5 / #92929d / #85858f`.

### Status and provider
- **Success / Warning / Danger**: light `#14744d / #965608 / #b73737`; dark `#45c58a / #f3ad4e / #f06b6b`. Each status badge keeps 4.5:1 text contrast on its 6% tint over every surface. Status color is always paired with a word or an icon, never color alone. **Danger solid** (`--wx-color-danger-solid`, light `#7b2a2a`, dark `#954242`) is the fill behind white text on a destructive button.
- **Provider marks**: WhatsApp groups green (`--wx-color-provider-waha`: `#16855a` light, `#22a06b` dark) and Meta blue (`--wx-color-provider-meta`, `#1769e0`). Use them only to identify a channel; the public pages' WhatsApp icon uses the WhatsApp groups green.

### Named Rules
**The One Accent Rule.** Violet is the only hue used for interaction. Any other color means status or provider.
**The Token-Only Rule.** New code uses `var(--wx-color-*)` (or the legacy `--bg/--surface/--text/...` aliases). No hex, `rgb()` or named color outside `tokens.css`; tints are `color-mix()` of a token. `tests/design-system-governance.test.mjs` enforces this for every `app/**/*.css` file except `tokens.css`.
**The AA Rule.** Text and solid-action pairs meet 4.5:1 in both themes; the governance test checks it.

## Typography

**Latin:** Geist Sans / Geist Mono (local, pinned files). **Arabic:** Noto Sans Arabic (variable, `font-display: swap`), switched by `[lang="ar"]`, with Geist Sans next in the stack so Latin text in Arabic pages stays in Geist.

**Character:** a neutral grotesk used small and tight: utilitarian, precise, never decorative.

### Hierarchy (tokens `--wx-font-size-1..7` = 12, 13, 14, 16, 20, 24, 32 px)
- **Heading** (650, 24 px, letter-spacing -0.03em): page and dialog titles.
- **Title** (650, 14-16 px, -0.015em): panel and section heads.
- **Body** (400, 13-14 px, line height 1.43; 1.6 for prose, max 45-65ch).
- **Label / table** (550, 12 px): table headers, badges, field labels, buttons.
- **Right-to-left:** no letter-spacing on any text except codes; Arabic letters join.
- **Display** (750, `--wx-font-size-display` 60 px, -0.04em): the public-page hero only, fluid from 32 px.
- **Mono** (12 px): only for values an operator may copy (codes, references). Never for raw ids or internal names. On the platform console, a worker key is such a value: show it in mono with a visible label, wrapped rather than truncated so the whole key shows in both directions. Never show a UUID or slug.

**The Scale Rule.** Use only the size tokens (the 7 steps, plus display for the public hero). A public heading may be fluid: `clamp(<token>, <token> + <n>vw, <token>)`. The governance test rejects any raw `px`/`rem` in a font size in any app stylesheet, also inside `clamp()`.

## Layout

- **Shell:** a fixed start-side sidebar (`--wx-sidebar-width` 15rem) plus the content area (`--wx-content-max` 90rem). Primary navigation inside the sidebar groups links into three quiet sections (Operate, Channels & Automation, Workspace) with `--wx-font-size-1` and `--wx-color-text-subtle` headings, omitting any section that has no visible items for the active role; on the 72 px collapsed tablet rail, headings hide visually behind 1 px dividers while keeping their accessible group names. The workspace toolbar is at least 57 px and grows with its text, so it never overflows onto the sidebar (`globals.css`); `--wx-topbar-height` (3.5rem) is used by the platform console. The global workspace top bar holds only shell utilities (breadcrumb, locale switcher, theme toggle, notifications); primary creation actions such as "+ Connect number" live in their owning view header (and Overview's empty-workspace setup panel when no numbers are connected), keeping one solid violet primary action per screen. The root's `scroll-padding-top` is that token plus `--wx-space-4`, so a control scrolled into view by focus or script stops below either sticky top bar (WCAG 2.4.11). The routing editor heading adds `--wx-space-12` of `scroll-margin-top`, so the summary above it is never left in a strip beside the toolbar controls (WCAG 2.5.8).
- **At 760 px and below** (the shell breakpoint): the sidebar becomes a top bar with one grid (the workspace switcher on row 1, the menu toggle and profile on row 2, the navigation below), the brand and system health are hidden, and the app shell is a block. The top-bar breadcrumb shows only the current page, on one line with an ellipsis. Individual screens refine at other widths (for example 520 px and 480 px); new screens use 760 px unless their layout needs another.
- **Tabs and relative times:** a set of views, such as Message delivery filters or the Inbox's customer and group conversations, is a tab strip (`.tabs`, current tab marked by text colour and underline plus `aria-pressed`). At 760 px and below the Settings section menu is the same strip. In forced-colors mode, active tabs, navigation items and selected controls use `Highlight` fills and borders with `HighlightText` labels (with distinct `:focus-visible` outlines) so active state stays unmistakable without relying on stripped backgrounds or shadows (WCAG 1.4.1, 1.4.11). It keeps each label and its count on one line and scrolls sideways inside its own strip when the tabs do not fit. Relative times never wrap (`.delivery-table`, the privacy tables and `.review-table` keep each `time` on one line); on a phone card a secondary action such as "Create a corrected support reply" moves to its own row instead of squeezing the time (`.delivery-table`).
- **Spacing:** `--wx-space-1..16` (4 px base: 4, 8, 12, 16, 24, 32, 48, 64). **The Spacing Rule.** `padding`, `margin`, `gap` and `inset` and their longhands use only a defined `var(--wx-space-*)` step, `0` or a 1 px hairline (`calc()`, `max()` and `clamp()` of these, `%`, `vw`, `env()` and `auto` are fine). A negative offset is `calc(-1 * var(--wx-space-*))`. There are no in-between steps: snap to the nearest one, and on a tie take the smaller unless that drops a 44 px or 24 px target. Width, height and `min-*` target sizes are not spacing. The governance test enforces this for every app stylesheet.
- **Direction:** logical properties only (`inline-start/end`, `padding-inline`, `text-align: start`). Physical `left/right` is a defect; `tests/design-system-governance.test.mjs` enforces logical properties across every `app/**/*.css` stylesheet. A direction-bearing text mark (↗, ⇢) carries `.mirror-rtl`, which mirrors it in right-to-left.
- **Code and data fields** (JSON, IDs, template names, keys) set `dir="ltr"` so they keep left-to-right order on RTL pages; their labels and errors follow the page direction.
- **Tenant-written text** (prompts, option labels, step summaries) is isolated with `dir="auto"`, `<bdi>` or a first-strong isolate inside translated sentences, so English punctuation stays in place on Arabic pages and the reverse.
- **Workflow canvas:** in right-to-left the canvas mirrors: steps flow from right to left, with inputs on the right and outputs on the left. Saved node positions stay left-to-right, so one layout serves both locales. Neighbouring steps leave room for an edge label between them. On phones (760 px and below) the canvas opens on the first step at a readable zoom and pans to the rest; the minimap takes its colours from tokens.
- **Tables:** 37 px headers, 57 px rows; wide tables sit in an `overflow-x: auto` wrapper and never scroll the whole page. On phones (760 px and below) a table whose status, primary value (such as an amount) or row actions would scroll off screen stacks each row instead: the table adds the shared `.stacked-table` class and places its cells on the card (Message delivery `.delivery-table`, Managed groups `.group-table`, Messaging connections `.connection-table`, Team members `.team-members-table`, Support access requests `.support-requests-table`, Client ownership `.routing-table`, and in `MetaCostUsage.module.css` the Meta cost usage `.usageTable`, published statements `.statementTable` and statement adjustments `.adjustmentTable`; Privacy legal holds `.privacy-holds-table`, Privacy requests `.privacy-requests-table` and the operator review queue `.review-table`; above 760 px the Privacy requests table keeps its row actions on one line, and tenant free text in a cell is capped and wraps inside its cap, so a long value never widens the table past its panel: a privacy scope readback (`.privacy-readback`) or review context is sized to its text up to `12rem`, and a hold reason wraps inside an `18rem` cap, which the table may narrow further at tablet widths; the readback, review context and hold reason are spaced at `--wx-line-height-default` at every width, the readback's set on its `.privacy-readback` element because the readback itself is inline on a phone card), with each status badge at the inline end of the card's first row; the primary value comes first after the row's name, time or period (a cost card shows its amount right after its time or period, and a client card its route); a card whose row controls sit beside a note (Managed groups: the Active switch and its activation note) puts them on its last row instead, with the row action at the inline end. Cells on a card align to the top of their row (`align-items: start`), so a label beside a taller cell does not drop. A cell whose value needs its column name on the card sets `data-label`, shown above the value. A "select all" checkbox (`.select-column`) stays visible above the cards, on one header-coloured bar across the full card width. On Managed groups, the bar labels whether it selects or clears all visible groups. Each phone card labels the automation switch with its current state. A chip (`.tag`) is an inline block, so a long label wraps inside its pill.
- **Card actions:** a card's actions share one row, in reading order, when they fit; at 760 px and below they stack at equal full width. The shared `.wx-card-actions` primitive gives this layout to Client routing connector cards, the Client routing draft editor's source, client and match-value cards, and group message actions.

## Elevation & Depth

Flat with tonal layering: page → surface → raised → selected, separated by 1 px borders. Only these two shadows give elevation; the governance test enforces this for every app stylesheet. Rings without blur (`0 0 0 <width> <token color>`) are allowed for focus, status halos and 1 px edges:
- **Control** (`0 1px 1px var(--wx-color-control-shadow)`): the resting button.
- **Dialog** (`0 1.5rem 5rem var(--wx-color-shadow)`): dialogs and drawers over `--wx-color-overlay`, and the public pages' inbox showcase window.
In forced-colors mode, dialogs drop the shadow and use `CanvasText` borders.

## Shapes

Three radii: control 6 px, panel 8 px, dialog 12 px (also the pill radius of status badges). Borders are 1 px; `border-strong` is for controls. Radii in every app stylesheet use only these tokens (plus `0`, `inherit` and `50%` for circles). No thick one-side accent borders or inset side bars (detector `side-tab`); a selected row uses a full 1 px accent ring. The governance test checks both.

## Components

The target set is the primitives in `app/design-system/primitives.tsx` and `primitives.css` (Storybook "Foundation", "Controls", "OperationalStates"). New screens use the primitives; legacy screens converge on them when they are touched.

- **Button** (`Button` / `.wx-button`): 36 px high, 12 px/550, control radius. Variants: `secondary` (the default, raised), `primary` (solid violet), `danger` (danger text plus a tinted border). It has a loading spinner, `disabled` at 0.56 opacity, and focus as a 2 px violet `outline` with a 2 px offset. Legacy `.button.primary` uses the same solid violet; a destructive action (Revoke, Remove, Release) is a danger button (`.connection-detail-danger-button`), never red text.
- **Icons** (`MarketingIcon` in `app/MarketingIcon.tsx`): 24 px line icons in `currentColor`, always `aria-hidden`. A button that starts with an icon, such as a plus on a create action, adds `.icon-action` so the icon sits at `--wx-icon-size-inline` (16 px) before its label. Each sidebar navigation item has its own icon at `--wx-icon-size-inline`; only direction-bearing icons, such as `send`, mirror in Arabic. The top bar theme button shows `sun` in the dark theme and `moon` in the light theme, and the notification button shows `bell`, both at `--wx-icon-size-inline`. The Team member dialog protection note shows `shield` in its notice mark at the same size. A search field starts with `search` at `--wx-icon-size-inline`. Never use a text glyph such as the fullwidth plus (U+FF0B) or the telephone recorder (U+2315); the app fonts have no glyph for them.
- **Status badge** (`StatusBadge` / `.wx-status`): pill, dot plus label, tones neutral/success/warning/danger. A badge and the note beneath it share one tone: a working connection that is not ready yet (Meta routing held, incoming messages not verified) shows its "Working" badge and its reason in the warning tone, and an active team member whose ticket account access is not verified shows its "Active" badge and note in the warning tone (danger when the account differs or cannot be checked).
- **Operational state** (`OperationalState`): one panel for loading (skeleton), empty, partial, fatal and recovery states, with a title, one plain sentence and at most one action. Every data view must have all of these states. A record that cannot be found, including one from another workspace (the same 404), shows a not-found state that says it may have been removed or belong to another workspace and offers a way back to its list, never retry; retry is only for transient failures, and no loading text stays once loading has failed. While a lazy part of a panel, drawer or dialog loads, it shows the compact `SectionLoading` state ("Loading this section…"); `WorkspaceLoading` is only for whole views. Both are a plain `role="status"` region without `aria-busy`, and a slot that always loads beside another uses `quiet` so the text is announced once, unless the other slot's code is already loaded. A skeleton loader puts `aria-busy="true"` on the skeleton and announces through one plain `role="status"` text inside it, never a busy live region.
- **Data panel** (`DataPanel`): bordered panel with a header row and a table; sparse or dense density. A section heading inside a panel (Support teams' Member access) uses the same `.panel-heading` title and body sizes, and a settings form's fieldset (Settings, Meta template preparation, Meta cost and statements, Meta routing review, ticket routing defaults, the Group inbox participant picker) draws no border: its legend is a title above the fields. Card groups, where each choice or step is its own bordered card (the Workflows editor cards, `.provider-options`, `.rule-command-config` and the `.settings-role-grid` role tiles), keep their border and are outside this rule.
- **Dialog** (`ModalDialog.tsx`): at most 520 px, including the global `Ctrl+K` / `Cmd+K` Quick-Jump palette (`QuickJumpDialog.tsx`), privacy request, hold and confirm dialogs. Two named wide exceptions: the two-pane rule history editor (at most 960 px) and the privacy record-detail reader (`.privacy-detail-dialog`, at most 48rem), a reader of record details, not a form. Both are listed in the design-system governance test, which reads every px, rem and em length in each dialog width (inside `min()`, `clamp()` and `calc()` too) and fails on any other dialog over 520 px or with any part of its width it cannot read, such as `max()`, `vw`, `ch` or `var()`. Every dialog uses the dialog radius and shadow, scrolls inside, traps focus and closes on Escape. On close, focus returns to the control that opened it. A dialog opened from a link or a reload has no such control, so focus goes to the record's row action when the dialog names one (`returnFocus`), or else to the page heading, never the page body. When a dialog swaps its content and removes the focused control, focus moves to the new content's heading. A not-found state that replaces a record already loaded (a later refresh answers 404) always takes focus on its heading, and it drops the record's unsaved edits, so closing it never asks to discard them. Header, body and footer share one 16 px inline inset, and the header and footer dividers run edge to edge.
- **Unavailable guided step:** when the workspace's capability reports a guided path as unavailable, the step states that limit first, in its heading and a short explanation of the manual path, and offers the fallback as the step's one primary button, never a link (Connect number step 2: "Use manual setup"). The step counter stays the same on the fallback form ("2/3"). The rule reads only the capability flag, never the provider; where the guided path is available, the step is unchanged and the fallback stays a secondary link. The Connect number dialog makes one decision for step 2 from the capability and the latest attempt for both purposes (new number and add access), and the step counter, the purpose question and the body all read it. An attempt for either purpose keeps step 2's normal view, with the purpose question so the operator can reach it, while it is open (an attempt that is not completed, cancelled, expired or failed), and after it completes while the step is shown, until the operator leaves the step. The step leads with the limit only when neither purpose has such an attempt: an attempt already completed when the step loads, or one that is cancelled, expires or fails while it is shown, leads with the limit, the same as with no attempt. The decision is recomputed whenever either attempt changes; until it is known, including on a return to step 2, all three show the normal step. When the limit view removes the focused control, focus moves to the limit heading; otherwise focus stays where it is.
- **Drawer** (`.group-drawer`): a side sheet from the inline end, at most 720 px wide and full height; the group configuration editor is the one centred two-pane sheet, at most 920 px wide. Drawers keep the dialog shadow, focus trap and Escape-to-close, scroll inside a `ScrollRegion`, and are not held to the 520 px Dialog width. They keep the same 16 px inset in the header, the body and the cells under each section heading, so text edges line up.
- **Scroll region** (`ScrollRegion` in `app/tenant-ui.tsx`): any area that scrolls on its own (wide table, drawer body, transcript) uses it; it requires a name (`aria-label` or `aria-labelledby`) and sets `role="region"` and `tabIndex={0}` so keyboard users can scroll it. `WideTable` wraps it.
- **Toast**: bottom, inline-end, inverted colors, at most 520 px.
- **Inputs**: 34-38 px, raised background, `border-strong`, body text size (14 px). Single-line inputs and selects across screens, dialogs, settings, privacy, Meta forms and list-pane filter bars use a fixed block size equal to `--wx-control-height` so the Arabic font's line height cannot grow them (the governance test lists each filter-bar rule, and a new filter bar joins that list). Fixed-height selects keep zero block padding (`padding-block: 0`) so Arabic text fits inside the control height without vertical clipping. An optional field's hint, "(optional)", sits on the label line. A required field whose button checks it on press shows "(required)" on its label line, inside the element that names the field: the span a text input names with `aria-labelledby`, or the wrapping `<label>` of a checkbox (the existing-groups acceptance). The marker is `aria-hidden` because the `required` attribute already announces it. A rejected or missing field shows one catalogue sentence under it in `.field-error` (`danger`, 12 px, `app/globals.css`), linked with `aria-describedby` before any help text, so neither the error nor the help joins the field's name. This is the rule for new and changed forms: the submit or step button stays enabled, and pressing it with a rejected field shows every error and moves focus to the first rejected field. Each converted form that submits sets `noValidate`, so the browser's own message never replaces the catalogue error. The one exception is the Meta transition review: it cancels the `invalid` event only for its converted fields (the approval kind and its two confirmations). Its eight other fields still show the browser's message: payment source, arrangement, receiving business ID, terms version, terms text, and the evidence, template and flow checksums. In the converted forms, every text and number check comes from the control API's own rule in `packages/core/src/operator-field-rules.ts`, so a value the form accepts is never rejected for a reason it could have named; a checkbox or select is checked only for a choice. Each form checks the exact text it sends (trimmed wherever the form trims it), and its submit step, including embedded signup's Start, uses the same rule on that text. Connect number's name is typed on step 1, before the Meta setup path is chosen, so every Meta name takes embedded signup's rule (1 to 100 characters after trimming, no control characters), which advanced manual setup also accepts; a linked-device name takes 1 to 160 characters after trimming. A rejection the server names by field code shows under that field and takes focus. The marker text is `common.forms.required`. Forms that follow the rule: Connect number (the connection name, Meta advanced manual setup, the existing-groups acceptance, and Meta "Start setup", which returns to the fields when a failed create has cleared the token), the Meta access-token replacement, Official groups "Create group", Team invite (email, display name and expiry), the automation agent-label dialog and the platform Meta transition review's approval kind. Forms and fields not yet converted are tracked in #1516. A field that is empty because nothing was typed yet shows no error until that press. Focus uses a violet border, a 3 px `accent-wash` ring and the shared 2 px violet outline (`Highlight` in forced colors). Every placeholder uses the one `::placeholder` rule in `app/globals.css`: `subtle` text at full opacity, meeting 4.5:1 on the surface and raised backgrounds in both themes. A field inside a container with its own focus ring (the search box) hides its outline except in forced colors; every rejected field (`aria-invalid="true"`) uses the shared rule in `app/globals.css` with a `danger` border and, on focus, a 2 px `danger` outline that takes precedence over screen-level field rules. The search box's input can shrink (`min-width: 0`), so it never pushes the `/` in-page filter hint out of the box (while `Ctrl K` opens the global Quick-Jump palette from the desktop topbar); at 760 px and below both keyboard hints and the desktop Quick-Jump trigger are hidden, since a touch phone has no shortcut key. Date and time fields (#1445) keep the native `date`, `datetime-local` and `time` controls for their keyboard entry, mobile pickers and screen-reader support. The browser draws their value in its own interface language, not the page's, so every one in `app/` is a `NativeDateField` (`app/tenant-ui.tsx`), which shows the chosen value once more below the field, in the page locale, through `formatNativeDateValue` (`lib/i18n/format.ts`, the `formatDateTime` styles). The line repeats the wall-clock value exactly as chosen, in the zone the label names (UTC for the Meta cost period, the operator's local time for the Meta routing observation). It is `text-muted` at 12 px and is the field's accessible description (`aria-describedby`). It sits after the `<label>`, never inside it, so it never joins the field's name. The field's own help text (the `help` prop, `subtle` at 12 px) sits outside the label too, between it and the line, so the field's name is the label alone (#1480). Every field's description keeps one order: its error, then its help text, then the value line. `NativeDateField` has no error yet, so a date field's description reads the help text first, then the line; one that gains an error puts it before both. The `.native-date-field` wrapper takes the label's place in the form layout. An empty field shows no line, only any help text the field already has. The design-system governance test fails on a native date or time `<input>` in `app/` outside `NativeDateField`.
- **Switch and radio** (WCAG 1.4.11, 3:1 on their surface in both themes): the `.switch` off track is `subtle` with an `on-solid` thumb, and the on track is violet. In forced-colors mode, `.switch` draws explicit system-color track and thumb borders (`ButtonBorder`/`ButtonText` off, `Highlight`/`HighlightText` on, `GrayText` disabled) with `Highlight` focus outlines, and drawn `.choice` radios revert to `appearance: auto`. Each toggle switch keeps a stable, fixed accessible name describing the setting (never flipping between opposite verbs such as "Pause …" and "Activate …") and conveys its current state through `aria-pressed` (or `role="switch"` with `aria-checked`) plus a visible state caption where shown (WCAG 4.1.2). Number choices (`.choice` radios in Meta signup) are drawn: a 2 px `subtle` ring, a violet ring and dot when checked, and a `border-strong` ring on a raised fill when disabled. A destructive solid button fills with **Danger solid** in both themes.

- **Workspace picker:** When a signed-in operator has more workspaces available, “Load more workspaces” appends the next page. The active workspace stays marked. Keyboard focus moves from the load button to the first new choice, and a status message announces the result. A temporary service failure keeps the choices and load button available. If the list changed and its continuation is stale, the picker discards the old choices and checks workspace access again from the first page. Escape returns focus to the switcher.

## Do's and Don'ts

- **Do** write all copy through `lib/i18n/messages/{en,ar}`; both catalogues keep the same keys (enforced by the `DictionaryFor` type and `tests/i18n-foundation.test.mjs`).
- **Do** write product Arabic (the signed-in app, invitation, sign-in, access and error pages) in short Modern Standard Arabic. Only marketing copy (`lib/i18n/messages/ar/marketing.ts`) uses the conversational Saudi voice (checked in `tests/i18n-foundation.test.mjs`).
- **Do** write operator language: what happened and what to do next. **Don't** show internal or provider names (Zammad, WAHA, GOWS, Keycloak), raw ids, raw JSON, stack traces, HTTP codes or test words. This rule covers tenant-facing screens. On the platform console, worker keys appear as labelled mono references, and engine names (GOWS, NOWEB) may appear as plain text. Never show UUIDs or slugs there.
- **Do** show an API error as catalogue text: `operatorFailureMessage` or `apiError` maps its code, with a translated fallback for unknown codes. **Don't** render or rethrow the API's own `error`, `message` or `safe_error` text, which is English only (enforced by `tests/api-boundary-safety.test.mjs`).
- **Do** name a provider on a staff screen (the platform console) only where it labels that provider's figure, such as its capacity or usage counter. **Don't** name internal components there either: no control API, database identities or worker internals.
- **Do** keep a visible keyboard focus on every interactive element (including `<summary>` disclosures, links and focusable targets) in both themes and in forced colors. **Don't** remove an `outline` without an equivalent that survives forced colors.
- **Do** keep interactive targets at least 24 × 24 px on desktop (WCAG 2.5.8, including `<summary>` disclosures, modal close buttons and topbar breadcrumbs) and at least 44 px on coarse pointers: `@media (any-pointer: coarse)` sets a 44 px minimum block size on buttons, inputs, selects, text areas, disclosures and every `.button` and `.wx-button`, including a link styled as one (a link `.button` lays out as an inline flex box, like `.wx-button`, so the minimum applies), and a 44 px minimum inline size on every button (except the `.switch` track, which has its own 44 × 44 hit area) and disclosure, so a short label such as a ticket number still gets a 44 × 44 target. Where a 44 px box cannot fit (the sidebar pin in the 72 px tablet rail), the control keeps its drawn size with a centred 44 × 44 hit area, like the switch. A button drawn over a field's inline end (the routing combobox clear button) fills the field's height, and the field reserves its full width in end padding on coarse pointers. A field with text keeps `dir="auto"`, and its button shares the direction the browser resolves for the value (`.routing-combobox-control` in `app/Groups.tsx`); an empty field and its button follow the page direction. As a result the padding is always on the button's side and the button never covers the text. A CSS `:dir()` selector cannot do this, because the build lowers it to `:lang()`. Keep all of this for new controls.
- **Do** make every link that starts a sign-in or sign-out a plain `<a>`. **Don't** use a prefetching Next `<Link>` for it: prefetching starts a sign-in each time the page renders (#1498).
- **Do** start a control's accessible name with the words it shows when an `aria-label` adds context, such as "View details: {name} connection" for a "View details" row action, in English and Arabic (WCAG 2.5.3); a control whose label is its visible text needs no `aria-label`. `tests/label-in-name.test.mjs` checks catalogue-built names and every `expectAxeClean` audit runs `label-content-name-mismatch`.
- **Do** respect `prefers-reduced-motion` (durations drop to 0, spinners and skeletons stop). Motion is 120-200 ms with the enter/exit eases.
- **Don't** add a hue, a shadow, a radius or a font size outside the tokens. **Don't** use gradients on working surfaces.
- **Do** show a mockup before any new screen; the Design lead approves it against this file.

## Speed

Page budgets for the portal. A miss becomes a board item.

| Measure | Budget | How it is measured |
| --- | --- | --- |
| `/app` first-load JavaScript | [Gzip and brotli byte limits](tests/app-first-load-js-budget.json) | Union of the client entry's dependencies and the static dependencies of every client reference `/app` renders, read from the production build's asset manifest (`dist/server/__vite_rsc_assets_manifest.js`); gzip level 9, brotli quality 11 (Node zlib); CI reports the measured bytes and enforces both limits in `tests/rendered-html.test.mjs`. The build id comes from the Git source tree (`next.config.ts`) and the RSC compatibility id from the build id (`patches/vinext@1.0.0-beta.5.patch`), so one source builds identical client bytes; PR CI builds twice and fails on any client byte difference. Because the tree changes with every commit, the budget test first swaps the RSC compatibility id and the content hashes in client file names for same-length stand-ins that do not depend on the build id and stay distinct per file (seeded by the file's stem and its content with build-id strings fixed; the test fails if two files share one), so a commit that changes no code measures the same and the measurement never reads lower than distinct names would; CI also reports the as-built size |
| Largest Contentful Paint (LCP) | At most 2.5 s | Each signed-in `/app` view on DEV, on desktop and a 390 px phone; lab measurement, median of 5 cold loads, recorded with the commit and image digests |
| Interaction to Next Paint (INP) | At most 200 ms on the view's main interaction | Each signed-in `/app` view on DEV, on desktop and a 390 px phone; lab measurement, median of 5 cold loads, recorded with the commit and image digests |
| Cumulative Layout Shift (CLS) | At most 0.1 | Each signed-in `/app` view on DEV, on desktop and a 390 px phone; lab measurement, median of 5 cold loads, recorded with the commit and image digests |
