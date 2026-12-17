import type { DiveController } from '../core/DiveController';
import type { ThirdPersonCamera } from '../core/ThirdPersonCamera';

const MAX_STICK_RADIUS = 46;
const STICK_DEADZONE = 0.06;
const STICK_FOLLOW_MULT = 1.18;
const STICK_SCREEN_MARGIN = 20;
const STICK_ZONE_WIDTH_FRAC = 0.52;
const STICK_FOLLOW_MAX_X_FRAC = 0.55;
const TOUCH_LOOK_SENSITIVITY = 0.0027;
const TOUCH_LOOK_PITCH_SCALE = 0.85;
const TOUCH_LOOK_DEADZONE_PX = 0.6;
const TOUCH_LOOK_MAX_JUMP_PX = 120;
const FLICK_WINDOW_SEC = 0.55;
const LIGHT_LONG_PRESS_MS = 420;
const WRIST_HOLD_THRESHOLD_MS = 320;
const MOUSE_SYNTH_ID = -100;

export interface TouchControlsOptions {
  canvas: HTMLCanvasElement;
  controller: DiveController;
  tpCamera: ThirdPersonCamera;
  levelId: 0 | 1 | 2 | 3;
  allowMouseSimulation: boolean;
  onUnlockAudio: () => void;
}

/**
 * Mobile / iPhone multi-touch control layer for BELOW THE LINE.
 * Only instantiated on touch-capable devices or when ?touch=1 is present.
 * Desktop players never mount this class or its DOM nodes (100% zero-HUD preserved).
 */
export class TouchControls {
  private readonly canvas: HTMLCanvasElement;
  private readonly controller: DiveController;
  private readonly tpCamera: ThirdPersonCamera;
  private readonly allowMouseSimulation: boolean;
  private readonly onUnlockAudio: () => void;

  private readonly root: HTMLDivElement;
  private readonly stickBase: HTMLDivElement;
  private readonly stickNub: HTMLDivElement;

  private readonly btnUp: HTMLButtonElement;
  private readonly btnDn: HTMLButtonElement;
  private readonly btnWrist: HTMLButtonElement;
  private readonly btnLight: HTMLButtonElement;
  private readonly btnBkp: HTMLButtonElement;
  private readonly btnCalm: HTMLButtonElement;
  private readonly btnAct: HTMLButtonElement;
  private readonly gasButtons: HTMLButtonElement[] = [];

  private visible = false;
  private hasSeenRealTouch = false;

  // Floating left stick state (zero per-frame allocations)
  private stickTouchId: number | null = null;
  private stickOriginX = 0;
  private stickOriginY = 0;
  private prevStickMag = 0;
  private prevFlickDirX = 0;
  private prevFlickDirY = 0;
  private hasFlickDir = false;
  private readonly flickTimes = new Float64Array(4);
  private flickCount = 0;
  private flickCursor = 0;

  // Right-half drag look state
  private lookTouchId: number | null = null;
  private lookLastX = 0;
  private lookLastY = 0;
  private lookAccumX = 0;
  private lookAccumY = 0;

  // Per-button active touch tracking (independent multi-touch)
  private upTouchId: number | null = null;
  private dnTouchId: number | null = null;
  private calmTouchId: number | null = null;
  private actTouchId: number | null = null;

  // Wrist toggle/hold-to-peek state
  private wristTouchId: number | null = null;
  private wristDownMs = 0;
  private wristWasToggledOnBeforeDown = false;
  private wristToggledOn = false;

  // Light tap / long-press backup state
  private lightTouchId: number | null = null;
  private lightLongPressTimer: number | null = null;
  private lightLongPressFired = false;

  // Bound listeners for clean disposal
  private readonly boundCanvasTouchStart: (e: TouchEvent) => void;
  private readonly boundWindowTouchMove: (e: TouchEvent) => void;
  private readonly boundWindowTouchEnd: (e: TouchEvent) => void;
  private readonly boundCanvasMouseDown: (e: MouseEvent) => void;
  private readonly boundWindowMouseMove: (e: MouseEvent) => void;
  private readonly boundWindowMouseUp: (e: MouseEvent) => void;
  private readonly boundBlur: () => void;

  constructor(opts: TouchControlsOptions) {
    this.canvas = opts.canvas;
    this.controller = opts.controller;
    this.tpCamera = opts.tpCamera;
    this.allowMouseSimulation = opts.allowMouseSimulation;
    this.onUnlockAudio = opts.onUnlockAudio;

    // Root overlay container (pointer-events: none; sits below start-overlay and debrief)
    this.root = document.createElement('div');
    this.root.id = 'touch-controls-root';
    this.root.setAttribute('aria-label', 'Touch controls');

    // Floating left stick visuals (spawned at left-half touch point)
    this.stickBase = document.createElement('div');
    this.stickBase.className = 'btl-stick-base';
    this.stickBase.style.width = `${MAX_STICK_RADIUS * 2}px`;
    this.stickBase.style.height = `${MAX_STICK_RADIUS * 2}px`;
    this.stickNub = document.createElement('div');
    this.stickNub.className = 'btl-stick-nub';
    this.stickBase.appendChild(this.stickNub);
    this.root.appendChild(this.stickBase);

    // Compact bottom-right action dock (safe-area aware)
    const dock = document.createElement('div');
    dock.className = 'btl-touch-dock';

    // Level 3 (Zacatón) ONLY: compact GAS 1 / 2 / 3 switcher
    if (opts.levelId === 3) {
      const gasRow = document.createElement('div');
      gasRow.className = 'btl-touch-gas-row';

      const gasTag = document.createElement('span');
      gasTag.className = 'btl-touch-gas-tag';
      gasTag.textContent = 'GAS';
      gasRow.appendChild(gasTag);

      const slots: (1 | 2 | 3)[] = [1, 2, 3];
      for (let i = 0; i < slots.length; i++) {
        const slot = slots[i]!;
        const btn = this.createBtn(String(slot), 'btl-touch-btn btl-touch-gas-btn');
        btn.setAttribute('aria-label', `GAS ${slot}`);
        if (slot === 1) btn.classList.add('is-active');
        this.bindTapButton(btn, () => {
          this.controller.triggerGasSlot(slot);
          this.setActiveGasButton(slot);
        });
        this.gasButtons.push(btn);
        gasRow.appendChild(btn);
      }
      dock.appendChild(gasRow);
    }

    // Utility row: WRIST, LIGHT, BKP
    const utilRow = document.createElement('div');
    utilRow.className = 'btl-touch-util-row';

    this.btnWrist = this.createBtn('WRIST', 'btl-touch-btn btl-touch-pill');
    this.btnLight = this.createBtn('LIGHT', 'btl-touch-btn btl-touch-pill');
    this.btnBkp = this.createBtn('BKP', 'btl-touch-btn btl-touch-micro');

    utilRow.appendChild(this.btnWrist);
    utilRow.appendChild(this.btnLight);
    utilRow.appendChild(this.btnBkp);
    dock.appendChild(utilRow);

    // Primary lower cluster: [CALM / ACT] + [UP / DN]
    const primaryGrid = document.createElement('div');
    primaryGrid.className = 'btl-touch-primary-grid';

    const leftCol = document.createElement('div');
    leftCol.className = 'btl-touch-col';
    this.btnCalm = this.createBtn('CALM', 'btl-touch-btn btl-touch-circle');
    this.btnAct = this.createBtn('ACT', 'btl-touch-btn btl-touch-circle btl-touch-act');
    leftCol.appendChild(this.btnCalm);
    leftCol.appendChild(this.btnAct);

    const bcdCol = document.createElement('div');
    bcdCol.className = 'btl-touch-bcd-stack';
    this.btnUp = this.createBtn('UP', 'btl-touch-btn btl-touch-bcd');
    this.btnDn = this.createBtn('DN', 'btl-touch-btn btl-touch-bcd');
    bcdCol.appendChild(this.btnUp);
    bcdCol.appendChild(this.btnDn);

    primaryGrid.appendChild(leftCol);
    primaryGrid.appendChild(bcdCol);
    dock.appendChild(primaryGrid);

    this.root.appendChild(dock);
    document.body.appendChild(this.root);

    // Wire action button touch handlers
    this.wireHoldButtons();
    this.wireWristButton();
    this.wireLightButtons();

    // Wire canvas floating-stick & right-side look multi-touch handlers
    this.boundCanvasTouchStart = this.handleCanvasTouchStart.bind(this);
    this.boundWindowTouchMove = this.handleWindowTouchMove.bind(this);
    this.boundWindowTouchEnd = this.handleWindowTouchEnd.bind(this);
    this.boundCanvasMouseDown = this.handleCanvasMouseDown.bind(this);
    this.boundWindowMouseMove = this.handleWindowMouseMove.bind(this);
    this.boundWindowMouseUp = this.handleWindowMouseUp.bind(this);
    this.boundBlur = this.resetAllInputs.bind(this);

    this.canvas.addEventListener('touchstart', this.boundCanvasTouchStart, { passive: false });
    window.addEventListener('touchmove', this.boundWindowTouchMove, { passive: false });
    window.addEventListener('touchend', this.boundWindowTouchEnd, { passive: false });
    window.addEventListener('touchcancel', this.boundWindowTouchEnd, { passive: false });
    window.addEventListener('blur', this.boundBlur);

    if (this.allowMouseSimulation) {
      this.canvas.addEventListener('mousedown', this.boundCanvasMouseDown);
      window.addEventListener('mousemove', this.boundWindowMouseMove);
      window.addEventListener('mouseup', this.boundWindowMouseUp);
    }
  }

  public setVisible(show: boolean): void {
    if (this.visible === show) return;
    this.visible = show;
    if (show) {
      this.root.classList.add('is-visible');
    } else {
      this.root.classList.remove('is-visible');
      this.resetAllInputs();
    }
  }

  public setActiveGasSlot(slot: 1 | 2 | 3): void {
    this.setActiveGasButton(slot);
  }

  private setActiveGasButton(slot: 1 | 2 | 3): void {
    for (let i = 0; i < this.gasButtons.length; i++) {
      const btn = this.gasButtons[i]!;
      if (i + 1 === slot) {
        btn.classList.add('is-active');
      } else {
        btn.classList.remove('is-active');
      }
    }
  }

  private createBtn(label: string, className: string): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = className;
    btn.textContent = label;
    btn.setAttribute('aria-label', label);
    return btn;
  }

  private bindTapButton(btn: HTMLButtonElement, onTap: () => void): void {
    btn.addEventListener(
      'touchstart',
      (e: TouchEvent) => {
        this.hasSeenRealTouch = true;
        if (!this.visible) return;
        e.preventDefault();
        e.stopPropagation();
        this.onUnlockAudio();
        btn.classList.add('is-pressed');
        onTap();
      },
      { passive: false }
    );
    const clearPress = (e: TouchEvent): void => {
      e.preventDefault();
      e.stopPropagation();
      btn.classList.remove('is-pressed');
    };
    btn.addEventListener('touchend', clearPress, { passive: false });
    btn.addEventListener('touchcancel', clearPress, { passive: false });

    if (this.allowMouseSimulation) {
      btn.addEventListener('mousedown', (e: MouseEvent) => {
        if (this.hasSeenRealTouch || !this.visible || e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        this.onUnlockAudio();
        btn.classList.add('is-pressed');
        onTap();
      });
      btn.addEventListener('mouseup', () => {
        btn.classList.remove('is-pressed');
      });
      btn.addEventListener('mouseleave', () => {
        btn.classList.remove('is-pressed');
      });
    }
  }

  private wireHoldButtons(): void {
    // UP (BCD inflate)
    this.bindHoldControl(
      this.btnUp,
      () => this.upTouchId,
      (id) => {
        this.upTouchId = id;
        this.controller.setTouchBcd(this.upTouchId !== null, this.dnTouchId !== null);
      }
    );

    // DN (BCD deflate)
    this.bindHoldControl(
      this.btnDn,
      () => this.dnTouchId,
      (id) => {
        this.dnTouchId = id;
        this.controller.setTouchBcd(this.upTouchId !== null, this.dnTouchId !== null);
      }
    );

    // CALM (calm breathing)
    this.bindHoldControl(
      this.btnCalm,
      () => this.calmTouchId,
      (id) => {
        this.calmTouchId = id;
        this.controller.setTouchCalm(this.calmTouchId !== null);
      }
    );

    // ACT (interact tap/hold — guideline, wall search, buddy tow, stage tanks, L3 valve feather)
    this.bindHoldControl(
      this.btnAct,
      () => this.actTouchId,
      (id) => {
        this.actTouchId = id;
        this.controller.setTouchInteractHeld(this.actTouchId !== null);
      }
    );
  }

  private bindHoldControl(
    btn: HTMLButtonElement,
    getId: () => number | null,
    setId: (id: number | null) => void
  ): void {
    btn.addEventListener(
      'touchstart',
      (e: TouchEvent) => {
        this.hasSeenRealTouch = true;
        if (!this.visible) return;
        e.preventDefault();
        e.stopPropagation();
        this.onUnlockAudio();
        if (getId() === null && e.changedTouches.length > 0) {
          const t = e.changedTouches[0]!;
          btn.classList.add('is-pressed');
          setId(t.identifier);
        }
      },
      { passive: false }
    );

    const onEnd = (e: TouchEvent): void => {
      const activeId = getId();
      if (activeId === null) return;
      for (let i = 0; i < e.changedTouches.length; i++) {
        if (e.changedTouches[i]!.identifier === activeId) {
          e.preventDefault();
          e.stopPropagation();
          btn.classList.remove('is-pressed');
          setId(null);
          return;
        }
      }
    };
    btn.addEventListener('touchend', onEnd, { passive: false });
    btn.addEventListener('touchcancel', onEnd, { passive: false });

    if (this.allowMouseSimulation) {
      btn.addEventListener('mousedown', (e: MouseEvent) => {
        if (this.hasSeenRealTouch || !this.visible || e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        this.onUnlockAudio();
        btn.classList.add('is-pressed');
        setId(MOUSE_SYNTH_ID);
      });
      const releaseMouse = (): void => {
        if (getId() === MOUSE_SYNTH_ID) {
          btn.classList.remove('is-pressed');
          setId(null);
        }
      };
      btn.addEventListener('mouseup', releaseMouse);
      btn.addEventListener('mouseleave', releaseMouse);
    }
  }

  private wireWristButton(): void {
    const onDown = (id: number): void => {
      if (this.wristTouchId !== null) return;
      this.wristTouchId = id;
      this.wristDownMs = performance.now();
      this.wristWasToggledOnBeforeDown = this.wristToggledOn;
      this.btnWrist.classList.add('is-pressed');

      if (!this.wristToggledOn) {
        this.wristToggledOn = true;
        this.controller.setTouchWristZoom(true);
        this.btnWrist.classList.add('is-active');
      }
    };

    const onUp = (id: number): void => {
      if (this.wristTouchId !== id) return;
      this.wristTouchId = null;
      this.btnWrist.classList.remove('is-pressed');
      const heldMs = performance.now() - this.wristDownMs;

      // Tap when already active -> toggle off; hold > 320ms -> release exits peek mode
      if (this.wristWasToggledOnBeforeDown || heldMs >= WRIST_HOLD_THRESHOLD_MS) {
        this.wristToggledOn = false;
        this.controller.setTouchWristZoom(false);
        this.btnWrist.classList.remove('is-active');
      }
    };

    this.btnWrist.addEventListener(
      'touchstart',
      (e: TouchEvent) => {
        this.hasSeenRealTouch = true;
        if (!this.visible) return;
        e.preventDefault();
        e.stopPropagation();
        this.onUnlockAudio();
        if (e.changedTouches.length > 0) {
          onDown(e.changedTouches[0]!.identifier);
        }
      },
      { passive: false }
    );

    const endTouch = (e: TouchEvent): void => {
      if (this.wristTouchId === null) return;
      for (let i = 0; i < e.changedTouches.length; i++) {
        if (e.changedTouches[i]!.identifier === this.wristTouchId) {
          e.preventDefault();
          e.stopPropagation();
          onUp(this.wristTouchId);
          return;
        }
      }
    };
    this.btnWrist.addEventListener('touchend', endTouch, { passive: false });
    this.btnWrist.addEventListener('touchcancel', endTouch, { passive: false });

    if (this.allowMouseSimulation) {
      this.btnWrist.addEventListener('mousedown', (e: MouseEvent) => {
        if (this.hasSeenRealTouch || !this.visible || e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        this.onUnlockAudio();
        onDown(MOUSE_SYNTH_ID);
      });
      const upMouse = (): void => onUp(MOUSE_SYNTH_ID);
      this.btnWrist.addEventListener('mouseup', upMouse);
      this.btnWrist.addEventListener('mouseleave', upMouse);
    }
  }

  private wireLightButtons(): void {
    // Dedicated micro BKP button for 1-tap backup light toggle
    this.bindTapButton(this.btnBkp, () => {
      this.controller.triggerToggleBackup();
    });

    // LIGHT button: tap cycles primary torch (F), long-press toggles backup light (B)
    const startLight = (id: number): void => {
      if (this.lightTouchId !== null) return;
      this.lightTouchId = id;
      this.lightLongPressFired = false;
      this.btnLight.classList.add('is-pressed');
      if (this.lightLongPressTimer !== null) {
        window.clearTimeout(this.lightLongPressTimer);
      }
      this.lightLongPressTimer = window.setTimeout(() => {
        this.lightLongPressTimer = null;
        if (this.lightTouchId === id) {
          this.lightLongPressFired = true;
          this.controller.triggerToggleBackup();
        }
      }, LIGHT_LONG_PRESS_MS);
    };

    const endLight = (id: number, cancelled: boolean): void => {
      if (this.lightTouchId !== id) return;
      this.lightTouchId = null;
      this.btnLight.classList.remove('is-pressed');
      if (this.lightLongPressTimer !== null) {
        window.clearTimeout(this.lightLongPressTimer);
        this.lightLongPressTimer = null;
      }
      if (!cancelled && !this.lightLongPressFired) {
        this.controller.triggerCycleTorch();
      }
    };

    this.btnLight.addEventListener(
      'touchstart',
      (e: TouchEvent) => {
        this.hasSeenRealTouch = true;
        if (!this.visible) return;
        e.preventDefault();
        e.stopPropagation();
        this.onUnlockAudio();
        if (e.changedTouches.length > 0) {
          startLight(e.changedTouches[0]!.identifier);
        }
      },
      { passive: false }
    );

    this.btnLight.addEventListener(
      'touchend',
      (e: TouchEvent) => {
        if (this.lightTouchId === null) return;
        for (let i = 0; i < e.changedTouches.length; i++) {
          if (e.changedTouches[i]!.identifier === this.lightTouchId) {
            e.preventDefault();
            e.stopPropagation();
            endLight(this.lightTouchId, false);
            return;
          }
        }
      },
      { passive: false }
    );

    this.btnLight.addEventListener(
      'touchcancel',
      (e: TouchEvent) => {
        if (this.lightTouchId === null) return;
        for (let i = 0; i < e.changedTouches.length; i++) {
          if (e.changedTouches[i]!.identifier === this.lightTouchId) {
            e.preventDefault();
            e.stopPropagation();
            endLight(this.lightTouchId, true);
            return;
          }
        }
      },
      { passive: false }
    );

    if (this.allowMouseSimulation) {
      this.btnLight.addEventListener('mousedown', (e: MouseEvent) => {
        if (this.hasSeenRealTouch || !this.visible || e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        this.onUnlockAudio();
        startLight(MOUSE_SYNTH_ID);
      });
      this.btnLight.addEventListener('mouseup', () => endLight(MOUSE_SYNTH_ID, false));
      this.btnLight.addEventListener('mouseleave', () => endLight(MOUSE_SYNTH_ID, true));
    }
  }

  private beginStick(id: number, clientX: number, clientY: number): void {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const ox = Math.max(STICK_SCREEN_MARGIN, Math.min(vw * STICK_ZONE_WIDTH_FRAC, clientX));
    const oy = Math.max(STICK_SCREEN_MARGIN, Math.min(vh - STICK_SCREEN_MARGIN, clientY));

    this.stickTouchId = id;
    this.stickOriginX = ox;
    this.stickOriginY = oy;
    this.prevStickMag = 0;
    this.hasFlickDir = false;

    this.stickBase.style.transform = `translate3d(${(ox - MAX_STICK_RADIUS).toFixed(1)}px, ${(oy - MAX_STICK_RADIUS).toFixed(1)}px, 0)`;
    this.stickNub.style.transform = 'translate3d(0px, 0px, 0)';
    this.stickBase.classList.add('is-active');
    this.stickBase.classList.remove('is-sprint');

    this.updateStick(clientX, clientY);
  }

  private updateStick(clientX: number, clientY: number): void {
    const followRadius = MAX_STICK_RADIUS * STICK_FOLLOW_MULT;
    let dx = clientX - this.stickOriginX;
    let dy = clientY - this.stickOriginY;
    let rawDist = Math.hypot(dx, dy);

    // Dynamic floating-origin follow so reversing direction after a long drag is instant
    if (rawDist > followRadius && rawDist > 1e-4) {
      const excess = rawDist - followRadius;
      const invRaw = 1 / rawDist;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      this.stickOriginX = Math.max(
        STICK_SCREEN_MARGIN,
        Math.min(vw * STICK_FOLLOW_MAX_X_FRAC, this.stickOriginX + dx * invRaw * excess)
      );
      this.stickOriginY = Math.max(
        STICK_SCREEN_MARGIN,
        Math.min(vh - STICK_SCREEN_MARGIN, this.stickOriginY + dy * invRaw * excess)
      );
      this.stickBase.style.transform = `translate3d(${(this.stickOriginX - MAX_STICK_RADIUS).toFixed(1)}px, ${(this.stickOriginY - MAX_STICK_RADIUS).toFixed(1)}px, 0)`;
      dx = clientX - this.stickOriginX;
      dy = clientY - this.stickOriginY;
      rawDist = Math.hypot(dx, dy);
    }

    let nubX = dx;
    let nubY = dy;
    if (rawDist > MAX_STICK_RADIUS && rawDist > 1e-4) {
      const inv = MAX_STICK_RADIUS / rawDist;
      nubX *= inv;
      nubY *= inv;
    }

    this.stickNub.style.transform = `translate3d(${nubX.toFixed(1)}px, ${nubY.toFixed(1)}px, 0)`;

    const normMag = Math.min(1, rawDist / MAX_STICK_RADIUS);
    if (normMag <= STICK_DEADZONE) {
      this.prevStickMag = normMag;
      this.stickBase.classList.remove('is-sprint');
      this.controller.setTouchMove(0, 0, false);
      return;
    }

    // Smooth progressive curve past deadzone: gentle micro-adjustments, clean 100% full push
    const scaledMag = (normMag - STICK_DEADZONE) / (1 - STICK_DEADZONE);
    const curvedMag = Math.pow(scaledMag, 1.18);
    const invDist = rawDist > 1e-4 ? 1 / rawDist : 0;
    const dirX = dx * invDist;
    const dirY = dy * invDist;

    // Right is +X, Forward is -Y on screen (never trigger panic sprint from normal rim push)
    const right = dirX * curvedMag;
    const forward = -dirY * curvedMag;
    this.stickBase.classList.remove('is-sprint');

    // Reserve panic flutter-kick strictly for rapid deliberate multi-flicks
    if (normMag >= 0.80) {
      let isFlick = false;
      if (this.prevStickMag < 0.15) {
        isFlick = true;
      } else if (this.hasFlickDir) {
        const dot = dirX * this.prevFlickDirX + dirY * this.prevFlickDirY;
        if (dot < -0.60) {
          isFlick = true;
        }
      }

      if (isFlick) {
        this.recordFlick();
        this.prevFlickDirX = dirX;
        this.prevFlickDirY = dirY;
        this.hasFlickDir = true;
      } else if (!this.hasFlickDir) {
        this.prevFlickDirX = dirX;
        this.prevFlickDirY = dirY;
        this.hasFlickDir = true;
      }
    }

    this.prevStickMag = normMag;
    this.controller.setTouchMove(forward, right, false);
  }

  private recordFlick(): void {
    const nowSec = performance.now() * 0.001;
    this.flickTimes[this.flickCursor] = nowSec;
    this.flickCursor = (this.flickCursor + 1) & 3;
    if (this.flickCount < 4) {
      this.flickCount++;
    }

    let recentCount = 0;
    for (let i = 0; i < this.flickCount; i++) {
      if (nowSec - this.flickTimes[i]! <= FLICK_WINDOW_SEC) {
        recentCount++;
      }
    }
    if (recentCount >= 4) {
      this.controller.triggerTouchPanicFlick();
    }
  }

  private endStick(): void {
    this.stickTouchId = null;
    this.prevStickMag = 0;
    this.hasFlickDir = false;
    this.stickBase.classList.remove('is-active', 'is-sprint');
    this.stickNub.style.transform = 'translate3d(0px, 0px, 0)';
    this.controller.setTouchMove(0, 0, false);
  }

  private beginLook(id: number, clientX: number, clientY: number): void {
    this.lookTouchId = id;
    this.lookLastX = clientX;
    this.lookLastY = clientY;
    this.lookAccumX = 0;
    this.lookAccumY = 0;
  }

  private updateLook(clientX: number, clientY: number): void {
    const rawDx = clientX - this.lookLastX;
    const rawDy = clientY - this.lookLastY;
    this.lookLastX = clientX;
    this.lookLastY = clientY;

    // Clamp implausibly large single-event jumps (touch glitches / multi-touch hiccups)
    const dx = Math.max(-TOUCH_LOOK_MAX_JUMP_PX, Math.min(TOUCH_LOOK_MAX_JUMP_PX, rawDx));
    const dy = Math.max(-TOUCH_LOOK_MAX_JUMP_PX, Math.min(TOUCH_LOOK_MAX_JUMP_PX, rawDy));

    // Accumulate sub-deadzone deltas so slow drags stay responsive while micro-jitter cancels out
    this.lookAccumX += dx;
    this.lookAccumY += dy;

    let applyDx = 0;
    let applyDy = 0;
    if (Math.abs(this.lookAccumX) >= TOUCH_LOOK_DEADZONE_PX) {
      applyDx = this.lookAccumX;
      this.lookAccumX = 0;
    }
    if (Math.abs(this.lookAccumY) >= TOUCH_LOOK_DEADZONE_PX) {
      applyDy = this.lookAccumY;
      this.lookAccumY = 0;
    }

    if (applyDx !== 0 || applyDy !== 0) {
      this.tpCamera.queueTouchLookDelta(
        applyDx,
        applyDy,
        TOUCH_LOOK_SENSITIVITY,
        TOUCH_LOOK_SENSITIVITY * TOUCH_LOOK_PITCH_SCALE
      );
    }
  }

  private endLook(): void {
    this.lookTouchId = null;
    this.lookAccumX = 0;
    this.lookAccumY = 0;
  }

  private handleCanvasTouchStart(e: TouchEvent): void {
    this.hasSeenRealTouch = true;
    if (!this.visible) return;
    e.preventDefault();
    this.onUnlockAudio();

    const stickZoneWidth = window.innerWidth * STICK_ZONE_WIDTH_FRAC;
    for (let i = 0; i < e.changedTouches.length; i++) {
      const t = e.changedTouches[i]!;
      if (t.clientX < stickZoneWidth) {
        if (this.stickTouchId === null) {
          this.beginStick(t.identifier, t.clientX, t.clientY);
        }
      } else {
        if (this.lookTouchId === null) {
          this.beginLook(t.identifier, t.clientX, t.clientY);
        }
      }
    }
  }

  private handleWindowTouchMove(e: TouchEvent): void {
    if (!this.visible) return;
    if (this.stickTouchId === null && this.lookTouchId === null) return;

    let handled = false;
    for (let i = 0; i < e.changedTouches.length; i++) {
      const t = e.changedTouches[i]!;
      if (t.identifier === this.stickTouchId) {
        this.updateStick(t.clientX, t.clientY);
        handled = true;
      } else if (t.identifier === this.lookTouchId) {
        this.updateLook(t.clientX, t.clientY);
        handled = true;
      }
    }
    if (handled) {
      e.preventDefault();
    }
  }

  private handleWindowTouchEnd(e: TouchEvent): void {
    for (let i = 0; i < e.changedTouches.length; i++) {
      const t = e.changedTouches[i]!;
      if (t.identifier === this.stickTouchId) {
        this.endStick();
      } else if (t.identifier === this.lookTouchId) {
        this.endLook();
      }
    }
  }

  // Desktop QA mouse simulation when ?touch=1 is explicitly active
  private handleCanvasMouseDown(e: MouseEvent): void {
    if (this.hasSeenRealTouch || !this.visible || e.button !== 0) return;
    this.onUnlockAudio();
    const stickZoneWidth = window.innerWidth * STICK_ZONE_WIDTH_FRAC;
    if (e.clientX < stickZoneWidth) {
      if (this.stickTouchId === null) {
        this.beginStick(MOUSE_SYNTH_ID, e.clientX, e.clientY);
      }
    } else if (this.lookTouchId === null) {
      this.beginLook(MOUSE_SYNTH_ID, e.clientX, e.clientY);
    }
  }

  private handleWindowMouseMove(e: MouseEvent): void {
    if (this.hasSeenRealTouch || !this.visible) return;
    if (this.stickTouchId === MOUSE_SYNTH_ID) {
      this.updateStick(e.clientX, e.clientY);
    } else if (this.lookTouchId === MOUSE_SYNTH_ID) {
      this.updateLook(e.clientX, e.clientY);
    }
  }

  private handleWindowMouseUp(): void {
    if (this.hasSeenRealTouch) return;
    if (this.stickTouchId === MOUSE_SYNTH_ID) {
      this.endStick();
    }
    if (this.lookTouchId === MOUSE_SYNTH_ID) {
      this.endLook();
    }
  }

  public resetAllInputs(): void {
    if (this.stickTouchId !== null) {
      this.endStick();
    }
    this.endLook();
    this.tpCamera.clearPendingTouchLook();
    this.upTouchId = null;
    this.dnTouchId = null;
    this.calmTouchId = null;
    this.actTouchId = null;
    this.wristTouchId = null;
    this.lightTouchId = null;
    if (this.lightLongPressTimer !== null) {
      window.clearTimeout(this.lightLongPressTimer);
      this.lightLongPressTimer = null;
    }
    this.btnUp.classList.remove('is-pressed');
    this.btnDn.classList.remove('is-pressed');
    this.btnCalm.classList.remove('is-pressed');
    this.btnAct.classList.remove('is-pressed');
    this.btnWrist.classList.remove('is-pressed');
    this.btnLight.classList.remove('is-pressed');
    this.btnBkp.classList.remove('is-pressed');
    this.controller.clearTouchInputs();
  }

  public dispose(): void {
    this.resetAllInputs();
    this.canvas.removeEventListener('touchstart', this.boundCanvasTouchStart);
    window.removeEventListener('touchmove', this.boundWindowTouchMove);
    window.removeEventListener('touchend', this.boundWindowTouchEnd);
    window.removeEventListener('touchcancel', this.boundWindowTouchEnd);
    window.removeEventListener('blur', this.boundBlur);
    if (this.allowMouseSimulation) {
      this.canvas.removeEventListener('mousedown', this.boundCanvasMouseDown);
      window.removeEventListener('mousemove', this.boundWindowMouseMove);
      window.removeEventListener('mouseup', this.boundWindowMouseUp);
    }
    this.root.remove();
  }
}
