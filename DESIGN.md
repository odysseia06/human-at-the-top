---
name: "Human at the Top"
description: "A desktop workspace for reviewing changes and following agent runs."
colors:
  ink: "#191d27"
  muted: "#5e6470"
  line: "#dcdedc"
  rail: "#fdfcf8"
  paper: "#f6f6f3"
  accent: "#1148c4"
  orange: "#c44a17"
  green: "#19724c"
  amber: "#91510a"
  blue: "#1649a4"
  red: "#b42e24"
  soft: "#e8efff"
  surface: "#fff"
  control: "#d4d8d1"
  focus: "#406edb"
  accent-hover: "#103ba0"
  accent-active: "#122f78"
  studio: "#fbf9f4"
  selected-text: "#122345"
  selection: "#d7e5ff"
typography:
  headline:
    fontFamily: "'Segoe UI Variable Text', 'Segoe UI', system-ui, sans-serif"
    fontSize: "2.08rem"
    fontWeight: 650
    lineHeight: 1.2
    letterSpacing: "-0.038em"
  section:
    fontFamily: "'Segoe UI Variable Text', 'Segoe UI', system-ui, sans-serif"
    fontSize: "1.1rem"
    fontWeight: 620
    lineHeight: 1.35
    letterSpacing: "-0.018em"
  title:
    fontFamily: "'Segoe UI Variable Text', 'Segoe UI', system-ui, sans-serif"
    fontSize: "1.14rem"
    fontWeight: 620
    lineHeight: 1.5
    letterSpacing: "-0.016em"
  body:
    fontFamily: "'Segoe UI Variable Text', 'Segoe UI', system-ui, sans-serif"
    fontSize: "15px"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "'Segoe UI Variable Text', 'Segoe UI', system-ui, sans-serif"
    fontSize: "0.86rem"
    fontWeight: 620
    lineHeight: 1.5
  meta:
    fontFamily: "'Segoe UI Variable Text', 'Segoe UI', system-ui, sans-serif"
    fontSize: "0.84rem"
    fontWeight: 400
    lineHeight: 1.5
  code:
    fontFamily: "'Cascadia Mono', Consolas, monospace"
    fontSize: "0.88rem"
    fontWeight: 400
    lineHeight: 1.6
rounded:
  badge: "5px"
  control: "7px"
  notice: "8px"
  panel: "13px"
  dialog: "14px"
spacing:
  icon: "6px"
  field: "7px"
  action: "9px"
  meta: "12px"
  compact: "16px"
  dialog: "24px"
components:
  button-primary:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.surface}"
    rounded: "{rounded.control}"
    padding: "10px 16px"
  button-primary-hover:
    backgroundColor: "{colors.accent-hover}"
  button-primary-active:
    backgroundColor: "{colors.accent-active}"
  button-secondary:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    padding: "8px 12px"
  button-secondary-hover:
    backgroundColor: "{colors.soft}"
  button-small:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    padding: "6px 10px"
  button-plain:
    textColor: "{colors.muted}"
    rounded: "{rounded.control}"
    padding: "{spacing.icon}"
  input:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    padding: "8px 12px"
  navigation:
    backgroundColor: "{colors.rail}"
    width: "207px"
    padding: "0 15px"
  status-plan:
    textColor: "{colors.amber}"
    typography: "{typography.label}"
  decision-panel:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.panel}"
  run-stages:
    padding: "0 22px 17px"
    textColor: "{colors.muted}"
  dialog:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.dialog}"
---

# Design System: Human at the Top

## Overview

The board puts decisions beside ongoing work, backlog and shipped requests. Follow an agent conversation into the patch, exact test and recorded result. Routes and Timeline keep the ticket selected when moving between activity views.

**Key Characteristics**

- Aligned counts and times
- One shared border around related rows
- Connected stages with a single current marker

## Colors

- **Primary.** Cobalt marks the primary button, active tab and current stage. Set selected navigation in cobalt on pale blue.
- **Status.** Green marks active runs, approvals and completed work. Amber flags plans awaiting approval and paused or draining queues. Blue identifies triage, work in progress and links to code. Red marks blockers and requested changes.
- **Neutral.** White panels sit on warm gray. Use ink for titles, muted text for context, fine gray lines between rows and a stronger border on fields.

**The Status Rule.** Give each work state a written label. Pair it with an icon in lists so color is a second cue.

## Typography

Use the Segoe UI text stack with tabular numerals. Balance page and section headings. Let request titles wrap. Use smaller type for status labels, IDs and times. Reserve monospace for code, revisions, diffs and key hints.

## Layout

The board fills the workspace alongside a 207px sidebar. Below 819px of content width, columns wrap into pairs. At 540px they scroll horizontally. The Decisions view uses a centered 1240px reading area. The queue takes the narrower column (32%, minimum 280px) with a 4% gutter. Limit reading and settings views to 890px and prose to 76ch.

| Maximum viewport width | Adjustment |
| --- | --- |
| 1190px | Narrow the sidebar to 178px. |
| 920px | Move navigation into a 222px drawer. Keep both columns. |
| 740px | Stack decisions, queue and activity with 18px side padding. Wrap tabs, stack form fields and allow two lines of decision summary. |

## Elevation & Depth

**The Shared Edge Rule.** Divide adjacent decisions with a fine line inside one flat panel.

Board cards and dialogs cast a soft shadow. A translucent backdrop separates them from the desk. The navigation drawer dims the rest of the page with a flat overlay.

## Shapes

Use small rounded rectangles for counts and controls, larger corners around panels and dialogs, and circles for stage markers. Draw icons with rounded stroke ends and joins on a 24-unit grid.

## Components

- **Board.** Group work by stage. Keep the first visible decision beside the collapsible Ferry Office scene. Prefer real work over Daybook when both are visible. Keep all work accessible when the scene is hidden.
- **Activity.** On the dark Routes map, branch into independent reviewers and rejoin at the decision. Timeline shows measured duration and the actual ordering of the same calls.
- **Tests.** Separate changed lines, recorded check output and any explicitly labeled simulation.

- **Navigation.** The selected row combines a pale blue fill with cobalt text and icons. Inside a request, a cobalt underline identifies the active tab.
- **Decisions.** Make the whole row a link. Place the state, ID, type and age above the title, with a short explanation below. On hover, tint the row and turn the chevron cobalt.
- **Run stages.** Connect five markers vertically. Completed stages show green checks. The current stage pairs a cobalt center with a bold label. A missing check has an amber exclamation mark. A stopped run replaces the sequence with a warning.
- **Controls.** Pair filled primary buttons with white outlined alternatives. Use small buttons for queue controls and plain buttons for utilities. Align field labels above inputs. Show keyboard focus with a cobalt outline (3px, offset 3px).
- **Dialogs.** Keep the title and actions visible while content scrolls. The dialog rises 6px as it opens. Disable transitions and animation when reduced motion is requested.

## Ferry Office

The sidebar uses the Route symbol and custom HATT lettering from study 09 in `web/logo.svg` at 105 × 27 px. The diagonal in the first letter repeats the connection between the two stops. The lettering is outlined and needs no installed font. The logo links back to the board.

`web/mark.svg` supplies the symbol alone for the browser tab. The Windows application, window and tray share `desktop/icons/icon.ico`, rendered from the same vector on a white rounded tile for contrast on light and dark backgrounds. Linux uses `desktop/icons/icon.png`, the largest image from that file.

The owner's choice of the Istanbul ferry gives the board one shared illustration. Deniz is a black cat with a white blaze, Derya is a gray heron and Ege is a gull with a chipped beak. Their actions describe the team as a whole. Use the written session record to identify who worked on a ticket.

The three original PNGs in `web/ferry/` were made with built-in image generation on 2026-12-12. The owner selected the Ferry Office character study as the reference for the first two assets.

| Asset | Use |
| --- | --- |
| `crew.png` | Six columns by four rows. `web/art.js` maps 100 Turkish names to portraits by position in `web/names.js`. Preserve that order and sort only in the picker. Keep session IDs internal so names can recur without numeric suffixes. |
| `handoff.png` | Ege brings an envelope to the blue chair for decisions, triage or permissions in the current board view. The envelope carries no approval mark. |
| `crossing.png` | A companion scene derived from the handoff. Ege inspects the tea when no handoff is waiting. |

Size portraits at 24px in a dense row, 28px on a roomy ticket, 32px in the agent and conversation lists, 36px beside a message and 48px in a session heading. Link verdicts to the recorded session. Older reviews without a session ID may use a unique matching review event for the same commit, role, verdict and summary. When the match is ambiguous, show the role alone.

## Do's and Don'ts

- Do keep the Sample label beside the project name, including on narrow screens.
- Do show the commit range and local check result alongside review evidence.
- Don't show a missing check as complete.
- Don't use the primary merge action to mark a change understood.
