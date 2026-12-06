# Fineleaf Visual Design Specification

## Brand Identity

- **Name**: **Fineleaf** — *Fine* (precision polishing) + *leaf* (printed manuscript page).
- **Positioning**: Overleaf writes and compiles. Fineleaf refines — with co-authors and AI agents.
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

| Token | Value | Role |
|---|---|---|
| `--bg-canvas` | `#F6F5F1` | Warm parchment workspace background |
| `--bg-surface` | `#FFFFFF` | Paper sheet, annotation cards, drawers |
| `--bg-subtle` | `#F8F8F6` | Toolbar pills, reply cards, quote backgrounds |
| `--border` | `#E6E6E1` | Hairline structural borders |
| `--border-strong` | `#D3D3CB` | Inputs, handles, table rules |
| `--text-main` | `#1F2328` | Primary UI & manuscript ink |
| `--text-muted` | `#5F6670` | Secondary labels, captions, metadata |
| `--accent` | `#2563EB` | Active selection, cobalt margin accent, links |
| `--accept` | `#059669` | Accepted revision underline & preview card |
| `--accept-bg` | `rgba(16, 185, 129, 0.13)` | Inline replacement preview tint |
| `--open-amber` | `#D97706` / `#F59E0B` | Open annotation underline & card left rail |
| `--major` | `#DC2626` | Deletion preview, error notices |
| `--pdf-highlight` | `rgba(59, 130, 246, 0.09)` + `2px solid rgba(37, 99, 235, 0.60)` | Restrained cobalt sync box on PDF pages (distinct from table shading and comment colors) |

Typography:
- **Manuscript Body**: `'Source Serif 4', Georgia, serif`
- **UI & Chrome**: `'Inter', -apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif`
- **LaTeX / Commands**: `'JetBrains Mono', ui-monospace, monospace`

---

## 4-Pane Workspace & Controls

1. **Topbar (`52px` sticky)**:
   - **Left**: Compact segmented pane toggles (`[TOC | PDF | Text | Notes]`) + `#sync-error` indicator (hidden when healthy).
   - **Center**: Status filter pill group (`[All | Open | Accepted | Dismissed]` with live counts).
   - **Right**:
     - `#btn-history`: Clean clock-history icon button (`title="Revision History"`).
     - `#btn-download-pdf`: Clean download icon button (`title="Download PDF"`).
     - `#btn-lang`: Compact `EN / 中` toggle button switching UI locale instantly without losing paper scroll or draft state.
     - `#collaborators`: Stacked overlapping 25px circular initials showing **other currently online collaborators** (never yourself); hover shows full name.
     - `#user-pill`: Current user avatar + display name + quick action (`Switch / Sign out` or `Edit name` in `none` mode).
2. **Optional Demo Ribbon (`34px` slim bar, visible only when `window.FINELEAF_DEMO === true`)**:
   - Left: `Interactive Demo · Attention Is All You Need (Vaswani et al., 2017) · Changes saved locally in browser`.
   - Right: `← Overview` link (`../`), `Reset Demo` button, and `GitHub` link.
3. **Resizers & Overlay Scrollbars**:
   - Overleaf-style `7px` draggable splitters between visible panes (double-click or `Home` resets defaults).
   - Zero-layout-width translucent overlay scrollbars (`.scroll-thumb`) on TOC, PDF, Paper, and Margin Notes.

---

## 3-Tier Auth Gate UI (`#auth-gate`)

Centered card (`max-width: 400px`) with Fineleaf emblem + dynamic title (`Fineleaf` + paper title subtitle):
- **`none` mode**: Skips auth gate automatically using default/saved display name; clicking username in `#user-pill` allows inline display-name change.
- **`passcode` mode**: Display Name + Shared Passcode + Enter button + language toggle in card corner.
- **`accounts` mode**: Segmented `Sign in` / `Create account` tabs (Create tab hidden if `allowSignup === false`).
  - **Sign in**: Email or Username + Password.
  - **Create account**: Email + Display Name + Password + Invite Code (shown only when `inviteRequired === true`).

---

## Model-Agnostic AI Reviewer Badge

Replace any hardcoded model-specific icon with a neutral slate/indigo `.cc-author-ai` pill featuring a crisp geometric nib-spark icon (`15x15`) + dynamic `author.name` (e.g., `Claude`, `Codex`, `Gemini`, `Reviewer Agent`). Never hardcode a single vendor model name in fallback strings (`AI Reviewer`).

---

## Landing Page (`site/index.html` + `site/landing.css`)

Editorial showcase aesthetic matching the warm parchment + cobalt palette:
1. Sticky minimalist header: Fineleaf mark + links (`Workflow`, `Deploy`, `Security`, `GitHub`) + primary CTA `Try Live Demo →` (`./demo/`).
2. **Hero**: Crisp editorial headline ("Overleaf writes & compiles. Fineleaf polishes."), concise value proposition highlighting *Attention Is All You Need* interactive demo, two CTAs (`Launch Live Demo`, `Self-Host in 30s`), and an interactive visual miniature / browser frame preview showing the 4-pane synchronized UI.
3. **Human ↔ Agent Polishing Loop**: Visual 4-step pipeline (`Pull Threads` → `Revise Local .tex` → `Compile Local PDF` → `Sync & Archive`) explaining why LaTeX compilation intentionally stays local.
4. **Feature Bento Grid**: 4-pane PDF+Text sync, Threaded Review & Inline KaTeX Preview, Footnote Popover Annotations, 3-Tier Auth & Zero-Dep Self-Hosting, Shareable `?panes=` URLs, Bilingual EN/中文 UI.
5. **Agent-First One-Prompt Setup**: Copyable prompt snippet any user can paste into Codex, Claude Code, Gemini CLI, or Cursor to deploy Fineleaf on Local Node, Cloudflare Workers + D1, ChatGPT Sites, or Docker / Cloud Run.
6. **Auth & Hosting Comparison Tables + Footer**: Clear matrix + MIT License link.
