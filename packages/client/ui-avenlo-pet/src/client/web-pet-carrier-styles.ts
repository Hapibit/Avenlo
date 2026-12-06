/** Shared stylesheet identifier and injection helper for the in-page Web pet carrier. */

/** DOM element id of the injected Web pet carrier stylesheet. */
export const WEB_PET_CARRIER_STYLE_ID = 'avenlo-web-pet-styles'

/** DOM element id of the hidden SVG alpha-floor cleanup filter for VP9 transparent videos. */
export const WEB_PET_CARRIER_FILTER_ID = 'avenlo-web-pet-alpha-filter'

const SVG_NS = 'http://www.w3.org/2000/svg'

/** Injected CSS rules for the floating Web pet stage, bubble, dock, call bar, and chat input. */
export const WEB_PET_CARRIER_CSS = `
    .avenlo-web-pet-root {
      box-sizing: border-box;
      position: fixed;
      z-index: 860;
      display: flex;
      flex-direction: column;
      align-items: center;
      pointer-events: none;
      user-select: none;
      font: inherit;
      font-variant-numeric: tabular-nums;
      transition: opacity 180ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    .avenlo-web-pet-root[data-anchor-y="bottom"] {
      padding-bottom: 24px;
    }
    .avenlo-web-pet-root[data-hidden="true"],
    .avenlo-web-pet-root[data-panic-hidden="true"] {
      opacity: 0;
      pointer-events: none !important;
      visibility: hidden;
    }
    .avenlo-web-pet-bubble,
    .avenlo-web-pet-dock,
    .avenlo-web-pet-feed-tray,
    .avenlo-web-pet-call,
    .avenlo-web-pet-chat,
    .avenlo-web-pet-menu {
      box-sizing: border-box;
      border: 0;
      background: var(--dsw-specific-menu, rgba(255, 255, 255, 0.94));
      backdrop-filter: var(--dsw-menu-backdrop-filter, blur(24px) saturate(140%));
      -webkit-backdrop-filter: var(--dsw-menu-backdrop-filter, blur(24px) saturate(140%));
      --dsw-elevation-stroke-color: var(--dsw-alias-border-l2, rgba(15, 15, 20, 0.1));
      box-shadow: var(--dsw-elevation-panel, 0 8px 24px rgba(0, 0, 0, 0.12));
      color: var(--dsw-alias-label-primary, #0f1115);
      font: inherit;
      font-variant-numeric: tabular-nums;
    }
    body[data-ds-dark-theme] .avenlo-web-pet-bubble,
    body[data-ds-dark-theme] .avenlo-web-pet-dock,
    body[data-ds-dark-theme] .avenlo-web-pet-feed-tray,
    body[data-ds-dark-theme] .avenlo-web-pet-call,
    body[data-ds-dark-theme] .avenlo-web-pet-chat,
    body[data-ds-dark-theme] .avenlo-web-pet-menu {
      background: var(--dsw-specific-menu, rgba(36, 36, 40, 0.92));
      --dsw-elevation-stroke-color: var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.14));
      box-shadow: var(--dsw-elevation-panel, 0 8px 24px rgba(0, 0, 0, 0.42));
      color: var(--dsw-alias-label-primary, #f9fafb);
    }
    .avenlo-web-pet-bubble {
      position: absolute;
      left: 50%;
      bottom: calc(100% + 10px);
      z-index: 6;
      width: max-content;
      max-width: 244px;
      margin-bottom: 0;
      padding: 8px 26px 8px 12px;
      border-radius: var(--dsw-radius-lg);
      font-size: 12.5px;
      line-height: 1.5;
      pointer-events: none;
      visibility: hidden;
      opacity: 0;
      transform: translate(-50%, 6px);
      transition: opacity 160ms ease-out, transform 160ms ease-out, visibility 160ms ease-out;
      word-break: break-word;
    }
    .avenlo-web-pet-bubble[data-placement="below"] {
      bottom: auto;
      top: calc(100% + 8px);
      transform: translate(-50%, -6px);
    }
    .avenlo-web-pet-root[data-landscape-stage="true"] .avenlo-web-pet-bubble {
      bottom: calc(100% + 10px);
    }
    .avenlo-web-pet-root[data-landscape-stage="true"] .avenlo-web-pet-bubble[data-placement="below"] {
      bottom: auto;
      top: calc(100% + 8px);
    }
    .avenlo-web-pet-bubble[data-visible="false"] {
      pointer-events: none;
      visibility: hidden;
      opacity: 0;
    }
    .avenlo-web-pet-bubble[data-visible="true"] {
      pointer-events: auto;
      visibility: visible;
      opacity: 1;
      transform: translate(-50%, 0);
    }
    .avenlo-web-pet-bubble-close {
      position: absolute;
      top: 5px;
      right: 5px;
      display: inline-grid;
      place-items: center;
      width: 18px;
      height: 18px;
      padding: 0;
      border: 0;
      border-radius: 50%;
      corner-shape: round;
      background: transparent;
      color: var(--dsw-alias-label-secondary, #525866);
      cursor: pointer;
      opacity: 0.65;
      transition: opacity 120ms ease-out, background-color 120ms ease-out, color 120ms ease-out;
    }
    .avenlo-web-pet-bubble-close:hover,
    .avenlo-web-pet-bubble-close:focus-visible {
      opacity: 1;
      background: var(--dsw-alias-interactive-bg-hover, rgba(15, 17, 21, 0.08));
      color: var(--dsw-alias-label-primary, #0f1115);
    }
    body[data-ds-dark-theme] .avenlo-web-pet-bubble-close {
      color: var(--dsw-alias-label-secondary, #cbd5e1);
    }
    body[data-ds-dark-theme] .avenlo-web-pet-bubble-close:hover,
    body[data-ds-dark-theme] .avenlo-web-pet-bubble-close:focus-visible {
      background: var(--dsw-alias-interactive-bg-hover, rgba(255, 255, 255, 0.14));
      color: var(--dsw-alias-label-primary, #f9fafb);
    }
    .avenlo-web-pet-bubble-close:focus-visible {
      outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
      outline-offset: 1px;
    }
    @keyframes avenlo-web-pet-speech-dot {
      0%, 100% { opacity: 0.35; transform: scale(0.85); }
      50% { opacity: 1; transform: scale(1.15); }
    }
    .avenlo-web-pet-bubble-speechbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-top: 6px;
      padding-top: 5px;
      border-top: 0.5px solid var(--dsw-alias-border-l2, rgba(15, 15, 20, 0.08));
    }
    .avenlo-web-pet-bubble-speech-status {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 11px;
      line-height: 16px;
      color: var(--dsw-alias-label-secondary, #525866);
      white-space: nowrap;
    }
    body[data-ds-dark-theme] .avenlo-web-pet-bubble-speech-status {
      color: var(--dsw-alias-label-secondary, #cbd5e1);
    }
    .avenlo-web-pet-bubble-speech-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--dsw-alias-state-business-primary, #f23e88);
      animation: avenlo-web-pet-speech-dot 1.1s ease-in-out infinite;
    }
    .avenlo-web-pet-bubble-speech-btn {
      min-height: 22px;
      padding: 1px 8px;
      font-size: 11px;
      line-height: 16px;
      margin-left: auto;
      background: var(--dsw-alias-interactive-bg-active, rgba(15, 17, 21, 0.06));
    }
    body[data-ds-dark-theme] .avenlo-web-pet-bubble-speech-btn {
      background: var(--dsw-alias-interactive-bg-active, rgba(255, 255, 255, 0.12));
    }
    .avenlo-web-pet-bubble-title {
      display: block;
      font-weight: 600;
    }
    .avenlo-web-pet-bubble-detail {
      display: block;
      margin-top: 2px;
      font-size: 12px;
      line-height: 1.45;
      color: var(--dsw-alias-label-secondary, #525866);
    }
    body[data-ds-dark-theme] .avenlo-web-pet-bubble-detail {
      color: var(--dsw-alias-label-secondary, #cbd5e1);
    }
    .avenlo-web-pet-bubble-text {
      display: block;
    }
    .avenlo-web-pet-bubble-capsule {
      display: inline-flex;
      align-items: center;
      margin-bottom: 4px;
      padding: 1px 8px;
      border-radius: 999px;
      corner-shape: round;
      border: 1px solid transparent;
      font-size: 12px;
      font-weight: 600;
      line-height: 1.4;
    }
    .avenlo-web-pet-bubble-capsule.is-tone-green {
      background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #22c55e) 14%, transparent);
      border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #22c55e) 34%, transparent);
      color: var(--dsw-alias-state-success-primary, #15803d);
    }
    .avenlo-web-pet-bubble-capsule.is-tone-dark {
      background: var(--dsw-alias-toast-bg, rgba(30, 41, 59, 0.88));
      border-color: var(--dsw-alias-border-l2, rgba(15, 23, 42, 0.24));
      color: var(--dsw-alias-toast-label, var(--dsw-static-neutral-00, #ffffff));
    }
    body[data-ds-dark-theme] .avenlo-web-pet-bubble-capsule.is-tone-green {
      background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #4ade80) 20%, transparent);
      border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #4ade80) 38%, transparent);
      color: var(--dsw-alias-state-success-secondary, #86efac);
    }
    body[data-ds-dark-theme] .avenlo-web-pet-bubble-capsule.is-tone-dark {
      background: var(--dsw-alias-toast-bg, rgba(15, 23, 42, 0.9));
      border-color: var(--dsw-alias-border-l3, rgba(148, 163, 184, 0.28));
      color: var(--dsw-alias-toast-label, var(--dsw-static-neutral-00, #ffffff));
    }
    .avenlo-web-pet-bubble-actions {
      display: flex;
      flex-wrap: wrap;
      justify-content: flex-end;
      gap: 6px;
      margin-top: 6px;
    }
    .avenlo-web-pet-bubble-confirm {
      min-height: 24px;
      padding: 2px 10px;
      background: var(--dsw-alias-interactive-bg-active, rgba(15, 17, 21, 0.08));
    }
    body[data-ds-dark-theme] .avenlo-web-pet-bubble-confirm {
      background: var(--dsw-alias-interactive-bg-active, rgba(255, 255, 255, 0.14));
    }
    .avenlo-web-pet-stage {
      position: relative;
      z-index: 1;
      width: var(--avenlo-pet-size, 196px);
      height: var(--avenlo-pet-size, 196px);
      border-radius: var(--dsw-radius-xl);
      overflow: visible;
      display: grid;
      place-items: center;
      pointer-events: none;
      translate: var(--pet-gaze-x, 0px) 0;
      rotate: var(--pet-gaze-rot, 0deg);
      transition: translate 140ms ease-out, rotate 140ms ease-out;
    }
    .avenlo-web-pet-stage[data-drop-active="true"] {
      outline: 2px dashed var(--dsw-alias-state-business-primary, #f23e88);
      outline-offset: 4px;
      background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #f23e88) 8%, transparent);
    }
    .avenlo-web-pet-menu {
      position: fixed;
      z-index: 910;
      min-width: 148px;
      padding: 4px;
      border-radius: var(--dsw-radius-lg);
      display: flex;
      flex-direction: column;
      gap: 2px;
      pointer-events: auto;
    }
    .avenlo-web-pet-menu[hidden] {
      display: none;
    }
    .avenlo-web-pet-menu-item {
      display: flex;
      align-items: center;
      justify-content: flex-start;
      width: 100%;
      min-height: 30px;
      padding: 4px 10px;
      border: 0;
      border-radius: var(--dsw-radius-sm);
      background: transparent;
      color: var(--dsw-alias-label-primary, #0f1115);
      font: inherit;
      font-size: 12.5px;
      line-height: 18px;
      text-align: left;
      cursor: pointer;
      transition: background-color 120ms ease-out, color 120ms ease-out;
    }
    body[data-ds-dark-theme] .avenlo-web-pet-menu-item {
      color: var(--dsw-alias-label-primary, #f9fafb);
    }
    .avenlo-web-pet-menu-item:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    .avenlo-web-pet-menu-item[data-tone="muted"] {
      color: var(--dsw-alias-label-secondary, #525866);
    }
    body[data-ds-dark-theme] .avenlo-web-pet-menu-item[data-tone="muted"] {
      color: var(--dsw-alias-label-secondary, #cbd5e1);
    }
    @media (hover: hover) and (pointer: fine) {
      .avenlo-web-pet-menu-item:hover:not(:disabled) {
        background: var(--dsw-alias-interactive-bg-hover-accent, #feeaf2);
        color: rgb(126, 8, 56);
      }
      body[data-ds-dark-theme] .avenlo-web-pet-menu-item:hover:not(:disabled) {
        background: var(--dsw-alias-interactive-bg-hover-accent, rgba(255, 92, 158, 0.16));
        color: #ff7cb8;
      }
    }
    .avenlo-web-pet-menu-item:focus-visible {
      outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
      outline-offset: -1px;
    }
    .avenlo-web-pet-menu-sep {
      height: 1px;
      margin: 2px 6px;
      background: var(--dsw-alias-border-l2, rgba(15, 15, 20, 0.08));
    }
    .avenlo-web-pet-root[data-pet-motion="drag"] .avenlo-web-pet-stage,
    .avenlo-web-pet-root[data-pet-motion="flight"] .avenlo-web-pet-stage {
      transition: none;
    }
    .avenlo-web-pet-root[data-landscape-stage="true"] .avenlo-web-pet-stage {
      width: min(380px, calc(var(--avenlo-pet-size, 196px) * 1.26));
      height: calc(min(380px, calc(var(--avenlo-pet-size, 196px) * 1.26)) * var(--avenlo-pet-aspect, 0.5625));
    }
    .avenlo-web-pet-hitbox {
      position: absolute;
      z-index: 2;
      inset: 6% 12% 4%;
      border-radius: var(--dsw-radius-lg);
      pointer-events: auto;
      cursor: grab;
      touch-action: none;
      -webkit-user-select: none;
      -webkit-touch-callout: none;
    }
    .avenlo-web-pet-root[data-landscape-stage="true"] .avenlo-web-pet-hitbox {
      inset: 4% 16% 4%;
    }
    .avenlo-web-pet-hitbox:focus-visible {
      outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
      outline-offset: 2px;
    }
    .avenlo-web-pet-hitbox:active {
      cursor: grabbing;
    }
    body:has([data-sidebar-overlay]) .avenlo-web-pet-root {
      opacity: 0.18;
      pointer-events: none !important;
    }
    body:has([data-avenlo-life-hero], [data-avenlo-companion-page], [data-shortcut-modal="settings"], [data-session-aggregate-host="popover"]) .avenlo-web-pet-root {
      opacity: 0;
      visibility: hidden;
      pointer-events: none !important;
    }
    body:has([data-sidebar-overlay]) .avenlo-web-pet-hitbox,
    body:has([data-sidebar-overlay]) .avenlo-web-pet-bubble,
    body:has([data-sidebar-overlay]) .avenlo-web-pet-dock,
    body:has([data-sidebar-overlay]) .avenlo-web-pet-feed-tray,
    body:has([data-sidebar-overlay]) .avenlo-web-pet-call,
    body:has([data-sidebar-overlay]) .avenlo-web-pet-chat,
    body:has([data-avenlo-life-hero], [data-avenlo-companion-page], [data-shortcut-modal="settings"], [data-session-aggregate-host="popover"]) .avenlo-web-pet-hitbox,
    body:has([data-avenlo-life-hero], [data-avenlo-companion-page], [data-shortcut-modal="settings"], [data-session-aggregate-host="popover"]) .avenlo-web-pet-bubble,
    body:has([data-avenlo-life-hero], [data-avenlo-companion-page], [data-shortcut-modal="settings"], [data-session-aggregate-host="popover"]) .avenlo-web-pet-dock,
    body:has([data-avenlo-life-hero], [data-avenlo-companion-page], [data-shortcut-modal="settings"], [data-session-aggregate-host="popover"]) .avenlo-web-pet-feed-tray,
    body:has([data-avenlo-life-hero], [data-avenlo-companion-page], [data-shortcut-modal="settings"], [data-session-aggregate-host="popover"]) .avenlo-web-pet-call,
    body:has([data-avenlo-life-hero], [data-avenlo-companion-page], [data-shortcut-modal="settings"], [data-session-aggregate-host="popover"]) .avenlo-web-pet-chat {
      pointer-events: none !important;
    }
    .avenlo-web-pet-hold {
      position: absolute;
      inset: 0;
      z-index: 0;
      display: block;
      width: 100%;
      height: 100%;
      object-fit: contain;
      background: transparent;
      pointer-events: none;
      opacity: 0;
      filter: url(#avenlo-web-pet-alpha-clean);
    }
    .avenlo-web-pet-hold[data-holding="true"] {
      opacity: 1;
    }
    .avenlo-web-pet-video {
      position: absolute;
      inset: 0;
      z-index: 1;
      display: block;
      width: 100%;
      height: 100%;
      object-fit: contain;
      background: transparent;
      pointer-events: none;
      transform-origin: 50% 78%;
      filter: url(#avenlo-web-pet-alpha-clean);
      transition: scale 80ms ease-out, translate 80ms ease-out, filter 100ms ease-out;
    }
    .avenlo-web-pet-video[data-speaking="true"] {
      scale: calc(1 - .025 * var(--pet-output-level, 0)) calc(1 + .075 * var(--pet-output-level, 0));
      translate: 0 calc(-3px * var(--pet-output-level, 0));
      filter: url(#avenlo-web-pet-alpha-clean) brightness(calc(1 + .12 * var(--pet-output-level, 0)));
    }
    body[data-ds-dark-theme] .avenlo-web-pet-hold,
    body[data-ds-dark-theme] .avenlo-web-pet-video {
      filter: url(#avenlo-web-pet-alpha-clean-dark) drop-shadow(0 6px 14px rgba(5, 9, 20, 0.42));
    }
    body[data-ds-dark-theme] .avenlo-web-pet-video[data-speaking="true"] {
      filter: url(#avenlo-web-pet-alpha-clean-dark) drop-shadow(0 6px 14px rgba(5, 9, 20, 0.42)) brightness(calc(1 + .12 * var(--pet-output-level, 0)));
    }
    @media (prefers-reduced-motion: reduce) {
      .avenlo-web-pet-video,
      .avenlo-web-pet-video[data-speaking="true"] {
        transition: filter 120ms ease-out;
        scale: none;
        translate: none;
      }
    }
    .avenlo-web-pet-dock {
      position: relative;
      z-index: 2;
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      width: min(228px, calc(100vw - 24px));
      max-width: min(228px, calc(100vw - 24px));
      align-items: center;
      gap: 2px;
      margin-top: 2px;
      padding: 4px;
      border-radius: var(--dsw-radius-lg);
      pointer-events: none;
      opacity: 0;
      transform: translateY(4px);
      transition: opacity 150ms ease-out, transform 150ms ease-out;
    }
    .avenlo-web-pet-root[data-landscape-stage="true"] .avenlo-web-pet-dock {
      margin-top: 2px;
    }
    .avenlo-web-pet-feed-tray {
      position: absolute;
      left: auto;
      right: 0;
      bottom: calc(100% + 8px);
      top: auto;
      transform: none;
      z-index: 4;
      box-sizing: border-box;
      max-width: min(228px, calc(100vw - 24px));
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 2px;
      padding: 3px 4px;
      border-radius: 999px;
      corner-shape: round;
      pointer-events: auto;
    }
    .avenlo-web-pet-feed-tray::before {
      content: "";
      position: absolute;
      left: -8px;
      right: -8px;
      bottom: -10px;
      top: auto;
      height: 12px;
    }
    .avenlo-web-pet-feed-tray[hidden] {
      display: none;
    }
    .avenlo-web-pet-feed-item {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-height: 26px;
      padding: 2px 7px;
      border: 0;
      border-radius: 999px;
      corner-shape: round;
      background: transparent;
      color: var(--dsw-alias-label-primary, #0f1115);
      font: inherit;
      font-size: 11.5px;
      font-weight: 500;
      line-height: 18px;
      white-space: nowrap;
      cursor: pointer;
      transition: background-color 120ms ease-out, color 120ms ease-out, transform 100ms ease-out;
    }
    body[data-ds-dark-theme] .avenlo-web-pet-feed-item {
      color: var(--dsw-alias-label-primary, #f9fafb);
    }
    .avenlo-web-pet-feed-item[hidden] {
      display: none;
    }
    .avenlo-web-pet-feed-item:active {
      transform: scale(0.95);
    }
    .avenlo-web-pet-feed-item:focus-visible {
      outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
      outline-offset: 2px;
    }
    @media (hover: hover) and (pointer: fine) {
      .avenlo-web-pet-feed-item:hover {
        background: var(--dsw-alias-interactive-bg-hover-accent, #feeaf2);
        color: rgb(126, 8, 56);
      }
      body[data-ds-dark-theme] .avenlo-web-pet-feed-item:hover {
        background: var(--dsw-alias-interactive-bg-hover-accent, rgba(255, 92, 158, 0.16));
        color: #ff7cb8;
      }
    }
    .avenlo-web-pet-dock::before {
      content: "";
      position: absolute;
      inset: -10px -12px -10px -12px;
      z-index: 0;
    }
    .avenlo-web-pet-root[data-dock-open="true"] .avenlo-web-pet-dock,
    .avenlo-web-pet-root:focus-within .avenlo-web-pet-dock {
      opacity: 1;
      transform: translateY(0);
      pointer-events: auto;
    }
    .avenlo-web-pet-call {
      display: none;
      align-items: center;
      gap: 6px;
      margin-top: 6px;
      padding: 4px 8px;
      border-radius: 999px;
      corner-shape: round;
      pointer-events: auto;
    }
    .avenlo-web-pet-call[data-open="true"] {
      display: flex;
    }
    .avenlo-web-pet-call-state {
      max-width: 120px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      padding-left: 4px;
      font-size: 12px;
      line-height: 18px;
      font-variant-numeric: tabular-nums;
      color: var(--dsw-alias-label-secondary, #525866);
    }
    body[data-ds-dark-theme] .avenlo-web-pet-call-state {
      color: var(--dsw-alias-label-secondary, #cbd5e1);
    }
    .avenlo-web-pet-btn {
      position: relative;
      z-index: 1;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      box-sizing: border-box;
      min-height: 28px;
      border: 0;
      border-radius: 999px;
      corner-shape: round;
      padding: 4px 10px;
      background: transparent;
      color: var(--dsw-alias-label-primary, #0f1115);
      font: inherit;
      font-size: 12px;
      font-weight: 500;
      line-height: 18px;
      font-variant-numeric: tabular-nums;
      cursor: pointer;
      white-space: nowrap;
      transition: background-color 120ms ease-out, color 120ms ease-out, transform 100ms ease-out;
    }
    .avenlo-web-pet-btn[hidden] {
      display: none;
    }
    .avenlo-web-pet-btn:disabled {
      opacity: 0.42;
      cursor: not-allowed;
    }
    .avenlo-web-pet-dock .avenlo-web-pet-btn {
      width: 100%;
      padding: 4px 6px;
      border-radius: var(--dsw-radius-sm);
    }
    body[data-ds-dark-theme] .avenlo-web-pet-btn {
      color: var(--dsw-alias-label-primary, #f9fafb);
    }
    .avenlo-web-pet-btn-muted,
    body[data-ds-dark-theme] .avenlo-web-pet-btn-muted {
      color: var(--dsw-alias-label-secondary, #525866);
    }
    .avenlo-web-pet-btn-active,
    .avenlo-web-pet-btn[data-active="true"] {
      background: #fce3ee;
      color: rgb(126, 8, 56);
      font-weight: 600;
      box-shadow: inset 0 0 0 1px rgba(126, 8, 56, 0.28);
    }
    body[data-ds-dark-theme] .avenlo-web-pet-btn-active,
    body[data-ds-dark-theme] .avenlo-web-pet-btn[data-active="true"] {
      background: rgba(242, 62, 136, 0.18);
      color: #ff7cb8;
      box-shadow: inset 0 0 0 1px rgba(255, 124, 184, 0.28);
    }
    .avenlo-web-pet-btn-danger,
    body[data-ds-dark-theme] .avenlo-web-pet-btn-danger {
      background: var(--dsw-alias-state-error-primary, #e11d48);
      color: var(--dsw-static-neutral-00, #ffffff);
    }
    @media (hover: hover) and (pointer: fine) {
      .avenlo-web-pet-root:hover .avenlo-web-pet-dock {
        opacity: 1;
        transform: translateY(0);
        pointer-events: auto;
      }
      .avenlo-web-pet-btn:hover:not(:disabled) {
        background: var(--dsw-alias-interactive-bg-hover-accent, #feeaf2);
        color: rgb(126, 8, 56);
      }
      .avenlo-web-pet-btn-muted:hover:not(:disabled),
      body[data-ds-dark-theme] .avenlo-web-pet-btn-muted:hover:not(:disabled) {
        background: var(--dsw-alias-interactive-bg-hover, rgba(15, 17, 21, 0.06));
        color: var(--dsw-alias-label-primary, #0f1115);
      }
      body[data-ds-dark-theme] .avenlo-web-pet-btn:hover:not(:disabled) {
        background: var(--dsw-alias-interactive-bg-hover-accent, rgba(255, 92, 158, 0.16));
        color: #ff7cb8;
      }
      .avenlo-web-pet-btn-danger:hover:not(:disabled),
      body[data-ds-dark-theme] .avenlo-web-pet-btn-danger:hover:not(:disabled) {
        background: var(--dsw-alias-state-error-primary, #be123c);
        color: var(--dsw-static-neutral-00, #ffffff);
        opacity: 0.92;
      }
    }
    .avenlo-web-pet-btn:active:not(:disabled) {
      transform: scale(0.96);
    }
    .avenlo-web-pet-btn:focus-visible,
    .avenlo-web-pet-chat:focus-within {
      outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
      outline-offset: 2px;
    }
    .avenlo-web-pet-chat {
      display: none;
      align-items: center;
      gap: 6px;
      margin-top: 6px;
      padding: 5px 8px;
      border-radius: var(--dsw-radius-md);
      pointer-events: auto;
    }
    .avenlo-web-pet-chat[data-open="true"] {
      display: flex;
    }
    .avenlo-web-pet-input {
      width: 152px;
      border: 0;
      outline: none;
      background: transparent;
      color: var(--dsw-alias-label-primary, #0f1115);
      font: inherit;
      font-size: 13px;
      line-height: 18px;
      font-variant-numeric: tabular-nums;
    }
    body[data-ds-dark-theme] .avenlo-web-pet-input {
      color: var(--dsw-alias-label-primary, #f9fafb);
    }
    .avenlo-web-pet-input::placeholder {
      color: var(--dsw-alias-label-secondary, #525866);
      opacity: 1;
    }
    body[data-ds-dark-theme] .avenlo-web-pet-input::placeholder {
      color: var(--dsw-alias-label-secondary, #cbd5e1);
    }
    @keyframes avenlo-web-pet-shake {
      0%, 100% { transform: translate3d(0, 0, 0); }
      18% { transform: translate3d(-7px, -2px, 0) rotate(-1.6deg); }
      38% { transform: translate3d(6px, 2px, 0) rotate(1.4deg); }
      58% { transform: translate3d(-4px, -1px, 0) rotate(-0.9deg); }
      78% { transform: translate3d(3px, 1px, 0) rotate(0.5deg); }
    }
    .avenlo-web-pet-shaking {
      animation: avenlo-web-pet-shake 260ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    .avenlo-web-pet-fx-layer {
      position: fixed;
      inset: 0;
      z-index: 855;
      pointer-events: none;
      overflow: hidden;
      user-select: none;
    }
    .avenlo-web-pet-fx-canvas {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      pointer-events: none;
    }
    @keyframes avenlo-web-pet-emote-float {
      0% {
        opacity: 0;
        transform: translate(-50%, -50%) translate3d(0, 6px, 0) scale(0.68);
      }
      18% {
        opacity: 0.92;
        transform: translate(-50%, -50%) translate3d(var(--fx-dx, 0px), -8px, 0) scale(1.06);
      }
      100% {
        opacity: 0;
        transform: translate(-50%, -50%) translate3d(calc(var(--fx-dx, 0px) * 1.4), -44px, 0) scale(0.9);
      }
    }
    .avenlo-web-pet-fx-emote {
      position: fixed;
      left: 0;
      top: 0;
      pointer-events: none;
      font-size: 15px;
      font-weight: 700;
      line-height: 1;
      will-change: transform, opacity;
      animation: avenlo-web-pet-emote-float var(--fx-dur, 920ms) cubic-bezier(0.22, 1, 0.36, 1) forwards;
    }
    .avenlo-web-pet-fx-emote[data-fx-kind="heart"] {
      color: #f23e88;
    }
    .avenlo-web-pet-fx-emote[data-fx-kind="sparkle"] {
      color: #f59e0b;
    }
    .avenlo-web-pet-fx-emote[data-fx-kind="anger"] {
      color: #e11d48;
    }
    .avenlo-web-pet-fx-emote[data-fx-kind="zzz"] {
      color: #60a5fa;
      font-size: 13px;
      letter-spacing: 0.04em;
    }
    .avenlo-web-pet-fx-emote[data-fx-kind="note"] {
      color: #ec4899;
    }
    @keyframes avenlo-web-pet-treat-arc {
      0% {
        opacity: 0.25;
        transform: translate(-50%, -50%) translate3d(0, 0, 0) scale(0.76);
      }
      48% {
        opacity: 1;
        transform: translate(-50%, -50%) translate3d(calc(var(--fx-tx, 0px) * 0.5), calc(var(--fx-ty, -60px) * 0.5 - 38px), 0) scale(1.12);
      }
      100% {
        opacity: 0;
        transform: translate(-50%, -50%) translate3d(var(--fx-tx, 0px), var(--fx-ty, -60px), 0) scale(0.65);
      }
    }
    .avenlo-web-pet-fx-treat {
      position: fixed;
      left: 0;
      top: 0;
      pointer-events: none;
      font-size: 18px;
      line-height: 1;
      will-change: transform, opacity;
      animation: avenlo-web-pet-treat-arc 480ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
    }
    @media (max-width: 640px) {
      .avenlo-web-pet-root {
        max-width: calc(100vw - 24px);
      }
      .avenlo-web-pet-root[data-anchor-y="bottom"] {
        padding-bottom: 0;
      }
      .avenlo-web-pet-root[data-anchor-x="right"] {
        align-items: flex-end;
      }
      .avenlo-web-pet-root[data-anchor-x="left"] {
        align-items: flex-start;
      }
      .avenlo-web-pet-stage {
        width: min(var(--avenlo-pet-size, 96px), 96px);
        height: min(var(--avenlo-pet-size, 96px), 96px);
        max-width: 96px;
        max-height: 96px;
      }
      .avenlo-web-pet-root[data-landscape-stage="true"] .avenlo-web-pet-stage {
        width: min(148px, calc(var(--avenlo-pet-size, 96px) * 1.54));
        height: calc(min(148px, calc(var(--avenlo-pet-size, 96px) * 1.54)) * var(--avenlo-pet-aspect, 0.5625));
        max-width: 148px;
        max-height: 96px;
      }
      .avenlo-web-pet-hitbox {
        inset: 4% 12% 2%;
      }
      .avenlo-web-pet-bubble {
        max-width: min(216px, calc(100vw - 32px));
        padding: 6px 24px 6px 10px;
        font-size: 12px;
      }
      .avenlo-web-pet-root[data-anchor-x="right"] .avenlo-web-pet-bubble {
        left: auto;
        right: 0;
        transform: translateY(6px);
      }
      .avenlo-web-pet-root[data-anchor-x="right"] .avenlo-web-pet-bubble[data-visible="true"] {
        transform: translateY(0);
      }
      .avenlo-web-pet-root[data-anchor-x="left"] .avenlo-web-pet-bubble {
        left: 0;
        transform: translateY(6px);
      }
      .avenlo-web-pet-root[data-anchor-x="left"] .avenlo-web-pet-bubble[data-visible="true"] {
        transform: translateY(0);
      }
      .avenlo-web-pet-root[data-landscape-stage="true"] .avenlo-web-pet-bubble {
        bottom: calc(100% + 6px);
      }
      .avenlo-web-pet-dock {
        width: min(228px, calc(100vw - 32px));
        max-width: min(228px, calc(100vw - 32px));
      }
      .avenlo-web-pet-root[data-landscape-stage="true"] .avenlo-web-pet-dock {
        margin-top: -2px;
      }
      .avenlo-web-pet-call {
        max-width: calc(100vw - 32px);
        flex-wrap: wrap;
        justify-content: flex-end;
      }
      .avenlo-web-pet-chat {
        max-width: calc(100vw - 32px);
      }
      .avenlo-web-pet-input {
        width: 124px;
      }
    }
    .avenlo-web-pet-score {
      position: fixed;
      z-index: 900;
      min-width: 120px;
      padding: 8px 14px 9px;
      border-radius: var(--dsw-radius-lg);
      border: 0;
      background: var(--dsw-specific-menu, rgba(255, 255, 255, 0.94));
      backdrop-filter: var(--dsw-menu-backdrop-filter, blur(20px) saturate(135%));
      -webkit-backdrop-filter: var(--dsw-menu-backdrop-filter, blur(20px) saturate(135%));
      --dsw-elevation-stroke-color: rgba(217, 119, 6, 0.36);
      box-shadow: var(--dsw-elevation-panel, 0 8px 24px rgba(0, 0, 0, 0.14));
      text-align: center;
      pointer-events: none;
      user-select: none;
      animation: avenloWebPetScorePop 260ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    body[data-ds-dark-theme] .avenlo-web-pet-score {
      background: var(--dsw-specific-menu, rgba(36, 36, 40, 0.94));
      --dsw-elevation-stroke-color: rgba(251, 191, 36, 0.42);
    }
    .avenlo-web-pet-score-val {
      font-size: 21px;
      line-height: 1.25;
      font-weight: 700;
      color: #b45309;
      font-variant-numeric: tabular-nums;
    }
    body[data-ds-dark-theme] .avenlo-web-pet-score-val {
      color: #fbbf24;
    }
    .avenlo-web-pet-score-sub {
      margin-top: 2px;
      font-size: 12px;
      line-height: 1.4;
      color: var(--dsw-alias-label-secondary, #525866);
      white-space: nowrap;
      font-variant-numeric: tabular-nums;
    }
    .avenlo-web-pet-score-burst {
      position: fixed;
      inset: 0;
      z-index: 899;
      pointer-events: none;
    }
    .avenlo-web-pet-score-particle {
      position: absolute;
      border-radius: 50%;
      pointer-events: none;
    }
    @keyframes avenloWebPetScorePop {
      from { transform: scale(0.72) translateY(6px); opacity: 0; }
      to { transform: scale(1) translateY(0); opacity: 1; }
    }
    @media (prefers-reduced-motion: reduce) {
      .avenlo-web-pet-root,
      .avenlo-web-pet-call {
        transition: opacity 120ms ease-out;
      }
      .avenlo-web-pet-bubble {
        transform: translate(-50%, 0);
        transition: opacity 120ms ease-out, visibility 120ms ease-out;
      }
      .avenlo-web-pet-bubble-speech-dot {
        animation: none;
      }
      .avenlo-web-pet-dock {
        transform: none;
        transition: opacity 120ms ease-out;
      }
      .avenlo-web-pet-btn {
        transition: opacity 120ms ease-out, background-color 120ms ease-out;
      }
      .avenlo-web-pet-btn:active {
        transform: none;
      }
      .avenlo-web-pet-stage {
        translate: none;
        rotate: none;
        transition: none;
      }
      .avenlo-web-pet-shaking,
      .avenlo-web-pet-fx-emote,
      .avenlo-web-pet-fx-treat,
      .avenlo-web-pet-score {
        animation: none;
      }
    }
  `

function ensureAlphaFilter(): void {
  if (typeof document === 'undefined' || document.getElementById(WEB_PET_CARRIER_FILTER_ID)) {
    return
  }
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.id = WEB_PET_CARRIER_FILTER_ID
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('width', '0')
  svg.setAttribute('height', '0')
  svg.setAttribute('style', 'position:fixed;width:0;height:0;overflow:hidden;pointer-events:none;visibility:hidden')
  const defs = document.createElementNS(SVG_NS, 'defs')
  const lightFilter = document.createElementNS(SVG_NS, 'filter')
  lightFilter.id = 'avenlo-web-pet-alpha-clean'
  lightFilter.setAttribute('color-interpolation-filters', 'sRGB')
  const lightTransfer = document.createElementNS(SVG_NS, 'feComponentTransfer')
  const lightFuncA = document.createElementNS(SVG_NS, 'feFuncA')
  lightFuncA.setAttribute('type', 'linear')
  lightFuncA.setAttribute('slope', '1.03')
  lightFuncA.setAttribute('intercept', '-0.02')
  lightTransfer.appendChild(lightFuncA)
  lightFilter.appendChild(lightTransfer)
  defs.appendChild(lightFilter)

  const darkFilter = document.createElementNS(SVG_NS, 'filter')
  darkFilter.id = 'avenlo-web-pet-alpha-clean-dark'
  darkFilter.setAttribute('color-interpolation-filters', 'sRGB')

  const erode = document.createElementNS(SVG_NS, 'feMorphology')
  erode.setAttribute('in', 'SourceAlpha')
  erode.setAttribute('operator', 'erode')
  erode.setAttribute('radius', '1.2')
  erode.setAttribute('result', 'erodedAlpha')

  const blur = document.createElementNS(SVG_NS, 'feGaussianBlur')
  blur.setAttribute('in', 'erodedAlpha')
  blur.setAttribute('stdDeviation', '0.55')
  blur.setAttribute('result', 'softAlpha')

  const darkTransfer = document.createElementNS(SVG_NS, 'feComponentTransfer')
  darkTransfer.setAttribute('in', 'softAlpha')
  darkTransfer.setAttribute('result', 'tightAlpha')
  const darkFuncA = document.createElementNS(SVG_NS, 'feFuncA')
  darkFuncA.setAttribute('type', 'linear')
  darkFuncA.setAttribute('slope', '2.2')
  darkFuncA.setAttribute('intercept', '-0.65')
  darkTransfer.appendChild(darkFuncA)

  const composite = document.createElementNS(SVG_NS, 'feComposite')
  composite.setAttribute('in', 'SourceGraphic')
  composite.setAttribute('in2', 'tightAlpha')
  composite.setAttribute('operator', 'in')

  darkFilter.appendChild(erode)
  darkFilter.appendChild(blur)
  darkFilter.appendChild(darkTransfer)
  darkFilter.appendChild(composite)
  defs.appendChild(darkFilter)
  svg.appendChild(defs)
  document.body.appendChild(svg)
}

/** Inject the Web pet carrier stylesheet and VP9 alpha-floor cleanup filter into the document at most once. */
export function ensureStyles(): void {
  if (typeof document === 'undefined') return
  if (!document.getElementById(WEB_PET_CARRIER_STYLE_ID)) {
    const style = document.createElement('style')
    style.id = WEB_PET_CARRIER_STYLE_ID
    style.textContent = WEB_PET_CARRIER_CSS
    document.head.appendChild(style)
  }
  ensureAlphaFilter()
}
