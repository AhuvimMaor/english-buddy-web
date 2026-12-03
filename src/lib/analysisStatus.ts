import { AnalysisStatus } from '@/types';

export function analysisStatusLabel(status: AnalysisStatus | null | undefined): string {
  if (status === 'complete') return 'Report ready';
  if (status === 'failed') return 'Failed';
  return 'Processing...';
}

/** Failed or still-pending analysis can be started again with POST /api/analyze. In-flight work cannot. */
export function isAnalysisRetryable(status: AnalysisStatus | null | undefined): boolean {
  return status === 'failed' || status === 'pending';
}

export function isAnalysisComplete(status: AnalysisStatus | null | undefined): boolean {
  return status === 'complete';
}

/** Auto-start POST /api/analyze only when hang-up navigates with start=1. History open must not. */
export function shouldAutoStartAnalysis(startParam: string | null | undefined): boolean {
  return startParam === '1';
}
