export const impactCategories = ['accuracy', 'efficiency', 'cost'] as const;
export type ImpactCategory = typeof impactCategories[number];

export const impactMetrics = [
  'misclassification_rate',
  'task_success_rate',
  'tool_calls',
  'retries',
  'duration',
  'tokens',
  'context_size',
] as const;
export type ImpactMetricName = typeof impactMetrics[number];

export const toolCallUnits = ['calls/task', 'calls/run'] as const;
export type ToolCallUnit = typeof toolCallUnits[number];

export const tokenUnits = ['tokens/task', 'tokens/run'] as const;
export type TokenUnit = typeof tokenUnits[number];

export const metricSpecs = {
  misclassification_rate: {
    category: 'accuracy',
    label: 'Misclassification rate',
    better: 'lower',
    units: ['ratio', '%'],
  },
  task_success_rate: {
    category: 'accuracy',
    label: 'Task success rate',
    better: 'higher',
    units: ['ratio', '%'],
  },
  tool_calls: {
    category: 'efficiency',
    label: 'Tool calls',
    better: 'lower',
    units: ['calls/task', 'calls/run'],
  },
  retries: {
    category: 'efficiency',
    label: 'Retries',
    better: 'lower',
    units: ['retries/task', 'retries/run'],
  },
  duration: {
    category: 'efficiency',
    label: 'Duration',
    better: 'lower',
    units: ['ms', 's'],
  },
  tokens: {
    category: 'cost',
    label: 'Token usage',
    better: 'lower',
    units: ['tokens/task', 'tokens/run'],
  },
  context_size: {
    category: 'cost',
    label: 'Context consumption',
    better: 'lower',
    units: ['tokens', 'chars', 'bytes'],
  },
} as const satisfies Record<
  ImpactMetricName,
  {
    category: ImpactCategory;
    label: string;
    better: 'lower' | 'higher';
    units: readonly string[];
  }
>;

export type ImpactUnit = typeof metricSpecs[ImpactMetricName]['units'][number];
export const allImpactUnits = Array.from(
  new Set(Object.values(metricSpecs).flatMap(spec => [...spec.units])),
) as ImpactUnit[];

export const IMPACT_MAX_TEXT = 200;
export const IMPACT_MAX_SCOPE = 120;
export const IMPACT_MAX_METRICS = 10;
export const IMPACT_MAX_VALUE = 1_000_000_000;
export const IMPACT_MAX_DECIMALS = 4;

export type ImpactMetricInput = {
  metric: ImpactMetricName;
  before: number;
  after: number;
  unit: ImpactUnit;
  denominator?: number;
  scope?: string;
  category?: ImpactCategory;
};

export type ImpactMetric = {
  category: ImpactCategory;
  metric: ImpactMetricName;
  before: number;
  after: number;
  unit: ImpactUnit;
  denominator?: number;
  scope?: string;
};

export type MeasuredImpactInput = {
  status: 'measured';
  condition: string;
  evidence: string;
  metrics: ImpactMetricInput[];
};

export type MeasuredImpact = {
  status: 'measured';
  condition: string;
  evidence: string;
  metrics: ImpactMetric[];
};

export type NotMeasuredImpact = {
  status: 'not_measured';
  reason: string;
};

export type ImpactInput = MeasuredImpactInput | NotMeasuredImpact;
export type Impact = MeasuredImpact | NotMeasuredImpact;

export type MetricTrend = 'improved' | 'unchanged' | 'regressed';
export type ReductionDirection = 'reduced' | 'unchanged' | 'increased';
export type ToolCallDirection = ReductionDirection;

export type UnitReductionSummary<Unit extends string = string> = {
  unit: Unit;
  reportCount: number;
  measurementCount: number;
  beforeTotal: number;
  afterTotal: number;
  netDelta: number;
  savedTotal: number;
  percentChange: number | null;
  direction: ReductionDirection;
  reducedMeasurements: number;
  unchangedMeasurements: number;
  increasedMeasurements: number;
};

export type ToolCallUnitSummary = UnitReductionSummary<ToolCallUnit>;
export type TokenUnitSummary = UnitReductionSummary<TokenUnit>;

export type ImpactSummary = {
  resolvedTotal: number;
  measuredToolCalls: number;
  measuredTokens: number;
  measuredOtherOnly: number;
  notMeasured: number;
  noChangeOnly: number;
  unrecorded: number;
  toolCallsByUnit: ToolCallUnitSummary[];
  tokensByUnit: TokenUnitSummary[];
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function cleanImpactText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string' || [...value].length > max || !value.isWellFormed() ||
      /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value)) return;
  const trimmed = value.trim();
  if (/[^\p{White_Space}\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\p{Cs}\p{Cn}]/u.test(trimmed)) return trimmed;
}

function isMetricName(value: unknown): value is ImpactMetricName {
  return typeof value === 'string' && Object.hasOwn(metricSpecs, value);
}

function normalizeNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > IMPACT_MAX_VALUE) return;
  const clean = Object.is(value, -0) ? 0 : value;
  if (clean !== Number(clean.toFixed(IMPACT_MAX_DECIMALS))) return;
  return clean;
}

export function roundMetric(value: number, places = IMPACT_MAX_DECIMALS): number {
  const factor = 10 ** places;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

const measuredKeys = new Set(['status', 'condition', 'evidence', 'metrics']);
const notMeasuredKeys = new Set(['status', 'reason']);

export function validateImpact(
  value: unknown,
  options: { allowCategory?: boolean } = {},
): Impact | undefined {
  if (!isObject(value)) return;
  const allowCategory = options.allowCategory ?? false;
  if (value.status === 'not_measured') {
    if (Object.keys(value).some(key => !notMeasuredKeys.has(key))) return;
    const reason = cleanImpactText(value.reason, IMPACT_MAX_TEXT);
    if (!reason) return;
    return { status: 'not_measured', reason };
  }
  if (value.status !== 'measured') return;
  if (Object.keys(value).some(key => !measuredKeys.has(key))) return;
  const condition = cleanImpactText(value.condition, IMPACT_MAX_TEXT);
  const evidence = cleanImpactText(value.evidence, IMPACT_MAX_TEXT);
  if (!condition || !evidence) return;
  if (!Array.isArray(value.metrics) || value.metrics.length < 1 || value.metrics.length > IMPACT_MAX_METRICS) return;

  const allowedMetricKeys = new Set(
    allowCategory
      ? ['category', 'metric', 'before', 'after', 'unit', 'denominator', 'scope']
      : ['metric', 'before', 'after', 'unit', 'denominator', 'scope'],
  );

  const metrics: ImpactMetric[] = [];
  const countsByMetric = new Map<ImpactMetricName, number>();

  for (const rawItem of value.metrics) {
    if (!isObject(rawItem)) return;
    if (Object.keys(rawItem).some(key => !allowedMetricKeys.has(key))) return;
    if (!isMetricName(rawItem.metric)) return;
    const spec = metricSpecs[rawItem.metric];
    if (Object.hasOwn(rawItem, 'category') && rawItem.category !== spec.category) return;

    if (typeof rawItem.unit !== 'string' || !(spec.units as readonly string[]).includes(rawItem.unit)) return;
    const unit = rawItem.unit as ImpactUnit;
    const before = normalizeNumber(rawItem.before);
    const after = normalizeNumber(rawItem.after);
    if (before === undefined || after === undefined) return;

    let denominator: number | undefined;
    if (unit === 'ratio') {
      const den = normalizeNumber(rawItem.denominator);
      if (den === undefined || !Number.isSafeInteger(den) || den < 1) return;
      if (!Number.isSafeInteger(before) || !Number.isSafeInteger(after) || before > den || after > den) return;
      denominator = den;
    } else {
      if (Object.hasOwn(rawItem, 'denominator') && rawItem.denominator !== undefined) return;
      if (unit === '%' && (before > 100 || after > 100)) return;
    }

    let scope: string | undefined;
    if (Object.hasOwn(rawItem, 'scope') && rawItem.scope !== undefined) {
      scope = cleanImpactText(rawItem.scope, IMPACT_MAX_SCOPE);
      if (!scope) return;
    }

    const entry: ImpactMetric = {
      category: spec.category,
      metric: rawItem.metric,
      before,
      after,
      unit,
      ...(denominator !== undefined ? { denominator } : {}),
      ...(scope !== undefined ? { scope } : {}),
    };
    metrics.push(entry);
    countsByMetric.set(entry.metric, (countsByMetric.get(entry.metric) ?? 0) + 1);
  }

  // Require distinct scopes whenever the same metric appears more than once.
  const seenScoped = new Set<string>();
  for (const item of metrics) {
    if ((countsByMetric.get(item.metric) ?? 0) > 1) {
      if (!item.scope) return;
      const key = `${item.metric}\0${item.scope.toLowerCase()}`;
      if (seenScoped.has(key)) return;
      seenScoped.add(key);
    }
  }

  return { status: 'measured', condition, evidence, metrics };
}

export function parseStoredImpact(raw: unknown): Impact | null {
  if (typeof raw !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return validateImpact(parsed, { allowCategory: true }) ?? null;
}

export function metricTrend(metric: Pick<ImpactMetric, 'metric' | 'before' | 'after'>): MetricTrend {
  if (metric.before === metric.after) return 'unchanged';
  const better = metricSpecs[metric.metric].better;
  if (better === 'higher') return metric.after > metric.before ? 'improved' : 'regressed';
  return metric.after < metric.before ? 'improved' : 'regressed';
}

type UnitAcc = {
  reportCount: number;
  measurementCount: number;
  beforeTotal: number;
  afterTotal: number;
  reducedMeasurements: number;
  unchangedMeasurements: number;
  increasedMeasurements: number;
};

function accumulateUnitMetrics<Unit extends string>(
  byUnit: Map<Unit, UnitAcc>,
  items: ReadonlyArray<ImpactMetric & { unit: Unit }>,
): void {
  const unitsInReport = new Set<Unit>();
  for (const item of items) {
    let acc = byUnit.get(item.unit);
    if (!acc) {
      acc = {
        reportCount: 0,
        measurementCount: 0,
        beforeTotal: 0,
        afterTotal: 0,
        reducedMeasurements: 0,
        unchangedMeasurements: 0,
        increasedMeasurements: 0,
      };
      byUnit.set(item.unit, acc);
    }
    if (!unitsInReport.has(item.unit)) {
      acc.reportCount += 1;
      unitsInReport.add(item.unit);
    }
    acc.measurementCount += 1;
    acc.beforeTotal = roundMetric(acc.beforeTotal + item.before);
    acc.afterTotal = roundMetric(acc.afterTotal + item.after);
    if (item.after < item.before) acc.reducedMeasurements += 1;
    else if (item.after > item.before) acc.increasedMeasurements += 1;
    else acc.unchangedMeasurements += 1;
  }
}

function finalizeUnitSummaries<Unit extends string>(
  units: readonly Unit[],
  byUnit: Map<Unit, UnitAcc>,
): UnitReductionSummary<Unit>[] {
  const result: UnitReductionSummary<Unit>[] = [];
  for (const unit of units) {
    const acc = byUnit.get(unit);
    if (!acc || acc.measurementCount === 0) continue;
    const netDelta = roundMetric(acc.afterTotal - acc.beforeTotal, IMPACT_MAX_DECIMALS);
    const savedTotal = roundMetric(acc.beforeTotal - acc.afterTotal, IMPACT_MAX_DECIMALS);
    // Keep 12 significant digits for small changes and avoid Infinity for extreme ratios.
    const rawPct = acc.beforeTotal > 0 ? (netDelta / acc.beforeTotal) * 100 : Number.NaN;
    const percentChange = Number.isFinite(rawPct)
      ? (rawPct === 0 ? 0 : Number(rawPct.toPrecision(12)))
      : null;
    const direction: ReductionDirection = netDelta < 0 ? 'reduced' : netDelta > 0 ? 'increased' : 'unchanged';
    result.push({
      unit,
      reportCount: acc.reportCount,
      measurementCount: acc.measurementCount,
      beforeTotal: acc.beforeTotal,
      afterTotal: acc.afterTotal,
      netDelta,
      savedTotal,
      percentChange,
      direction,
      reducedMeasurements: acc.reducedMeasurements,
      unchangedMeasurements: acc.unchangedMeasurements,
      increasedMeasurements: acc.increasedMeasurements,
    });
  }
  return result;
}

export function summarizeImpact(
  rows: ReadonlyArray<{ status: string; completion_outcome: string | null; impact: Impact | null }>,
): ImpactSummary {
  let resolvedTotal = 0;
  let measuredToolCalls = 0;
  let measuredTokens = 0;
  let measuredOtherOnly = 0;
  let notMeasured = 0;
  let noChangeOnly = 0;
  let unrecorded = 0;

  const toolCallsMap = new Map<ToolCallUnit, UnitAcc>();
  const tokensMap = new Map<TokenUnit, UnitAcc>();

  for (const row of rows) {
    if (row.status !== 'resolved') continue;
    resolvedTotal += 1;

    if (row.impact === null) {
      if (row.completion_outcome === 'no_change') noChangeOnly += 1;
      else unrecorded += 1;
      continue;
    }

    if (row.impact.status === 'not_measured') {
      notMeasured += 1;
      continue;
    }

    const toolMetrics = row.impact.metrics.filter(
      (item): item is ImpactMetric & { metric: 'tool_calls'; unit: ToolCallUnit } =>
        item.metric === 'tool_calls' && (toolCallUnits as readonly string[]).includes(item.unit),
    );
    const tokenMetrics = row.impact.metrics.filter(
      (item): item is ImpactMetric & { metric: 'tokens'; unit: TokenUnit } =>
        item.metric === 'tokens' && (tokenUnits as readonly string[]).includes(item.unit),
    );

    if (toolMetrics.length === 0 && tokenMetrics.length === 0) {
      measuredOtherOnly += 1;
      continue;
    }

    if (toolMetrics.length > 0) {
      measuredToolCalls += 1;
      accumulateUnitMetrics(toolCallsMap, toolMetrics);
    }
    if (tokenMetrics.length > 0) {
      measuredTokens += 1;
      accumulateUnitMetrics(tokensMap, tokenMetrics);
    }
  }

  return {
    resolvedTotal,
    measuredToolCalls,
    measuredTokens,
    measuredOtherOnly,
    notMeasured,
    noChangeOnly,
    unrecorded,
    toolCallsByUnit: finalizeUnitSummaries(toolCallUnits, toolCallsMap),
    tokensByUnit: finalizeUnitSummaries(tokenUnits, tokensMap),
  };
}
