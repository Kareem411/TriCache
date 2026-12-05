export interface AdmissionCalibrationCell {
  reads: number;
  positiveReads: number;
  measuredPeakEntries: number;
  measuredPeakPackedBytes: number;
  capacityBytes: number;
  maxEntries: number;
  oversize: number;
  otherRejected: number;
  counts: { comparisons: number; byteOverflowCalls: number };
}

export function checkAdmissionCalibrationCell(cell: AdmissionCalibrationCell, measuredRows: number, setOperations: number) {
  return {
    readCoverage: cell.reads >= 1000 && cell.positiveReads >= 500,
    writeShare: measuredRows > 0 && setOperations >= 0.30 * measuredRows,
    entryPressure: cell.measuredPeakEntries === cell.maxEntries,
    byteHeadroom: cell.measuredPeakPackedBytes < 0.90 * cell.capacityBytes && cell.counts.byteOverflowCalls === 0,
    gateExercised: cell.counts.comparisons >= 1000,
    acceptedSizes: cell.oversize === 0 && cell.otherRejected === 0,
  };
}

export function selectAdmissionCalibrationCluster<T extends { cluster: string; eligible: boolean }>(trials: readonly T[]) {
  return trials.find(trial => trial.eligible)?.cluster ?? null;
}
