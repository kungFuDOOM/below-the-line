export type JiudanEndingBranch = 'none' | 'A' | 'B';

export interface JiudanDebriefData {
  branch: 'A' | 'B';
  maxDepthFt: number;
  diveDurationSec: number;
  remainingPsi: number;
  gasMixName: string;
  dcsViolationRecorded: boolean;
}

function formatDuration(totalSeconds: number): string {
  const clamped = Math.max(0, Math.round(totalSeconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * Clinical post-level incident report overlay for Level 2 (Jiudan North).
 * Strictly zero DOM HUD during gameplay — mounted and shown ONLY after the level ends.
 */
export class JiudanEnding {
  private container: HTMLDivElement | null = null;
  public isVisible = false;
  public branch: JiudanEndingBranch = 'none';

  public showDebrief(data: JiudanDebriefData, onReplay?: () => void): void {
    this.branch = data.branch;
    this.isVisible = true;

    if (document.pointerLockElement && document.exitPointerLock) {
      try {
        document.exitPointerLock();
      } catch {
        // Ignore in headless environments
      }
    }

    if (!this.container) {
      this.container = document.createElement('div');
      this.container.id = 'jiudan-debrief-overlay';
      this.container.style.cssText = [
        'position:fixed',
        'inset:0',
        'z-index:30',
        'background:#000000',
        'color:#cfd4cf',
        'display:flex',
        'align-items:center',
        'justify-content:center',
        'padding:36px 48px',
        'font-family:ui-monospace,"SFMono-Regular",Menlo,Monaco,Consolas,monospace',
        'line-height:1.55',
        'overflow:hidden',
      ].join(';');
      document.body.appendChild(this.container);
    }

    const isBranchB = data.branch === 'B';
    const maxDepthFt = Math.max(538, Math.round(data.maxDepthFt));
    const maxDepthM = (maxDepthFt / 3.28084).toFixed(1);
    // Authentic dive log timeline (~42 min baseline technical dive + live session)
    const loggedDuration = formatDuration(41 * 60 + 14 + data.diveDurationSec);

    const statusLine = isBranchB
      ? 'OUTCOME: SURVIVED (SEVERE DCS) — PARTNER FATALITY (TAO)'
      : 'OUTCOME: DOUBLE FATALITY — LOST GUIDELINE / OUT OF AIR';

    const statusColor = isBranchB ? '#c79c52' : '#c44a3f';

    const sequenceSummary = isBranchB
      ? 'Following permanent line parting near 525 ft (160.0 m) in 2.0 m rain-runoff visibility, diver relocated severed line via tactile wall search and encountered partner Tao beneath the 393 ft (119.8 m) overhang executing an Out-of-Air throat-light signal. Diver initiated one-handed long-hose air-share tow (2.0x gas consumption). At 296 ft (90.2 m) — 50 ft shy of staged gas — Tao suffered hypercapnia-induced loss of consciousness, slipped free, and drifted upward unassisted. Diver reached the 246 ft (75.0 m) staged cylinder on final reserve, aborted vertical search after two 1-second micro-blackouts, and completed an emergency ceiling-violating ascent to the 187 ft (57.0 m) support diver.'
      : 'Following permanent line parting near 525 ft (160.0 m) and one-handed long-hose tow from 393 ft (119.8 m), partner Tao suffered hypercapnia-induced loss of consciousness at 296 ft (90.2 m) and drifted upward out of visual contact. Primary diver released the permanent guide line to pursue upward without switching to the 246 ft (75.0 m) staged depot. Shared cylinder reached 0 PSI within 40 seconds, resulting in hypoxic blackout and loss of both divers.';

    this.container.innerHTML = `
      <div style="width:100%;max-width:860px;border-top:1px solid #2a312d;border-bottom:1px solid #2a312d;padding:28px 0;">
        <div style="display:flex;justify-content:space-between;align-items:baseline;gap:16px;margin-bottom:6px;">
          <div style="font-size:12px;letter-spacing:0.22em;color:#7a857e;">INCIDENT DEBRIEF // CASE FILE JDN-2014-04</div>
          <div style="font-size:12px;letter-spacing:0.16em;color:#68736c;">GUANGXI, CHINA — APRIL 2014</div>
        </div>
        <h2 style="font-family:Georgia,'Times New Roman',serif;font-weight:400;font-size:26px;letter-spacing:0.06em;color:#e6eae6;margin:4px 0 8px 0;">
          JIUDAN NORTH KARST SYSTEM — TELEMETRY &amp; RECOVERY REPORT
        </h2>
        <div style="font-size:13px;letter-spacing:0.14em;color:${statusColor};margin-bottom:20px;">
          ${statusLine}
        </div>

        <div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px 24px;padding:16px 0;border-top:1px solid #1e2420;border-bottom:1px solid #1e2420;margin-bottom:20px;font-size:12px;">
          <div>
            <div style="color:#6c7770;letter-spacing:0.12em;">MAX DEPTH REACHED</div>
            <div style="color:#dfe4df;font-size:15px;margin-top:2px;">${maxDepthFt} FT (${maxDepthM} M)</div>
          </div>
          <div>
            <div style="color:#6c7770;letter-spacing:0.12em;">LINE SEVERED / OVERHANG</div>
            <div style="color:#dfe4df;font-size:15px;margin-top:2px;">525 FT / 393 FT</div>
          </div>
          <div>
            <div style="color:#6c7770;letter-spacing:0.12em;">SEPARATION DEPTH</div>
            <div style="color:#dfe4df;font-size:15px;margin-top:2px;">296 FT (90.2 M)</div>
          </div>
          <div>
            <div style="color:#6c7770;letter-spacing:0.12em;">LOGGED DIVE TIME</div>
            <div style="color:#dfe4df;font-size:15px;margin-top:2px;">${loggedDuration} (VIS: 2.0 M)</div>
          </div>
          <div>
            <div style="color:#6c7770;letter-spacing:0.12em;">GAS / TERMINATION PSI</div>
            <div style="color:#dfe4df;font-size:15px;margin-top:2px;">${data.gasMixName} — ${Math.round(data.remainingPsi)} PSI</div>
          </div>
          <div>
            <div style="color:#6c7770;letter-spacing:0.12em;">CAUSE (TAO)</div>
            <div style="color:#d96256;font-size:15px;margin-top:2px;">HYPERCAPNIA (CO₂)</div>
          </div>
        </div>

        <p style="font-family:Georgia,'Times New Roman',serif;font-size:14.5px;line-height:1.68;color:#b8bfb9;margin:0 0 18px 0;">
          ${sequenceSummary}
        </p>

        <div style="border-left:2px solid #8a4a42;padding:10px 0 10px 16px;margin-bottom:22px;background:rgba(138,74,66,0.06);">
          <div style="font-size:11px;letter-spacing:0.18em;color:#b8766d;margin-bottom:4px;">
            POST-RECOVERY EQUIPMENT INSPECTION — CRITICAL FINDING
          </div>
          <p style="font-family:Georgia,'Times New Roman',serif;font-size:14.5px;line-height:1.62;color:#e2e6e1;margin:0;">
            Recovery examination of Tao&rsquo;s harness confirmed his second cylinder remained pressurized with
            <span style="font-family:ui-monospace,monospace;color:#f0c678;">1,450 PSI (100 BAR)</span> of breathable gas.
            In the cognitive fog of acute hypercapnia and rain-runoff blindness, he never switched to his own reserve regulator.
          </p>
        </div>

        <div style="display:flex;justify-content:space-between;align-items:center;font-size:11.5px;letter-spacing:0.16em;color:#68736c;">
          <div>DECOMPRESSION STATUS: ${data.dcsViolationRecorded ? 'CEILING VIOLATION — RECOMPRESSION REQUIRED' : 'NON-RECOVERABLE'}</div>
          <button id="jiudan-debrief-replay" type="button" style="background:none;border:1px solid #39433d;color:#aeb6b0;padding:6px 14px;font:inherit;letter-spacing:0.16em;cursor:pointer;">
            [ REPLAY DIVE ]
          </button>
        </div>
      </div>
    `;

    this.container.style.display = 'flex';
    const replayBtn = this.container.querySelector('#jiudan-debrief-replay');
    if (replayBtn && onReplay) {
      replayBtn.addEventListener('click', () => {
        this.hideDebrief();
        onReplay();
      });
    }
  }

  public hideDebrief(): void {
    this.isVisible = false;
    if (this.container) {
      this.container.style.display = 'none';
    }
  }

  public dispose(): void {
    if (this.container && this.container.parentElement) {
      this.container.parentElement.removeChild(this.container);
    }
    this.container = null;
    this.isVisible = false;
  }
}
