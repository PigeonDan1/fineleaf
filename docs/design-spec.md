# Fineleaf Visual Design Specification

## Brand Identity

- **Name**: **Fineleaf** — *Fine* (precision polishing) + *leaf* (printed manuscript page).
- **Positioning**: Threaded review for human–agent paper polishing — open-source (MIT) and self-hosted.
- **Brand Mark (`FineleafMark`)**: A minimal geometric vector emblem combining an angled crisp page corner/leaf split with a cobalt editorial margin line (`#2563EB`) and deep ink serif contour (`#0F172A`). Never reuse third-party AI model logos (e.g., Gemini sparkle) for Fineleaf itself or for generic AI reviewer attribution.

```svg
<svg viewBox="0 0 28 28" width="26" height="26" fill="none" aria-hidden="true">
  <rect x="3" y="3" width="22" height="22" rx="6" fill="#EFF6FF" stroke="#BFDBFE" stroke-width="1.2"/>
  <path d="M9 20.5C9 13.5 13.2 8.5 20 7.5C19 14.3 14.5 18.8 9 20.5Z" fill="#2563EB" fill-opacity="0.16" stroke="#2563EB" stroke-width="1.7" stroke-linejoin="round"/>
  <path d="M9 20.5L15.8 13.2" stroke="#0F172A" stroke-width="1.6" stroke-linecap="round"/>
  <path d="M18.8 17.5H20.8M17.2 20H20.8" stroke="#059669" stroke-width="1.6" stroke-linecap="round"/>
</svg>
```

---

## Color System & Editorial Typography

Dark mode uses three surface levels above the workspace canvas. Paper, cards, and dialogs sit on `--bg-surface`. Inputs and quotes use `--bg-subtle`, and selected controls use `--bg-elevated`. Each theme also sets the browser's `color-scheme` for native controls.

| Token | Light | Dark | Role |
|---|---|---|---|
| `--bg-canvas` | `#F6F5F1` | `#14171C` | Workspace and side rails |
| `--bg-surface` | `#FFFFFF` | `#1B1F26` | Paper sheet, cards, drawers |
| `--bg-subtle` | `#F8F8F6` | `#222730` | Toolbar pills, quotes, and replies |
| `--bg-elevated` | Component-specific | `#2A303B` | Active controls and floating badges |
| `--border` | `#E6E6E1` | `#2B313D` | Structural borders |
| `--border-strong` | `#D3D3CB` | `#3B4352` | Inputs, handles, table rules |
| `--text-main` | `#1F2328` | `#E6EAF0` | Primary UI text |
| `--text-heading` | Component-specific | `#F3F5F8` | Paper, sign-in, and note titles |
| `--text-paper` | `#1A1D21` on the sheet | `#DCE2EA` | Manuscript prose |
| `--text-muted` | `#5F6670` | `#9AA4B2` | Secondary labels, captions, metadata |
| `--text-light` | `#8B929C` | `#848F9F` | Timestamps and counters |
| `--accent` | `#2563EB` | `#60A5FA` | Active selection and links |
| `--accent-soft` | `#EFF6FF` | `rgba(96, 165, 250, 0.15)` | Selected controls |
| `--accept` | `#059669` | `#34D399` | Accepted revision underline |
| `--accept-bg` | `rgba(16, 185, 129, 0.13)` | `rgba(52, 211, 153, 0.14)` | Inline replacement preview |
| `--major` | `#DC2626` | `#F87171` | Deletions and error text |
| `--note-line` | `#6366F1` | `#818CF8` | Composer quote rule and dark footnote links |
| `--shadow-sm` | `0 1px 3px rgba(15, 23, 42, 0.06)` | `0 1px 3px rgba(0, 0, 0, 0.32)` | Active controls |
| `--shadow-md` | `0 6px 20px rgba(15, 23, 42, 0.09)` | `0 8px 24px rgba(0, 0, 0, 0.45)` | Floating controls |
| `--shadow-lg` | `0 24px 60px rgba(15, 23, 42, 0.22)` | `0 24px 60px rgba(0, 0, 0, 0.65)` | Dialogs and mobile drawers |

Open annotations use an amber underline and a translucent amber highlight. In dark mode, table shading blends the source color into the paper surface. Figures and their lightbox previews sit on a soft light background so thin lines and transparent artwork stay legible.

Typography:
- **Manuscript Body**: `'Source Serif 4', 'Georgia', 'TeX Gyre Pagella', 'Liberation Serif', 'Noto Serif CJK SC', serif` (self-hosted `Source Serif 4` variable WOFF2 bundled in `public/fonts/` for zero-network, cross-platform consistency)
- **UI & Chrome**: `'Inter', -apple-system, BlinkMacSystemFont, 'Helvetica Neue', Helvetica, 'TeX Gyre Heros', 'Fira Sans', 'PingFang SC', sans-serif`
- **LaTeX / Commands**: `'JetBrains Mono', ui-monospace, 'Fira Mono', 'TeX Gyre Cursor', monospace`

---

## 4-Pane Workspace & Controls

1. **Topbar (`52px` sticky symmetric 3-column grid above `1020px`)**:
   - **Left**: Compact segmented pane toggles (`[TOC | PDF | HTML | Notes]`) + `#sync-error` indicator (hidden when healthy).
   - **Center**: Status filter pill group (`[All | Open | Accepted | Dismissed]` with live counts), centered symmetrically across the full topbar width.
   - **Right**:
     - `#btn-history`: Clean clock-history icon button (`title="Revision History"`).
     - `#btn-download-pdf`: Clean download icon button (`title="Download PDF"`).
     - `#btn-theme` switches between Light and Dark Mode. It shows the icon for the next theme and marks Dark Mode with `aria-pressed="true"`.
     - `#btn-lang`: Compact `EN / 中文` toggle button switching UI locale instantly without losing paper scroll or draft state.
     - `#collaborators`: Stacked overlapping 25px circular initials showing **other currently online collaborators** (never yourself) with deterministic pastel colors; hover or keyboard focus opens an instant viewport-clamped floating name tooltip (`#avatar-tooltip`).
     - `#user-menu-btn` (`#user-menu-wrap`): Compact user avatar + display name + chevron trigger opening a WAI-ARIA `#user-menu` popover with full identity metadata (`#user-role-badge`, `#user-mode-badge`) and mode-/role-matched actions (`Edit name` across all modes, plus `Manage Users` in `accounts` for Owner, and `Share Links` / `Sign out` in `passcode` and `accounts`). Modal workspace dialogs (`#share-links-dialog`, `#name-dialog`, `#users-dialog`) match the note editor window header style with a top-right `✕` close button (`icon-btn`), backdrop click-to-dismiss, and focus restoration.
2. **Notes Pane Header & Flush Popover (`#margin-pane .margin-header`)**:
   - **Row 1 (`.margin-header-top`)**: Left `.margin-summary` (`NOTES` title + `#margin-count`), right `.margin-header-actions` holding Owner `#btn-flush` + `#flush-badge` (or collaborator `#flush-status` badge when active) and mobile sheet close button `#btn-close-sheet`.
   - **Row 2 (`.margin-navigation`)**: Left-aligned `#btn-first-pending` and `#btn-next-pending` navigation buttons.
   - **Confirmation Popover (`#flush-dialog.flush-popover`)**: Non-modal viewport-clamped popover anchored directly beneath `#btn-flush`, with two-step note entry / cancellation, outside-click dismissal, and `Escape` focus restoration.
3. **Optional Demo Ribbon (`34px` slim bar, visible only when `window.FINELEAF_DEMO === true`)**:
   - Left: `DEMO` badge.
   - Right: `← Overview` link (`../`), `Reset Demo` button, and restrained `#demo-github-link` (`GitHub` split pill showing cached/HTTPS live GitHub star count `#demo-github-stars` when reachable, silently hidden otherwise).
4. **Resizers & Overlay Scrollbars**:
   - Overleaf-style `7px` draggable splitters between visible panes (double-click or `Home` resets defaults).
   - Zero-layout-width translucent overlay scrollbars (`.scroll-thumb`) on TOC, PDF, Paper, and Margin Notes.

Before loading the workspace stylesheet, an inline script reads the saved theme from `fineleaf_theme_v1` and sets `data-theme` on the root element. With no saved choice, the workspace follows `prefers-color-scheme`, including changes while it is open. The theme controls save a manual choice and update their accessible labels and titles when the language changes. Reset Demo preserves the theme and PDF paper settings.

## PDF Viewer Toolbar

An icon toolbar floats at the top center of the PDF viewport. It fades to 40% opacity when idle and becomes fully opaque on hover, keyboard focus, or touchscreens. The page field jumps to the entered page and scrolls Text to match when both panes are open.

Zoom is relative to the pane width. The field accepts `135`, `135%`, or `1.35` within the 50%–400% range. Enter or blur applies an edit, Escape cancels it, and Fit width returns to 100%. Resizing preserves the zoom and horizontal center and redraws visible pages after the splitter settles. Above 100%, the bottom scrollbar pans horizontally. The lock holds the current horizontal position during vertical navigation and Text sync.

The demo opens at 135% with the page centered and horizontal scrolling locked. Reset Demo restores these settings.

In Dark Mode the PDF stage uses `#0F1115`. Adaptive paper starts with a `#1F2023` page background while PDF.js draws the canvas. The canvas uses `invert(0.895) hue-rotate(180deg) brightness(0.98) contrast(0.95)` to render dark paper and light text while retaining recognizable figure hues. The sibling sync overlay uses its own cobalt colors.

The Dark Mode toolbar places `#pdf-paper-tone` after the horizontal lock. It switches to original paper with a `#F5F5F3` page background and `brightness(0.93)` on the canvas. This setting preserves the original color relationships for heatmaps and figures. The button marks original paper with `aria-pressed="true"` and saves the choice in `fineleaf_pdf_paper_v1` for the next visit.

---

## Authentication and workspace permissions

The auth gate uses a centered card with the paper title. The `#auth-theme-btn` and language toggle appear together at the top of the card.

- In `none` mode, the workspace opens as Owner and offers a display-name control in the header.
- In `passcode` mode, users enter a display name and the passcode for their role.
- In `accounts` mode, the gate shows a sign-in form for an email or username and password. When signup is enabled, a second tab offers account creation and shows an invite field when configured.

The header consolidates identity, role, auth mode, and account actions into `#user-menu-btn`. Signed-in users can update their display name in any auth mode (`none`, `passcode`, or `accounts`) while keeping their actor ID. Every human user—including the Owner—can edit only their own messages. Authors can also accept, undo, dismiss, and restore threads. Owners can delete any human message for moderation, open **Share Links** to copy an Author or Reviewer link, and manage accounts in **Manage Users** (`accounts` mode). The browser uses the same capability helpers as the server to render these controls.

On startup, a `#code=` fragment fills the passcode or signup invite field and shows a short notice. The app immediately removes the code from the URL and preserves navigation anchors on other links.

---

## Unified Avatars & Preset AI/Agent Vendor Badges

Human avatars across `#user-avatar`, `#user-menu-avatar`, `#collaborators`, thread cards (`.cc-avatar`), and `#users-dialog` share a unified `.avatar` base and a deterministic 8-tone palette (`data-avatar-tone="0".."7"`) keyed by normalized display name. Dark Mode uses darker fills and lighter initials in the same eight hues.

When `author.type === 'ai'`, `.cc-author-ai` renders an inline vendor SVG. Fineleaf matches `author.name` and `author.model` against 15 preset providers (`gemini`, `openai`, `claude`, `grok`, `muse`, `deepseek`, `qwen`, `kimi`, `llama`, `mistral`, `glm`, `minimax`, `doubao`, `cursor`, `copilot`) and uses the generic pen-nib icon for unrecognized agent names. Dark Mode gives all 16 icons brighter colors on a `#232833` chip, including `#F1F5F9` for OpenAI and Grok.

---

## Landing Page (`site/index.html` + `site/landing.css`)

Applies the deep minimalist principles of `t3.codes` and `orca.dev` (radical signal-to-noise restraint, product-as-hero, visual continuity with the application itself) on Fineleaf's own editorial material palette, defaulting to Light Mode (`#F6F5F1`) with an opt-in Dark Mode toggle (`#nav-theme-btn`) synchronized with the workspace via `fineleaf_theme_v1`:
1. **Warm Editorial Canvas (`#F6F5F1` / Dark `#14171C`)**: Light-mode default canvas matching the real workspace shell, overlaid with a subtle `48px × 48px` radially masked hairline architectural grid (`rgba(15, 23, 42, 0.04)` light / `rgba(255, 255, 255, 0.045)` dark) and soft cobalt highlight, framing an elevated showcase bezel with realistic paper-desk depth shadow.
2. **Minimal Header**: Fineleaf emblem + wordmark (`Fineleaf`), `#nav-theme-btn` Light/Dark toggle (default Light Mode even under dark OS preference unless explicitly saved as dark in `fineleaf_theme_v1`), restrained `GitHub` split pill (`#nav-github-link`, showing live GitHub star count `#nav-github-stars` on HTTPS when reachable), and `Live Demo` link.
3. **Hero & 3-Button Hierarchy**: Tightly tracked H1 (`Threaded review for human–agent paper polishing.`), 1-sentence subtitle folding in open-source (MIT) & self-hosted positioning, and a balanced two-row action stack:
   - Row 1 (Primary Action Pair): `[Fineleaf logo] Live Demo →` (`#0F172A` editorial ink shifting smoothly to cobalt `#2563EB` on hover; luminous cobalt in Dark Mode) paired cleanly beside `[🤖] Deploy via Agent` (crisp sheet white `#FFFFFF` with `#D5D3C9` hairline border, scrolling to `#deploy-agent`).
   - Row 2 (Quiet Tertiary Link): `[GitHub Octocat] View on GitHub ↗` muted borderless pill centered directly underneath.
4. **Unified 4-Node Workflow Showcase with Dual-Theme Crossfade**: Horizontal clickable 4-step workflow bar (`01 Read & Sync` → `02 Annotate` → `03 Discuss` → `04 Preview`) with live bottom-edge cobalt progress indicator, controlling a dual-buffered showcase frame (`#wf-video` + `#wf-video-dark`) playing real looping HD MP4 screen recordings (`step-1..4.{mp4,png}` and `step-1..4-dark.{mp4,png}`) captured from `./demo/` without `#demo-ribbon`, with synced playback timestamp crossfade when toggling Light ↔ Dark mode.
5. **Concise Deploy via Agent Card (`#deploy-agent`)**: Clean compact card beneath the showcase housing a one-click `Copy Prompt` button and the ready-to-paste `AGENTS.md` prompt.
