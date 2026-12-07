---
name: Nanofluxer
description: Single-binary self-hosted Fluxer server and calm obsidian-ruby administration console
colors:
  obsidian-bg: "#0d0d10"
  obsidian-surface: "#131418"
  obsidian-surface-elevated: "#191b21"
  obsidian-surface-hover: "#21242c"
  obsidian-border: "#262830"
  obsidian-border-strong: "#353844"
  zinc-text: "#e4e4e7"
  slate-muted: "#9ca0ab"
  muted-ruby: "#b8324f"
  muted-ruby-deep: "#9e2943"
  sage-ok: "#3c8c58"
  ochre-warn: "#b8892d"
  crimson-danger: "#b84047"
  crimson-danger-deep: "#9d353b"
typography:
  headline:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Inter, sans-serif"
    fontSize: "1.45rem"
    fontWeight: 600
    lineHeight: 1.25
    letterSpacing: "-0.02em"
  title:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Inter, sans-serif"
    fontSize: "0.95rem"
    fontWeight: 600
    lineHeight: 1.4
    letterSpacing: "-0.015em"
  body:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Inter, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: "0em"
  label:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Inter, sans-serif"
    fontSize: "0.8rem"
    fontWeight: 500
    lineHeight: 1.4
    letterSpacing: "0em"
  mono:
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace"
    fontSize: "0.84em"
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: "0em"
rounded:
  sm: "6px"
  md: "8px"
  lg: "10px"
  pill: "999px"
spacing:
  xs: "6px"
  sm: "10px"
  md: "16px"
  lg: "24px"
components:
  button-primary:
    backgroundColor: "{colors.muted-ruby}"
    textColor: "{colors.zinc-text}"
    rounded: "{rounded.sm}"
    padding: "7px 13px"
  button-primary-hover:
    backgroundColor: "{colors.muted-ruby-deep}"
  button-secondary:
    backgroundColor: "{colors.obsidian-surface-elevated}"
    textColor: "{colors.zinc-text}"
    rounded: "{rounded.sm}"
    padding: "7px 13px"
  button-danger:
    backgroundColor: "{colors.crimson-danger}"
    textColor: "{colors.zinc-text}"
    rounded: "{rounded.sm}"
    padding: "7px 13px"
  panel-card:
    backgroundColor: "{colors.obsidian-surface}"
    textColor: "{colors.zinc-text}"
    rounded: "{rounded.md}"
    padding: "18px"
  input-field:
    backgroundColor: "{colors.obsidian-bg}"
    textColor: "{colors.zinc-text}"
    rounded: "{rounded.sm}"
    padding: "8px 11px"
  badge-pill:
    backgroundColor: "{colors.obsidian-surface-elevated}"
    textColor: "{colors.slate-muted}"
    rounded: "{rounded.pill}"
    padding: "2px 8px"
---

# Design System: Nanofluxer

## Overview

**Creative North Star: "Quiet Ruby Control Room"**

Nanofluxer's administration console and default instance branding are designed for long operational sessions on dark screens without glare. Neutral obsidian surfaces carry nearly all of the visual field, while a restrained, muted ruby accent marks active navigation, primary actions, and the Nanofluxer signal identity.

The interface favors precision and scanability over spectacle: tabular numerals in metrics and IDs, 1px hairline borders instead of heavy drop shadows, and muted semantic status tints that stay legible under WCAG AA contrast without neon saturation.

**Key Characteristics:**
- Dark-first obsidian neutral hierarchy (`#0d0d10` to `#21242c`) with zero cold-blue cast
- Muted Ruby (`#b8324f`) as the single brand accent across both `/admin` and `/.well-known/fluxer` (`theme_color`)
- Tonal layering and crisp `1px` borders instead of glowing halos or decorative gradients
- Restraint in motion (`140ms–180ms` ease-out transitions, honored by `prefers-reduced-motion: reduce`)

## Colors

| Role | Token | Value | Usage |
|---|---|---|---|
| Background | `--bg` | `#0d0d10` | Page canvas and form input wells |
| Primary Surface | `--surface` | `#131418` | Sidebar, topbar, login card, panels, KPI tiles |
| Elevated Surface | `--surface-2` | `#191b21` | Secondary buttons, action boxes, health items, drawer lists |
| Interactive Hover | `--surface-3` | `#21242c` | Hover state for secondary buttons |
| Hairline Border | `--border` | `#262830` | Standard container and input borders |
| Strong Border | `--border-strong` | `#353844` | Scrollbar thumb, token box, toast frame |
| Primary Text | `--text` | `#e4e4e7` | Body copy, headings, KPI values |
| Secondary Text | `--muted` | `#9ca0ab` | Labels, table metadata, helper descriptions |
| Brand Accent | `--accent` | `#b8324f` | Primary buttons, focus rings, active nav, default site `theme_color` |
| Brand Accent Hover | `--accent-hover` | `#9e2943` | Primary button hover |
| Status OK | `--ok` | `#3c8c58` | Online / enabled badges and success banners |
| Status Warning | `--warn` | `#b8892d` | Pending / warning badges |
| Status Danger | `--danger` | `#b84047` | Destructive actions, error banners, danger badges |

## Typography

Nanofluxer uses the native system UI stack (`-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Inter, sans-serif`) for zero-latency loading inside the single compiled binary, paired with `ui-monospace` and `font-variant-numeric: tabular-nums` for IDs, timestamps, counts, and tokens.

- **KPI Metric (`headline`):** `1.45rem`, weight `600`, tracking `-0.02em`, tabular numerals
- **Panel / Section Title (`title`):** `0.95rem`, weight `600`, tracking `-0.015em`
- **Body (`body`):** `0.875rem` (14px root), weight `400`, line-height `1.5`
- **Form Label / Helper (`label`):** `0.78rem–0.8rem`, weight `500`, `--muted`
- **Monospace (`mono`):** `0.84em`, `tabular-nums`, used for IDs, setup tokens, and endpoints

## Layout

- **Shell:** Fixed `232px` left sidebar (`--sidebar-w`) + flexible main column with a sticky `52px` topbar (`--topbar-h`).
- **Workspace:** Centered `max-width: 1280px` container with `24px` padding (`16px` below `820px`) and `20px` vertical section rhythm.
- **Grids:** Responsive CSS Grid (`kpi-grid` min `155px`, `health-grid` min `250px`, `actions-grid` min `260px`) that collapses smoothly to mobile without horizontal overflow.
- **Mobile (`<= 820px`):** Sidebar becomes an off-canvas slide-over (`transform: translateX(-100%)`), revealed via a `40px × 40px` minimum touch-target menu button.

## Elevation & Depth

Surface hierarchy relies primarily on **tonal stepping** (`#0d0d10` → `#131418` → `#191b21`) and **`1px` borders** (`#262830`) rather than shadows. Shadows are reserved strictly for floating overlays (login card, toasts, and slide-over drawer) via `--shadow-lg: 0 16px 40px rgba(0, 0, 0, 0.45)`.

## Shapes

- **Small (`6px`):** Buttons, inputs, badges, banners, action boxes, health items
- **Medium (`8px`):** Panels, KPI tiles, brand icon badge
- **Large (`10px`):** Login card
- **Pill (`999px`):** Status badges and custom scrollbar thumb

## Components

- **Buttons:** Primary (`--accent` / `#ffffff` or `#e4e4e7`), Secondary (`--surface-2` with `--border`), Ghost (transparent), and Soft Danger (`rgba(184, 64, 71, 0.14)` fill with `#e08287` text, transitioning to solid `--danger` on hover). Disabled state uses `opacity: 0.5`.
- **Action Boxes:** Flex column cards inside `actions-grid` where the final button/form row pins to the bottom (`margin-top: auto`) for uniform baseline alignment.
- **Badges:** `999px` pills with `12–14%` tinted backgrounds, `30%` tinted borders, and >= 4.5:1 foreground colors (`#7cc493`, `#d9b45b`, `#e08287`, `#e58c9b`).
- **Inputs & Controls:** `--bg` background, `1px solid var(--border)`, transitioning border to `--accent` on focus; checkboxes/radios use `accent-color: var(--accent)`.

## Do's and Don'ts

- **Do** keep neutral obsidian surfaces dominant (`~90%` of viewport) and reserve `#b8324f` for active navigation, primary CTAs, and focus indicators.
- **Do** keep `tabular-nums` on all counts, timestamps, and snowflake IDs.
- **Don't** reintroduce Discord blurple (`#5865f2`) or high-saturation neon reds (`#e11d48`) as default accents.
- **Don't** use zero-offset colored glow shadows or decorative animations; respect `prefers-reduced-motion: reduce`.
