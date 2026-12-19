export const LAYOUT_LIMITS = {
  leftDefault: 284,
  leftMin: 232,
  leftMax: 400,
  leftCollapse: 160,
  rightDefault: 360,
  rightTabletDefault: 320,
  rightMin: 280,
  rightIdealMin: 360,
  rightIdealMax: 420,
  rightMaxAbs: 640,
  rightMaxRatio: 0.52,
  rightCollapse: 200,
  chatMin: 400,
  chatComfort: 600,
  railWidth: 68
} as const;

export type LayoutTier = 'phone' | 'compact' | 'tablet' | 'expanded';
export type LeftPref = 'auto' | 'open' | 'closed';

export interface AdaptiveLayoutInput {
  width: number;
  height: number;
  settingsOpen: boolean;
  leftPref: LeftPref;
  rightOpen: boolean;
  rightExpanded: boolean;
  leftWidth: number;
  rightWidth: number; // 0 = auto DSH Go formula
  resizingSide: null | 'left' | 'right';
}

export interface AdaptiveLayoutPlan {
  tier: LayoutTier;
  leftMode: 'none' | 'rail' | 'sidebar';
  sidebarFits: boolean;
  threeColFits: boolean;
  rightIsDocked: boolean;
  effectiveRightOpen: boolean;
  leftWidth: number;
  rightWidth: number;
}

export function clampNum(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export function computeTier(width: number, height: number): LayoutTier {
  if (height < 480 || width < 600) return 'phone';
  if (width < 768) return 'compact';
  if (width < 840) return 'tablet';
  return 'expanded';
}

function idealRightWidth(w: number, t: LayoutTier): number {
  if (t === 'tablet') return LAYOUT_LIMITS.rightTabletDefault;
  const snapped = Math.round((w * 0.30) / 4) * 4;
  return clampNum(snapped, LAYOUT_LIMITS.rightIdealMin, LAYOUT_LIMITS.rightIdealMax);
}

/**
 * Pure geometry solver modeled after DSH Go AdaptiveLayout.resolve.
 * Portrait tablets (768..839px) default to 2 columns (Chat + 320px Right Panel).
 * Medium screens (840..1243px) keep left as 68px rail and NEVER auto-pop on Settings / Right close.
 */
export function resolveAdaptiveLayout(input: AdaptiveLayoutInput): AdaptiveLayoutPlan {
  const w = input.width || 1280;
  const h = input.height || 800;
  const t = computeTier(w, h);
  const effectiveRightOpen = !input.settingsOpen && input.rightOpen;
  const rightCap = Math.max(
    LAYOUT_LIMITS.rightMin,
    Math.min(LAYOUT_LIMITS.rightMaxAbs, Math.floor(w * LAYOUT_LIMITS.rightMaxRatio))
  );

  if (t === 'phone' || t === 'compact') {
    return {
      tier: t,
      leftMode: 'none',
      sidebarFits: false,
      threeColFits: false,
      rightIsDocked: false,
      effectiveRightOpen,
      leftWidth: 0,
      rightWidth: 0
    };
  }

  const desiredRight =
    input.rightWidth > 0
      ? clampNum(input.rightWidth, LAYOUT_LIMITS.rightMin, rightCap)
      : idealRightWidth(w, t);
  const desiredLeft = clampNum(input.leftWidth, LAYOUT_LIMITS.leftMin, LAYOUT_LIMITS.leftMax);

  if (t === 'tablet') {
    const rightIsDocked = !input.rightExpanded;
    const rightDockedVisible = rightIsDocked && effectiveRightOpen;
    const maxRight = Math.max(LAYOUT_LIMITS.rightMin, w - LAYOUT_LIMITS.chatMin);
    const rw = rightDockedVisible
      ? clampNum(desiredRight, LAYOUT_LIMITS.rightMin, Math.min(rightCap, maxRight))
      : 0;
    return {
      tier: t,
      leftMode: 'none',
      sidebarFits: false,
      threeColFits: false,
      rightIsDocked,
      effectiveRightOpen,
      leftWidth: 0,
      rightWidth: Math.round(rw)
    };
  }

  const rightIsDocked = !input.rightExpanded;
  const rightDockedVisible = rightIsDocked && effectiveRightOpen;
  const sidebarRoom = w - desiredLeft - LAYOUT_LIMITS.chatComfort;
  const threeColFits = sidebarRoom >= Math.min(desiredRight, LAYOUT_LIMITS.rightIdealMin);
  const sidebarFits = rightDockedVisible ? threeColFits : sidebarRoom >= 0;
  const wantLeftDocked =
    input.leftPref === 'closed' ? false : input.leftPref === 'open' ? true : threeColFits;
  const leftMode = wantLeftDocked && sidebarFits ? 'sidebar' : 'rail';
  const railW = leftMode === 'rail' ? LAYOUT_LIMITS.railWidth : 0;

  let lw = leftMode === 'sidebar' ? desiredLeft : 0;
  let rw = rightDockedVisible ? desiredRight : 0;

  const available = Math.max(0, w - railW - LAYOUT_LIMITS.chatMin);
  if (lw + rw > available) {
    if (input.resizingSide === 'left' && leftMode === 'sidebar') {
      lw = clampNum(available - rw, LAYOUT_LIMITS.leftMin, LAYOUT_LIMITS.leftMax);
    } else if (input.resizingSide === 'right' && rightDockedVisible) {
      rw = clampNum(available - lw, LAYOUT_LIMITS.rightMin, rightCap);
    } else {
      let overflow = lw + rw - available;
      if (rightDockedVisible && rw > LAYOUT_LIMITS.rightMin) {
        const cutR = Math.min(overflow, rw - LAYOUT_LIMITS.rightMin);
        rw -= cutR;
        overflow -= cutR;
      }
      if (leftMode === 'sidebar' && overflow > 0 && lw > LAYOUT_LIMITS.leftMin) {
        const cutL = Math.min(overflow, lw - LAYOUT_LIMITS.leftMin);
        lw -= cutL;
      }
    }
  }

  return {
    tier: t,
    leftMode,
    sidebarFits,
    threeColFits,
    rightIsDocked,
    effectiveRightOpen,
    leftWidth: Math.round(lw),
    rightWidth: Math.round(rw)
  };
}
