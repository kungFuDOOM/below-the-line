export interface BuddyDebriefEntry {
  name: string;
  status: 'SURFACED' | 'LOST' | 'UNKNOWN';
  detail: string;
}

export interface ClinicalDebriefData {
  levelCode: string;
  levelTitle: string;
  locationLine: string;
  survived: boolean;
  outcomeHeadline: string;
  causeOrNotes: string;
  diveTimeSec: number;
  maxDepthFt: number;
  gasMixLabel: string;
  gasUsedPsi: number;
  gasRemainingPsi: number;
  maxPsi: number;
  buddies: BuddyDebriefEntry[];
  historicalNote: string;
}

function formatDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

function formatFeetMeters(ft: number): string {
  const roundedFt = Math.round(Math.max(0, ft));
  const meters = (roundedFt / 3.28084).toFixed(1);
  return `${roundedFt} FT  (${meters} M)`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Minimalist black-screen monospace telemetry debrief overlay shown ONLY after
 * death or surfacing (zero floating DOM HUD during gameplay).
 */
export class ClinicalDebrief {
  private readonly rootEl: HTMLDivElement;
  private readonly styleEl: HTMLStyleElement;
  private visible = false;
  private readonly boundKeyDown: (e: KeyboardEvent) => void;
  private onRestartCb: (() => void) | null = null;

  constructor(onRestart?: () => void) {
    this.onRestartCb = onRestart ?? null;

    this.styleEl = document.createElement('style');
    this.styleEl.textContent = `
      #btl-clinical-debrief {
        position: fixed;
        inset: 0;
        z-index: 40;
        display: none;
        align-items: center;
        justify-content: center;
        background: #000000;
        color: #cfd6d2;
        font-family: ui-monospace, 'SFMono-Regular', Menlo, Monaco, Consolas, 'Liberation Mono', monospace;
        padding: 2rem;
        overflow-y: auto;
      }
      #btl-clinical-debrief.visible {
        display: flex;
      }
      .btl-debrief-sheet {
        width: min(760px, 100%);
        border: 1px solid #222a27;
        background: #040605;
        padding: 2rem 2.25rem;
        line-height: 1.55;
      }
      .btl-debrief-kicker {
        font-size: 0.72rem;
        letter-spacing: 0.24em;
        color: #6b7a75;
        text-transform: uppercase;
      }
      .btl-debrief-title {
        margin-top: 0.35rem;
        font-size: 1.25rem;
        font-weight: 400;
        letter-spacing: 0.22em;
        color: #e4eae7;
        text-transform: uppercase;
      }
      .btl-debrief-loc {
        margin-top: 0.2rem;
        font-size: 0.78rem;
        letter-spacing: 0.16em;
        color: #7c8b86;
      }
      .btl-debrief-rule {
        border: 0;
        border-top: 1px solid #1d2421;
        margin: 1.15rem 0;
      }
      .btl-debrief-outcome {
        font-size: 0.88rem;
        letter-spacing: 0.18em;
        text-transform: uppercase;
        padding: 0.55rem 0.75rem;
        border-left: 2px solid #599c76;
        background: rgba(89, 156, 118, 0.06);
        color: #9dd4b5;
      }
      .btl-debrief-outcome.fatal {
        border-left-color: #b4463e;
        background: rgba(180, 70, 62, 0.08);
        color: #e08c84;
      }
      .btl-debrief-grid {
        display: grid;
        grid-template-columns: 210px 1fr;
        row-gap: 0.42rem;
        column-gap: 1.25rem;
        font-size: 0.80rem;
      }
      .btl-debrief-label {
        color: #6a7873;
        letter-spacing: 0.12em;
        text-transform: uppercase;
      }
      .btl-debrief-val {
        color: #d7dfdb;
        letter-spacing: 0.04em;
      }
      .btl-debrief-sec-hdr {
        font-size: 0.72rem;
        letter-spacing: 0.22em;
        color: #6b7a75;
        text-transform: uppercase;
        margin-bottom: 0.55rem;
      }
      .btl-debrief-buddies {
        display: flex;
        flex-direction: column;
        gap: 0.42rem;
        font-size: 0.79rem;
      }
      .btl-buddy-row {
        display: grid;
        grid-template-columns: 112px 92px 1fr;
        column-gap: 0.85rem;
        align-items: baseline;
      }
      .btl-buddy-name {
        color: #dde5e1;
        letter-spacing: 0.14em;
        text-transform: uppercase;
      }
      .btl-buddy-tag {
        font-size: 0.72rem;
        letter-spacing: 0.14em;
        text-transform: uppercase;
      }
      .btl-buddy-tag.lost { color: #cc665e; }
      .btl-buddy-tag.surfaced { color: #7ac097; }
      .btl-buddy-tag.unknown { color: #a69c78; }
      .btl-buddy-detail {
        color: #8f9d98;
      }
      .btl-debrief-history {
        font-size: 0.76rem;
        color: #82908b;
        line-height: 1.62;
      }
      .btl-debrief-footer {
        margin-top: 1.25rem;
        display: flex;
        justify-content: space-between;
        align-items: center;
        font-size: 0.72rem;
        letter-spacing: 0.16em;
        color: #5e6c67;
      }
      .btl-debrief-btn {
        background: transparent;
        border: 1px solid #2e3834;
        color: #c2cbc7;
        font-family: inherit;
        font-size: 0.72rem;
        letter-spacing: 0.18em;
        text-transform: uppercase;
        padding: 0.45rem 0.9rem;
        cursor: pointer;
      }
      .btl-debrief-btn:hover {
        border-color: #62756e;
        color: #edf3f0;
      }
    `;
    document.head.appendChild(this.styleEl);

    this.rootEl = document.createElement('div');
    this.rootEl.id = 'btl-clinical-debrief';
    this.rootEl.setAttribute('role', 'dialog');
    this.rootEl.setAttribute('aria-modal', 'true');
    this.rootEl.setAttribute('aria-label', 'Dive Telemetry Debrief');
    document.body.appendChild(this.rootEl);

    this.boundKeyDown = (e: KeyboardEvent) => {
      if (!this.visible) return;
      if (e.code === 'KeyR' && !e.repeat) {
        e.preventDefault();
        this.triggerRestart();
      }
    };
    window.addEventListener('keydown', this.boundKeyDown);
  }

  public isVisible(): boolean {
    return this.visible;
  }

  public show(data: ClinicalDebriefData): void {
    this.visible = true;

    // Exit pointer lock cleanly so cursor is available on debrief screen
    if (document.pointerLockElement && document.exitPointerLock) {
      try {
        document.exitPointerLock();
      } catch {
        // Ignore in headless environments
      }
    }

    const gasUsed = Math.max(0, Math.round(data.gasUsedPsi));
    const gasRem = Math.max(0, Math.round(data.gasRemainingPsi));
    const maxPsi = Math.max(1, Math.round(data.maxPsi));
    const gasPct = Math.round((gasUsed / maxPsi) * 100);

    const buddiesHtml = data.buddies
      .map((b) => {
        const tagClass =
          b.status === 'LOST'
            ? 'lost'
            : b.status === 'SURFACED'
              ? 'surfaced'
              : 'unknown';
        return `
          <div class="btl-buddy-row">
            <span class="btl-buddy-name">${escapeHtml(b.name)}</span>
            <span class="btl-buddy-tag ${tagClass}">[${escapeHtml(b.status)}]</span>
            <span class="btl-buddy-detail">${escapeHtml(b.detail)}</span>
          </div>
        `;
      })
      .join('');

    this.rootEl.innerHTML = `
      <div class="btl-debrief-sheet">
        <div class="btl-debrief-kicker">BELOW THE LINE // POST-DIVE INCIDENT LOG // ${escapeHtml(data.levelCode)}</div>
        <div class="btl-debrief-title">${escapeHtml(data.levelTitle)}</div>
        <div class="btl-debrief-loc">${escapeHtml(data.locationLine)}</div>

        <hr class="btl-debrief-rule" />

        <div class="btl-debrief-outcome ${data.survived ? '' : 'fatal'}">
          OUTCOME: ${escapeHtml(data.outcomeHeadline)}
        </div>

        <hr class="btl-debrief-rule" />

        <div class="btl-debrief-sec-hdr">DIVE TELEMETRY</div>
        <div class="btl-debrief-grid">
          <div class="btl-debrief-label">DIVE TIME</div>
          <div class="btl-debrief-val">${formatDuration(data.diveTimeSec)}</div>

          <div class="btl-debrief-label">MAX DEPTH</div>
          <div class="btl-debrief-val">${formatFeetMeters(data.maxDepthFt)}</div>

          <div class="btl-debrief-label">BREATHING GAS</div>
          <div class="btl-debrief-val">${escapeHtml(data.gasMixLabel)}</div>

          <div class="btl-debrief-label">GAS CONSUMED</div>
          <div class="btl-debrief-val">${gasUsed.toLocaleString()} PSI USED (${gasPct}%) &nbsp;/&nbsp; ${gasRem.toLocaleString()} PSI REMAINING</div>

          <div class="btl-debrief-label">${data.survived ? 'INCIDENT NOTES' : 'CAUSE OF DEATH'}</div>
          <div class="btl-debrief-val">${escapeHtml(data.causeOrNotes)}</div>
        </div>

        <hr class="btl-debrief-rule" />

        <div class="btl-debrief-sec-hdr">DIVE TEAM STATUS</div>
        <div class="btl-debrief-buddies">
          ${buddiesHtml}
        </div>

        <hr class="btl-debrief-rule" />

        <div class="btl-debrief-sec-hdr">HISTORICAL RECORD</div>
        <div class="btl-debrief-history">${escapeHtml(data.historicalNote)}</div>

        <div class="btl-debrief-footer">
          <span>LOG CLOSED — ZERO SURFACE TELEMETRY</span>
          <button type="button" class="btl-debrief-btn" id="btl-debrief-restart">[ R ] RESTART DIVE</button>
        </div>
      </div>
    `;

    const restartBtn = this.rootEl.querySelector('#btl-debrief-restart');
    restartBtn?.addEventListener('click', () => this.triggerRestart());

    this.rootEl.classList.add('visible');
  }

  public hide(): void {
    this.visible = false;
    this.rootEl.classList.remove('visible');
  }

  private triggerRestart(): void {
    if (this.onRestartCb) {
      this.onRestartCb();
    } else {
      window.location.reload();
    }
  }

  public dispose(): void {
    window.removeEventListener('keydown', this.boundKeyDown);
    this.rootEl.remove();
    this.styleEl.remove();
  }
}
