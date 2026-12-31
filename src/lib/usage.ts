export interface Usage {
  model: string;
  service_id: string;
  requests: number;
  input: number;
  output: number;
  missing: number;
}

export interface LocalData {
  current_service: string;
  files: number;
  notes: number;
  cache: number;
  temporary: number;
  usage: Usage[];
}

export function estimateCost(row: Pick<Usage, "input" | "output">, inputRate: string, outputRate: string) {
  if (![inputRate, outputRate].every(r => r.trim() && Number.isFinite(+r) && +r >= 0)) return null;
  const cost = (row.input * +inputRate + row.output * +outputRate) / 1_000_000;
  return Number.isFinite(cost) ? cost : null;
}
