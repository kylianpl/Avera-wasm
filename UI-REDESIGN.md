# UI redesign

Status: implemented. Tokens/shell, overlay controls, SVG icons, click/double-click, wheel volume, rich tracks with preloaded flags and Shift-only details, chapters/tooltip, timeline drag + keyboard + ARIA, subtitle size/position and ASS per-run styles, PiP, stats for nerds, demo input (drop/picker/URL + CORS help), optional storyboard sidecar, and the mobile grid are in place. Remaining work is tracked in separate issues.

Reference: [movi-player](https://github.com/MrUjjwalG/movi-player).

## Decision

Build a **small custom design system**, inspired by movi-player's token
architecture — do not port its stylesheet.

Reasons:

- movi-player is a single Web Component with ~100 KB of inline CSS, heavy
  `!important` and duplicated light-theme overrides; that is a maintenance
  liability.
- avera is a plain document (no shadow root/embedding contract), and its UI
  states are decoder states (software fallback, renderer choice, HDR, lag
  monitor), not streaming-app states.
- A few hundred lines of tokens + ~12 flat component classes cover the player.

Borrow: role-based tokens, capsule/cluster grouping, 4→8 px scrubber with
chapter gaps, container-query responsiveness, one floating-panel surface,
drill-down settings, separate subtitle variable layer, clamped popovers.
Leave: the monolith, `!important`, focus-ring removal, light-theme duplication,
brand gradient, streaming-app-specific chrome.

## Tokens

```css
:root {
  --av-bg:#0b0c0f; --av-surface:#15171c; --av-surface-2:#1d2027;
  --av-border:rgba(255,255,255,.09); --av-border-strong:rgba(255,255,255,.18);
  --av-text:#f2f3f5; --av-text-2:#a3a8b3; --av-text-3:#6f7480;
  --av-accent:#6f8cff; --av-accent-hover:#8fa4ff;
  --av-accent-soft:rgba(111,140,255,.14);
  --av-ok:#4ade80; --av-warn:#fbbf24; --av-danger:#f87171;
  --av-scrim:linear-gradient(to top,rgba(0,0,0,.82),transparent 55%);
  --av-space-1:4px; --av-space-2:8px; --av-space-3:12px;
  --av-space-4:16px; --av-space-5:24px; --av-space-6:32px;
  --av-font:ui-sans-serif,system-ui,"Segoe UI",Roboto,sans-serif;
  --av-mono:ui-monospace,"JetBrains Mono",monospace;
  --av-text-sm:12px; --av-text-md:14px; --av-text-lg:16px;
  --av-r-sm:6px; --av-r-md:10px; --av-r-lg:14px; --av-r-pill:999px;
  --av-dur-1:120ms; --av-dur-2:200ms; --av-ease:cubic-bezier(.2,.9,.25,1);
  --av-btn:44px; --av-btn-mobile:40px; --av-bar-h:64px;
  --av-focus:0 0 0 2px var(--av-bg),0 0 0 4px var(--av-accent);
}
```

## Components

- `.player` shell (`container-type: inline-size`)
- `.topbar` — title/source, corner actions
- `.timeline` — groove, buffer, played, chapter gaps, hover band, thumb, preview
- `.controls` — play, ±10 s, volume+mute, timecode, chapter, tracks, settings,
  fullscreen, PiP
- `.popover` — shared floating surface, viewport-clamped/flipping, focus-trapped
- `.track-list` — radio rows with codec/language badges
- `.settings-sheet` — renderer, force-SW, stats, subtitles
- `.subtitle-layer` + `--av-sub-*` style variables
- `.toast`, `.fatal-error`, `.spinner`, `.skeleton`
- mobile variant: ≥44 px targets, safe-area insets, bottom sheet, title ellipsis

## Accessibility / keyboard / fullscreen / PiP

- Visible `:focus-visible` everywhere (never `outline:none`).
- `aria-pressed` toggles, `role=slider` volume with `aria-valuetext`, track
  rows as `role=menuitemradio`; roving tabindex and Esc/Tab in popovers.
- `aria-live=polite` notices, `assertive` fatal errors.
- Space/K play, ←/→ ±5 s, Shift+←/→ ±30 s, ↑/↓ volume, M mute, F fullscreen,
  P PiP, C chapters, `,`/`.` frame step, Esc closes menu then exits fullscreen.
- Fullscreen on the shell, not the canvas.
- PiP via `canvas.captureStream()` + hidden `<video>`; hide/disable when
  unsupported; mirror captions.

## Implementation slices

1. Foundation — tokens, shell/grid, container queries, focus rings; screenshot
   parity harness.
2. Timeline — drag/touch seek, buffer/chapter gaps, hover/preview, keyboard seek.
3. Controls — clusters, volume, timecode, play/seek; wire existing workers only.
4. Surfaces — popover, track lists, settings sheet, move stats off-canvas.
5. Subtitles — overlay variables, size/position, safe-area, PiP mirror.
6. Status — toasts for codec/audio notices, loader, fatal-error with retry/copy.
7. Mobile + fullscreen + PiP + accessibility audit; regression checks against
   `window.__averaErrors`/`__avStats`.

Each slice stays functional and testable with the existing E2E hooks.
