import { ClinicalDebrief } from '../ui/ClinicalDebrief';

export type JiudanEndingBranch = 'none' | 'A' | 'B';

export interface JiudanDebriefData {
  branch: 'A' | 'B';
  maxDepthFt: number;
  diveDurationSec: number;
  remainingPsi: number;
  gasMixName: string;
  dcsViolationRecorded: boolean;
}

/**
 * Clinical post-level incident report controller for Level 2 (Jiudan North).
 * Delegates rendering to the unified ClinicalDebrief UI (strictly zero DOM HUD during gameplay).
 */
export class JiudanEnding {
  private debrief: ClinicalDebrief | null = null;
  public isVisible = false;
  public branch: JiudanEndingBranch = 'none';

  public showDebrief(data: JiudanDebriefData, onReplay?: () => void): void {
    this.branch = data.branch;
    this.isVisible = true;

    if (!this.debrief) {
      this.debrief = new ClinicalDebrief();
    }
    this.debrief.setOnRestart(
      onReplay
        ? () => {
            this.hideDebrief();
            onReplay();
          }
        : null
    );
    this.debrief.show({
      kind: 'level2',
      branch: data.branch,
      maxDepthFt: data.maxDepthFt,
      diveDurationSec: data.diveDurationSec,
      remainingPsi: data.remainingPsi,
      gasMixName: data.gasMixName,
      dcsViolationRecorded: data.dcsViolationRecorded,
    });
  }

  public hideDebrief(): void {
    this.isVisible = false;
    this.debrief?.hide();
  }

  public dispose(): void {
    this.debrief?.dispose();
    this.debrief = null;
    this.isVisible = false;
  }
}
