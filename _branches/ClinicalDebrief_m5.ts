export interface ClinicalDebriefData {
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

/**
 * Minimalist black-screen monospace clinical telemetry debrief shown ONLY after
 * surviving Level 3 decompression clearance or upon fatality (zero gameplay HUD).
 */
export class ClinicalDebrief {
  private readonly overlay: HTMLDivElement;
  public visible = false;

  constructor() {
    this.overlay = document.createElement('div');
    this.overlay.id = 'btl-clinical-debrief';
    this.overlay.style.cssText = [
      'position:fixed',
      'inset:0',
      'display:none',
      'flex-direction:column',
      'align-items:center',
      'justify-content:center',
      'background:#000000',
      'color:#cfd6d2',
      'font-family:ui-monospace,"SFMono-Regular",Menlo,Monaco,Consolas,monospace',
      'padding:2rem',
      'z-index:30',
      'letter-spacing:0.06em',
    ].join(';');
    document.body.appendChild(this.overlay);
  }

  public show(data: ClinicalDebriefData): void {
    this.visible = true;
    if (document.pointerLockElement && document.exitPointerLock) {
      try {
        document.exitPointerLock();
      } catch {
        // Ignore pointer lock exit errors in headless environments
      }
    }

    const accent = data.survived ? '#6be09a' : '#e05248';
    const mins = Math.floor(data.decoHeldSec / 60);
    const secs = Math.floor(data.decoHeldSec % 60);
    const decoStr = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;

    this.overlay.innerHTML = `
      <div style="max-width:680px;width:100%;border:1px solid #262e2b;padding:2rem 2.25rem;background:#050706;">
        <div style="font-size:0.75rem;color:#6e7e77;letter-spacing:0.22em;margin-bottom:0.5rem;">
          DIVE TELEMETRY DEBRIEF // BELOW THE LINE
        </div>
        <div style="font-size:1.3rem;color:#e6ece8;letter-spacing:0.14em;margin-bottom:0.25rem;">
          ${escapeHtml(data.incidentTitle)}
        </div>
        <div style="font-size:0.82rem;color:#7f9189;margin-bottom:1.4rem;">
          ${escapeHtml(data.dateLocation)}
        </div>
        <div style="padding:0.65rem 0.9rem;border-left:3px solid ${accent};background:#0b100e;color:${accent};font-size:0.92rem;font-weight:700;letter-spacing:0.12em;margin-bottom:1.4rem;">
          ${escapeHtml(data.outcomeLine)}${data.causeOfDeath ? ` — ${escapeHtml(data.causeOfDeath.toUpperCase())}` : ''}
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:0.65rem 1.5rem;font-size:0.82rem;border-top:1px solid #1b2220;border-bottom:1px solid #1b2220;padding:1rem 0;margin-bottom:1.3rem;">
          <div><span style="color:#6d7d76;">MAX DEPTH:</span> ${Math.round(data.maxDepthFt)} FT</div>
          <div><span style="color:#6d7d76;">FINAL GAS:</span> ${Math.round(data.finalPsi)} PSI</div>
          <div><span style="color:#6d7d76;">GAS SWITCHES:</span> ${escapeHtml(data.gasSwitchesSummary)}</div>
          <div><span style="color:#6d7d76;">PEAK HPNS:</span> ${Math.round(data.peakHpnsPct)}%</div>
          <div><span style="color:#6d7d76;">450 FT STAGE:</span> ${escapeHtml(data.freeFlowStatus)}</div>
          <div><span style="color:#6d7d76;">DECO HELD:</span> ${decoStr}</div>
        </div>
        <div style="font-size:0.78rem;line-height:1.6;color:#93a29b;margin-bottom:1.6rem;">
          ${escapeHtml(data.clinicalNote)}
        </div>
        <div style="display:flex;gap:1rem;justify-content:flex-end;">
          <button id="btl-debrief-replay" type="button" style="background:transparent;border:1px solid #485952;color:#dce4e0;padding:0.55rem 1.2rem;font-family:inherit;font-size:0.78rem;letter-spacing:0.18em;cursor:pointer;">
            REPLAY DIVE
          </button>
        </div>
      </div>
    `;

    this.overlay.style.display = 'flex';
    const replayBtn = this.overlay.querySelector('#btl-debrief-replay') as HTMLButtonElement | null;
    if (replayBtn) {
      replayBtn.addEventListener('click', () => {
        window.location.reload();
      });
    }
  }

  public hide(): void {
    this.visible = false;
    this.overlay.style.display = 'none';
  }

  public dispose(): void {
    this.overlay.remove();
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
