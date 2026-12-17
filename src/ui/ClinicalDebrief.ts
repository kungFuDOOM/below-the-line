export interface BuddyDebriefEntry {
  name: string;
  status: 'SURFACED' | 'LOST' | 'UNKNOWN';
  detail: string;
}

export interface Level1DebriefData {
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

export interface Level2DebriefData {
  kind: 'level2';
  branch: 'A' | 'B';
  maxDepthFt: number;
  diveDurationSec: number;
  remainingPsi: number;
  gasMixName: string;
  dcsViolationRecorded: boolean;
}

export interface Level3DebriefData {
  incidentTitle: string;
  dateLocation: string;
  survived: boolean;
  outcomeLine: string;
  causeOfDeath?: string;
  maxDepthFt: number;
  finalPsi: number;
  gasSwitchesSummary: string;
  peakHpnsPct: number;
  freeFlowStatus: string;
  decoHeldSec: number;
  clinicalNote: string;
}

export type ClinicalDebriefData =
  | Level1DebriefData
  | Level2DebriefData
  | Level3DebriefData;

function isLevel2Data(data: ClinicalDebriefData): data is Level2DebriefData {
  return 'kind' in data && data.kind === 'level2';
}

function isLevel3Data(data: ClinicalDebriefData): data is Level3DebriefData {
  return 'incidentTitle' in data;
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

const DEBRIEF_STYLE_ID = 'btl-clinical-debrief-styles';

function ensureDebriefStyles(): void {
  if (document.getElementById(DEBRIEF_STYLE_ID)) return;
  const styleEl = document.createElement('style');
  styleEl.id = DEBRIEF_STYLE_ID;
  styleEl.textContent = `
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
      padding: max(1.25rem, env(safe-area-inset-top))
        max(1.25rem, env(safe-area-inset-right))
        max(1.25rem, env(safe-area-inset-bottom))
        max(1.25rem, env(safe-area-inset-left));
      overflow-y: auto;
      touch-action: pan-y;
    }
    #btl-clinical-debrief.visible {
      display: flex;
    }
    .btl-debrief-sheet {
      width: min(820px, 100%);
      border: 1px solid #222a27;
      background: #040605;
      padding: 2rem 2.25rem;
      line-height: 1.55;
    }
    .btl-debrief-toprow {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      gap: 1rem;
      flex-wrap: wrap;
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
      letter-spacing: 0.2em;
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
      font-size: 0.86rem;
      letter-spacing: 0.16em;
      text-transform: uppercase;
      padding: 0.6rem 0.85rem;
      border-left: 2px solid #599c76;
      background: rgba(89, 156, 118, 0.06);
      color: #9dd4b5;
    }
    .btl-debrief-outcome.warn {
      border-left-color: #c79c52;
      background: rgba(199, 156, 82, 0.07);
      color: #e2bf78;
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
    .btl-debrief-metrics {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 0.85rem 1.35rem;
      font-size: 0.76rem;
    }
    .btl-debrief-metrics-2 {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.65rem 1.5rem;
      font-size: 0.80rem;
    }
    .btl-metric-label {
      color: #6a7873;
      letter-spacing: 0.14em;
      text-transform: uppercase;
      font-size: 0.69rem;
    }
    .btl-metric-val {
      color: #dfe6e2;
      font-size: 0.90rem;
      margin-top: 0.18rem;
      letter-spacing: 0.04em;
    }
    .btl-metric-val.danger {
      color: #d96256;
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
      grid-template-columns: 112px 96px 1fr;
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
      font-size: 0.78rem;
      color: #8f9e98;
      line-height: 1.66;
    }
    .btl-debrief-callout {
      border-left: 2px solid #8a4a42;
      padding: 0.7rem 0 0.7rem 1rem;
      background: rgba(138, 74, 66, 0.06);
      margin-top: 1rem;
    }
    .btl-debrief-callout-hdr {
      font-size: 0.69rem;
      letter-spacing: 0.18em;
      color: #c27d74;
      text-transform: uppercase;
      margin-bottom: 0.3rem;
    }
    .btl-debrief-callout-body {
      font-size: 0.80rem;
      line-height: 1.62;
      color: #e2e6e1;
    }
    .btl-debrief-highlight {
      color: #f0c678;
    }
    .btl-debrief-footer {
      margin-top: 1.35rem;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 1rem;
      flex-wrap: wrap;
      font-size: 0.72rem;
      letter-spacing: 0.16em;
      color: #5e6c67;
    }
    .btl-debrief-actions {
      display: flex;
      gap: 0.65rem;
      flex-wrap: wrap;
    }
    .btl-debrief-btn {
      background: transparent;
      border: 1px solid #2e3834;
      color: #c2cbc7;
      font-family: inherit;
      font-size: 0.72rem;
      letter-spacing: 0.18em;
      text-transform: uppercase;
      padding: 0.48rem 0.95rem;
      cursor: pointer;
    }
    .btl-debrief-btn:hover {
      border-color: #6a7f77;
      color: #edf3f0;
    }
    @media (max-width: 640px) {
      .btl-debrief-sheet { padding: 1.25rem; }
      .btl-debrief-grid { grid-template-columns: 1fr; }
      .btl-debrief-metrics, .btl-debrief-metrics-2 { grid-template-columns: 1fr; }
      .btl-buddy-row { grid-template-columns: 1fr; row-gap: 0.15rem; }
    }
  `;
  document.head.appendChild(styleEl);
}

/**
 * Unified minimalist black-screen monospace clinical telemetry debrief overlay
 * for all three levels of BELOW THE LINE (The Shaft, Jiudan North, Cenote Zacatón).
 * Strictly zero floating DOM HUD during gameplay — shown ONLY after surfacing or fatality.
 */
export class ClinicalDebrief {
  private readonly rootEl: HTMLDivElement;
  public visible = false;
  private readonly boundKeyDown: (e: KeyboardEvent) => void;
  private onRestartCb: (() => void) | null = null;

  constructor(onRestart?: () => void) {
    this.onRestartCb = onRestart ?? null;
    ensureDebriefStyles();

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

  public setOnRestart(cb: (() => void) | null): void {
    this.onRestartCb = cb;
  }

  public show(data: ClinicalDebriefData): void {
    this.visible = true;
    document.body.classList.add('btl-debrief-open');

    if (document.pointerLockElement && document.exitPointerLock) {
      try {
        document.exitPointerLock();
      } catch {
        // Ignore in headless environments
      }
    }

    if (isLevel2Data(data)) {
      this.rootEl.innerHTML = this.renderLevel2(data);
    } else if (isLevel3Data(data)) {
      this.rootEl.innerHTML = this.renderLevel3(data);
    } else {
      this.rootEl.innerHTML = this.renderLevel1(data);
    }

    const restartBtn = this.rootEl.querySelector('#btl-debrief-restart');
    restartBtn?.addEventListener('click', () => this.triggerRestart());

    const selectBtn = this.rootEl.querySelector('#btl-debrief-select');
    selectBtn?.addEventListener('click', () => {
      window.location.href = window.location.pathname;
    });

    this.rootEl.classList.add('visible');
  }

  private renderLevel1(data: Level1DebriefData): string {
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

    return `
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
          <div class="btl-debrief-actions">
            <button type="button" class="btl-debrief-btn" id="btl-debrief-select">DIVE SELECT</button>
            <button type="button" class="btl-debrief-btn" id="btl-debrief-restart">[ R ] RESTART DIVE</button>
          </div>
        </div>
      </div>
    `;
  }

  private renderLevel2(data: Level2DebriefData): string {
    const isBranchB = data.branch === 'B';
    const maxDepthFt = Math.max(538, Math.round(data.maxDepthFt));
    const loggedDuration = formatDuration(41 * 60 + 14 + data.diveDurationSec);

    const statusLine = isBranchB
      ? 'OUTCOME: SURVIVED (SEVERE DCS) — PARTNER FATALITY (TAO)'
      : 'OUTCOME: DOUBLE FATALITY — LOST GUIDELINE / OUT OF AIR';

    const sequenceSummary = isBranchB
      ? 'Following permanent line parting near 525 ft (160.0 m) in 2.0 m rain-runoff visibility, diver relocated severed line via tactile wall search and encountered partner Tao beneath the 393 ft (119.8 m) overhang executing an Out-of-Air throat-light signal. Diver initiated one-handed long-hose air-share tow (2.0x gas consumption). At 296 ft (90.2 m) — 50 ft shy of staged gas — Tao suffered hypercapnia-induced loss of consciousness, slipped free, and drifted upward unassisted. Diver reached the 246 ft (75.0 m) staged cylinder on final reserve, aborted vertical search after two 1-second micro-blackouts, and completed an emergency ceiling-violating ascent to the 187 ft (57.0 m) support diver.'
      : 'Following permanent line parting near 525 ft (160.0 m) and one-handed long-hose tow from 393 ft (119.8 m), partner Tao suffered hypercapnia-induced loss of consciousness at 296 ft (90.2 m) and drifted upward out of visual contact. Primary diver released the permanent guide line to pursue upward without switching to the 246 ft (75.0 m) staged depot. Shared cylinder reached 0 PSI within 40 seconds, resulting in hypoxic blackout and loss of both divers.';

    const decoStatus = data.dcsViolationRecorded
      ? 'CEILING VIOLATION — RECOMPRESSION REQUIRED'
      : 'NON-RECOVERABLE';

    return `
      <div class="btl-debrief-sheet">
        <div class="btl-debrief-toprow">
          <div class="btl-debrief-kicker">BELOW THE LINE // CASE FILE JDN-2014-04</div>
          <div class="btl-debrief-kicker">GUANGXI, CHINA — APRIL 2014</div>
        </div>
        <div class="btl-debrief-title">JIUDAN NORTH KARST SYSTEM — TELEMETRY &amp; RECOVERY REPORT</div>

        <hr class="btl-debrief-rule" />

        <div class="btl-debrief-outcome ${isBranchB ? 'warn' : 'fatal'}">
          ${statusLine}
        </div>

        <hr class="btl-debrief-rule" />

        <div class="btl-debrief-sec-hdr">DIVE TELEMETRY</div>
        <div class="btl-debrief-metrics">
          <div>
            <div class="btl-metric-label">MAX DEPTH REACHED</div>
            <div class="btl-metric-val">${formatFeetMeters(maxDepthFt)}</div>
          </div>
          <div>
            <div class="btl-metric-label">LINE SEVERED / OVERHANG</div>
            <div class="btl-metric-val">525 FT / 393 FT</div>
          </div>
          <div>
            <div class="btl-metric-label">SEPARATION DEPTH</div>
            <div class="btl-metric-val">296 FT (90.2 M)</div>
          </div>
          <div>
            <div class="btl-metric-label">LOGGED DIVE TIME</div>
            <div class="btl-metric-val">${loggedDuration} (VIS: 2.0 M)</div>
          </div>
          <div>
            <div class="btl-metric-label">GAS / TERMINATION PSI</div>
            <div class="btl-metric-val">${escapeHtml(data.gasMixName)} — ${Math.round(data.remainingPsi)} PSI</div>
          </div>
          <div>
            <div class="btl-metric-label">CAUSE (TAO)</div>
            <div class="btl-metric-val danger">HYPERCAPNIA (CO₂)</div>
          </div>
        </div>

        <hr class="btl-debrief-rule" />

        <div class="btl-debrief-sec-hdr">INCIDENT SEQUENCE</div>
        <div class="btl-debrief-history">${escapeHtml(sequenceSummary)}</div>

        <div class="btl-debrief-callout">
          <div class="btl-debrief-callout-hdr">POST-RECOVERY EQUIPMENT INSPECTION — CRITICAL FINDING</div>
          <div class="btl-debrief-callout-body">
            Recovery examination of Tao&rsquo;s harness confirmed his second cylinder remained pressurized with
            <span class="btl-debrief-highlight">1,450 PSI (100 BAR)</span> of breathable gas.
            In the cognitive fog of acute hypercapnia and rain-runoff blindness, he never switched to his own reserve regulator.
          </div>
        </div>

        <div class="btl-debrief-footer">
          <span>DECOMPRESSION STATUS: ${decoStatus}</span>
          <div class="btl-debrief-actions">
            <button type="button" class="btl-debrief-btn" id="btl-debrief-select">DIVE SELECT</button>
            <button type="button" class="btl-debrief-btn" id="btl-debrief-restart">[ R ] RESTART DIVE</button>
          </div>
        </div>
      </div>
    `;
  }

  private renderLevel3(data: Level3DebriefData): string {
    const decoStr = formatDuration(data.decoHeldSec);
    const outcomeText = data.causeOfDeath
      ? `${data.outcomeLine} — ${data.causeOfDeath.toUpperCase()}`
      : data.outcomeLine;

    return `
      <div class="btl-debrief-sheet">
        <div class="btl-debrief-kicker">BELOW THE LINE // POST-DIVE TELEMETRY LOG // LEVEL 3</div>
        <div class="btl-debrief-title">${escapeHtml(data.incidentTitle)}</div>
        <div class="btl-debrief-loc">${escapeHtml(data.dateLocation)}</div>

        <hr class="btl-debrief-rule" />

        <div class="btl-debrief-outcome ${data.survived ? '' : 'fatal'}">
          OUTCOME: ${escapeHtml(outcomeText)}
        </div>

        <hr class="btl-debrief-rule" />

        <div class="btl-debrief-sec-hdr">DEPTH &amp; STAGE-TANK RECORD</div>
        <div class="btl-debrief-metrics-2">
          <div>
            <div class="btl-metric-label">MAX DEPTH</div>
            <div class="btl-metric-val">${formatFeetMeters(data.maxDepthFt)}</div>
          </div>
          <div>
            <div class="btl-metric-label">FINAL GAS</div>
            <div class="btl-metric-val">${Math.round(data.finalPsi).toLocaleString()} PSI</div>
          </div>
          <div>
            <div class="btl-metric-label">GAS SWITCHES</div>
            <div class="btl-metric-val">${escapeHtml(data.gasSwitchesSummary)}</div>
          </div>
          <div>
            <div class="btl-metric-label">PEAK HPNS</div>
            <div class="btl-metric-val">${Math.round(data.peakHpnsPct)}%</div>
          </div>
          <div>
            <div class="btl-metric-label">450 FT STAGE</div>
            <div class="btl-metric-val">${escapeHtml(data.freeFlowStatus)}</div>
          </div>
          <div>
            <div class="btl-metric-label">DECO HELD</div>
            <div class="btl-metric-val">${decoStr}</div>
          </div>
        </div>

        <hr class="btl-debrief-rule" />

        <div class="btl-debrief-sec-hdr">CLINICAL &amp; HISTORICAL RECORD</div>
        <div class="btl-debrief-history">${escapeHtml(data.clinicalNote)}</div>

        <div class="btl-debrief-footer">
          <span>LOG CLOSED — ZERO SURFACE TELEMETRY</span>
          <div class="btl-debrief-actions">
            <button type="button" class="btl-debrief-btn" id="btl-debrief-select">DIVE SELECT</button>
            <button type="button" class="btl-debrief-btn" id="btl-debrief-restart">[ R ] RESTART DIVE</button>
          </div>
        </div>
      </div>
    `;
  }

  public hide(): void {
    this.visible = false;
    this.rootEl.classList.remove('visible');
    document.body.classList.remove('btl-debrief-open');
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
    document.body.classList.remove('btl-debrief-open');
    this.rootEl.remove();
  }
}
