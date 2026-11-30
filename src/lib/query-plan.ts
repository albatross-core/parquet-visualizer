// "Chat to your Parquet": a tiny, dependency-free query engine.
//
// The on-device model (Gemini Nano via Chrome's Prompt API) is asked to turn
// a natural-language question into a *structured query plan* — a small JSON
// object with filter / group / aggregate / sort / limit — rather than
// free-form SQL. A plan is constrained with a JSON Schema at generation
// time, validated against the real column names here, and then executed
// over the rows already decoded by parquet-wasm. Nothing is eval'd and no
// SQL engine is downloaded.
//
// Kept free of React/WASM imports so it runs under `bun test`.

export type AggregateFn = "count" | "count_distinct" | "sum" | "avg" | "min" | "max"

export type Operator =
  | "eq"
  | "neq"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "contains"
  | "starts_with"
  | "ends_with"
  | "in"
  | "is_null"
  | "is_not_null"

export interface Condition {
  column: string
  op: Operator
  /** Compared value, always a string in the plan; coerced to the column's type at run time. */
  value?: string | null
  /** For the `in` operator. */
  values?: string[] | null
}

export interface Aggregate {
  fn: AggregateFn
  /** Column to aggregate; `count` works without one. */
  column?: string | null
  /** Output column name. Defaults to e.g. `sum(price)`. */
  alias?: string | null
}

export interface Sort {
  column: string
  direction?: "asc" | "desc" | null
}

export interface QueryPlan {
  /** Columns to return in row mode. Empty/omitted = all columns. */
  select?: string[] | null
  /** Conditions, all of which must hold (AND). */
  where?: Condition[] | null
  groupBy?: string[] | null
  aggregates?: Aggregate[] | null
  orderBy?: Sort[] | null
  limit?: number | null
  distinct?: boolean | null
}

/** What the model is asked to produce: a plan plus a one-line explanation. */
export interface PlanResponse extends QueryPlan {
  explanation?: string | null
}

export type Row = Record<string, unknown>

export interface NormalizedAggregate {
  fn: AggregateFn
  column: string | null
  alias: string
}

export interface NormalizedSort {
  column: string
  direction: "asc" | "desc"
}

/** A plan after `normalizePlan`: names resolved, defaults filled, no nulls. */
export interface NormalizedPlan {
  select: string[]
  where: Condition[]
  groupBy: string[]
  aggregates: NormalizedAggregate[]
  orderBy: NormalizedSort[]
  limit: number | null
  distinct: boolean
}

export interface QueryResult {
  columns: string[]
  rows: Row[]
  /** Number of result rows before `limit` was applied. */
  totalRows: number
  /** True when `limit` (or the hard cap) cut rows off. */
  truncated: boolean
  /** True when the plan aggregated (one row per group) rather than listing rows. */
  aggregated: boolean
}

/** Hard cap on rows returned to the UI, regardless of the plan's limit. */
export const MAX_RESULT_ROWS = 200
/** Rows listed when the plan has no explicit limit. */
export const DEFAULT_ROW_LIMIT = 20

// ---------------------------------------------------------------------------
// JSON Schema handed to the Prompt API as `responseConstraint`.
// Deliberately flat and enum-heavy: constrained decoding keeps a small model
// on the rails far better than prose instructions do.
// ---------------------------------------------------------------------------

const OPERATORS: Operator[] = [
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "contains",
  "starts_with",
  "ends_with",
  "in",
  "is_null",
  "is_not_null",
]

const AGGREGATE_FNS: AggregateFn[] = ["count", "count_distinct", "sum", "avg", "min", "max"]

export const planResponseSchema = {
  type: "object",
  properties: {
    explanation: {
      type: "string",
      description: "One short sentence describing what the query does.",
    },
    select: {
      type: "array",
      items: { type: "string" },
      description: "Columns to show when listing rows. Omit to show all.",
    },
    where: {
      type: "array",
      items: {
        type: "object",
        properties: {
          column: { type: "string" },
          op: { type: "string", enum: OPERATORS },
          value: { type: "string" },
          values: { type: "array", items: { type: "string" } },
        },
        required: ["column", "op"],
      },
    },
    groupBy: { type: "array", items: { type: "string" } },
    aggregates: {
      type: "array",
      items: {
        type: "object",
        properties: {
          fn: { type: "string", enum: AGGREGATE_FNS },
          column: { type: "string" },
          alias: { type: "string" },
        },
        required: ["fn"],
      },
    },
    orderBy: {
      type: "array",
      items: {
        type: "object",
        properties: {
          column: { type: "string" },
          direction: { type: "string", enum: ["asc", "desc"] },
        },
        required: ["column"],
      },
    },
    limit: { type: "integer", minimum: 1, maximum: MAX_RESULT_ROWS },
    distinct: { type: "boolean" },
  },
  required: ["explanation"],
} as const

// ---------------------------------------------------------------------------
// Parsing & validation
// ---------------------------------------------------------------------------

export class PlanError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "PlanError"
  }
}

/**
 * Parse the model's raw output into a PlanResponse. Tolerates code fences and
 * stray prose around the JSON object, which small models occasionally add
 * even under a response constraint.
 */
export function parsePlanResponse(raw: string): PlanResponse {
  const text = raw.trim()
  const candidates = [text]
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenced) candidates.unshift(fenced[1].trim())
  const start = text.indexOf("{")
  const end = text.lastIndexOf("}")
  if (start !== -1 && end > start) candidates.push(text.slice(start, end + 1))

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as PlanResponse
      }
    } catch {
      // try the next candidate
    }
  }
  throw new PlanError("The model did not return a valid query plan.")
}

function normalizeName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "")
}

/**
 * Map a column name from the model onto a real column. Exact match first,
 * then case-insensitive, then ignoring punctuation/underscores — models love
 * to write `Order Date` for `order_date`.
 */
export function resolveColumn(name: string, columns: string[]): string | null {
  if (columns.includes(name)) return name
  const lower = name.toLowerCase()
  const ci = columns.find((c) => c.toLowerCase() === lower)
  if (ci) return ci
  const norm = normalizeName(name)
  if (!norm) return null
  const loose = columns.find((c) => normalizeName(c) === norm)
  return loose ?? null
}

function requireColumn(name: unknown, columns: string[], context: string): string {
  if (typeof name !== "string" || !name.trim()) {
    throw new PlanError(`Missing column name in ${context}.`)
  }
  const resolved = resolveColumn(name.trim(), columns)
  if (!resolved) {
    throw new PlanError(
      `Unknown column "${name}" in ${context}. Available columns: ${columns.join(", ")}.`
    )
  }
  return resolved
}

export function defaultAlias(agg: { fn: AggregateFn; column?: string | null }): string {
  if (agg.fn === "count" && !agg.column) return "count"
  return `${agg.fn}(${agg.column ?? "*"})`
}

/**
 * Validate a plan against the real column list and return a normalized copy:
 * column names resolved, aliases filled in, arrays defaulted, limit clamped.
 * Throws PlanError with a message that can be fed back to the model.
 */
export function normalizePlan(plan: QueryPlan, columns: string[]): NormalizedPlan {
  const asArray = <T>(v: T[] | null | undefined): T[] => (Array.isArray(v) ? v : [])

  const where: Condition[] = asArray(plan.where).map((c, i) => {
    if (!c || typeof c !== "object") throw new PlanError(`Condition #${i + 1} is malformed.`)
    if (!OPERATORS.includes(c.op)) {
      throw new PlanError(
        `Unknown operator "${String(c.op)}" in condition #${i + 1}. Use one of: ${OPERATORS.join(", ")}.`
      )
    }
    const column = requireColumn(c.column, columns, `condition #${i + 1}`)
    const needsValue = !["is_null", "is_not_null", "in"].includes(c.op)
    if (needsValue && (c.value === undefined || c.value === null)) {
      throw new PlanError(`Condition on "${column}" (${c.op}) needs a value.`)
    }
    if (c.op === "in") {
      const values = asArray(c.values).map(String)
      if (values.length === 0 && c.value != null) values.push(String(c.value))
      if (values.length === 0) throw new PlanError(`Condition on "${column}" (in) needs values.`)
      return { column, op: c.op, values, value: null }
    }
    return { column, op: c.op, value: c.value == null ? null : String(c.value), values: null }
  })

  const groupBy = asArray(plan.groupBy).map((g, i) => requireColumn(g, columns, `groupBy #${i + 1}`))

  const aggregates: NormalizedAggregate[] = asArray(plan.aggregates).map((a, i) => {
    if (!a || typeof a !== "object") throw new PlanError(`Aggregate #${i + 1} is malformed.`)
    if (!AGGREGATE_FNS.includes(a.fn)) {
      throw new PlanError(
        `Unknown aggregate "${String(a.fn)}". Use one of: ${AGGREGATE_FNS.join(", ")}.`
      )
    }
    const hasColumn = typeof a.column === "string" && a.column.trim() && a.column.trim() !== "*"
    if (!hasColumn && a.fn !== "count") {
      throw new PlanError(`Aggregate ${a.fn} needs a column.`)
    }
    const column = hasColumn ? requireColumn(a.column, columns, `aggregate #${i + 1}`) : null
    const alias =
      typeof a.alias === "string" && a.alias.trim() ? a.alias.trim() : defaultAlias({ fn: a.fn, column })
    return { fn: a.fn, column, alias }
  })

  // A groupBy without aggregates reads as "distinct values of X" → add a count.
  if (groupBy.length > 0 && aggregates.length === 0) {
    aggregates.push({ fn: "count", column: null, alias: "count" })
  }

  const aggregated = aggregates.length > 0
  const outputColumns = aggregated
    ? [...groupBy, ...aggregates.map((a) => a.alias)]
    : columns

  const select = aggregated
    ? []
    : asArray(plan.select).map((s, i) => requireColumn(s, columns, `select #${i + 1}`))

  const orderBy: NormalizedSort[] = asArray(plan.orderBy).map((s, i) => {
    if (!s || typeof s !== "object") throw new PlanError(`orderBy #${i + 1} is malformed.`)
    const name = typeof s.column === "string" ? s.column.trim() : ""
    // In aggregate mode an order column may be an alias; also accept the raw
    // `fn(col)` spelling and a bare aggregated column name.
    let column = resolveColumn(name, outputColumns)
    if (!column && aggregated) {
      const byAggColumn = aggregates.find(
        (a) => a.column && resolveColumn(name, [a.column]) === a.column
      )
      if (byAggColumn) column = byAggColumn.alias
    }
    if (!column) {
      throw new PlanError(
        `Cannot order by "${name}". Orderable columns: ${outputColumns.join(", ")}.`
      )
    }
    const direction = s.direction === "desc" ? "desc" : "asc"
    return { column, direction }
  })

  const rawLimit = typeof plan.limit === "number" && Number.isFinite(plan.limit) ? Math.floor(plan.limit) : null
  const limit = rawLimit !== null && rawLimit > 0 ? Math.min(rawLimit, MAX_RESULT_ROWS) : null

  return {
    select,
    where,
    groupBy,
    aggregates,
    orderBy,
    limit,
    distinct: plan.distinct === true,
  }
}

// ---------------------------------------------------------------------------
// Value helpers
// ---------------------------------------------------------------------------

function toNumber(v: unknown): number {
  if (typeof v === "number") return v
  if (typeof v === "bigint") return Number(v)
  if (typeof v === "boolean") return v ? 1 : 0
  if (v instanceof Date) return v.getTime()
  if (typeof v === "string" && v.trim() !== "") return Number(v)
  return NaN
}

function isNumeric(v: unknown): boolean {
  return typeof v === "number" || typeof v === "bigint"
}

function isNullish(v: unknown): boolean {
  return v === null || v === undefined || (typeof v === "number" && Number.isNaN(v))
}

/** Generic comparator: nulls last, numbers numerically, otherwise as strings. */
export function compareValues(a: unknown, b: unknown): number {
  const an = isNullish(a)
  const bn = isNullish(b)
  if (an && bn) return 0
  if (an) return 1
  if (bn) return -1
  if ((isNumeric(a) || typeof a === "boolean") && (isNumeric(b) || typeof b === "boolean")) {
    const x = toNumber(a)
    const y = toNumber(b)
    return x < y ? -1 : x > y ? 1 : 0
  }
  const sa = String(a)
  const sb = String(b)
  return sa < sb ? -1 : sa > sb ? 1 : 0
}

function keyOf(v: unknown): string {
  if (isNullish(v)) return "\u0000null"
  if (typeof v === "bigint") return `n:${v.toString()}`
  if (typeof v === "number") return `n:${v}`
  if (typeof v === "object") return `o:${JSON.stringify(v)}`
  return `${typeof v}:${String(v)}`
}

/** Compare a cell against a plan value (always a string), coercing to the cell's type. */
function compareCell(cell: unknown, value: string): number | null {
  if (isNullish(cell)) return null
  if (isNumeric(cell)) {
    const n = Number(value)
    if (Number.isNaN(n)) return null
    const c = toNumber(cell)
    return c < n ? -1 : c > n ? 1 : 0
  }
  if (typeof cell === "boolean") {
    const v = value.trim().toLowerCase()
    const b = v === "true" || v === "1" || v === "yes"
    return cell === b ? 0 : cell ? 1 : -1
  }
  const s = String(cell).toLowerCase()
  const v = value.toLowerCase()
  return s < v ? -1 : s > v ? 1 : 0
}

function matches(row: Row, cond: Condition): boolean {
  const cell = row[cond.column]
  switch (cond.op) {
    case "is_null":
      return isNullish(cell)
    case "is_not_null":
      return !isNullish(cell)
    case "in": {
      if (isNullish(cell)) return false
      return (cond.values ?? []).some((v) => compareCell(cell, v) === 0)
    }
    case "contains":
    case "starts_with":
    case "ends_with": {
      if (isNullish(cell)) return false
      const s = String(cell).toLowerCase()
      const v = (cond.value ?? "").toLowerCase()
      if (cond.op === "contains") return s.includes(v)
      if (cond.op === "starts_with") return s.startsWith(v)
      return s.endsWith(v)
    }
    default: {
      const value = cond.value ?? ""
      // "null" as a literal value → treat eq/neq as null checks
      if (value.toLowerCase() === "null") {
        return cond.op === "eq" ? isNullish(cell) : cond.op === "neq" ? !isNullish(cell) : false
      }
      const cmp = compareCell(cell, value)
      if (cmp === null) return cond.op === "neq" && !isNullish(cell)
      switch (cond.op) {
        case "eq":
          return cmp === 0
        case "neq":
          return cmp !== 0
        case "gt":
          return cmp > 0
        case "gte":
          return cmp >= 0
        case "lt":
          return cmp < 0
        case "lte":
          return cmp <= 0
      }
      return false
    }
  }
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

interface GroupState {
  keys: unknown[]
  count: number
  // per-aggregate accumulators
  acc: Array<{
    count: number
    sum: number
    min: unknown
    max: unknown
    distinct: Set<string> | null
  }>
}

/** Stable sort on a copy; nulls last in either direction. */
function sortRows(rows: Row[], orderBy: NormalizedSort[]): Row[] {
  return [...rows].sort((a, b) => {
    for (const s of orderBy) {
      const av = a[s.column]
      const bv = b[s.column]
      const an = isNullish(av)
      const bn = isNullish(bv)
      if (an || bn) {
        if (an && bn) continue
        return an ? 1 : -1
      }
      const cmp = compareValues(av, bv)
      if (cmp !== 0) return s.direction === "desc" ? -cmp : cmp
    }
    return 0
  })
}

/**
 * Run a plan over in-memory rows. `plan` should already have gone through
 * `normalizePlan`; this function does so again defensively.
 */
export function executePlan(rows: Row[], rawPlan: QueryPlan, columns: string[]): QueryResult {
  const plan = normalizePlan(rawPlan, columns)

  let working = rows
  if (plan.where.length > 0) {
    working = rows.filter((row) => plan.where.every((c) => matches(row, c)))
  }

  const aggregated = plan.aggregates.length > 0
  let outRows: Row[]
  let outColumns: string[]

  if (aggregated) {
    const groups = new Map<string, GroupState>()
    for (const row of working) {
      const keys = plan.groupBy.map((g) => row[g])
      const key = keys.map(keyOf).join("\u0001")
      let g = groups.get(key)
      if (!g) {
        g = {
          keys,
          count: 0,
          acc: plan.aggregates.map((a) => ({
            count: 0,
            sum: 0,
            min: undefined,
            max: undefined,
            distinct: a.fn === "count_distinct" ? new Set<string>() : null,
          })),
        }
        groups.set(key, g)
      }
      g.count++
      plan.aggregates.forEach((a, i) => {
        if (!a.column) return
        const v = row[a.column]
        if (isNullish(v)) return
        const s = g!.acc[i]
        s.count++
        if (a.fn === "sum" || a.fn === "avg") {
          const n = toNumber(v)
          if (!Number.isNaN(n)) s.sum += n
        } else if (a.fn === "min") {
          if (s.min === undefined || compareValues(v, s.min) < 0) s.min = v
        } else if (a.fn === "max") {
          if (s.max === undefined || compareValues(v, s.max) > 0) s.max = v
        } else if (a.fn === "count_distinct") {
          s.distinct!.add(keyOf(v))
        }
      })
    }

    outColumns = [...plan.groupBy, ...plan.aggregates.map((a) => a.alias)]
    outRows = []
    for (const g of groups.values()) {
      const out: Row = {}
      plan.groupBy.forEach((col, i) => (out[col] = g.keys[i]))
      plan.aggregates.forEach((a, i) => {
        const s = g.acc[i]
        let value: unknown
        switch (a.fn) {
          case "count":
            value = a.column ? s.count : g.count
            break
          case "count_distinct":
            value = s.distinct!.size
            break
          case "sum":
            value = s.sum
            break
          case "avg":
            value = s.count > 0 ? s.sum / s.count : null
            break
          case "min":
            value = s.min ?? null
            break
          case "max":
            value = s.max ?? null
            break
        }
        out[a.alias] = value
      })
      outRows.push(out)
    }
    // An aggregate with no groups and no rows still yields one row
    if (plan.groupBy.length === 0 && outRows.length === 0) {
      const out: Row = {}
      plan.aggregates.forEach((a) => {
        out[a.alias] = a.fn === "count" || a.fn === "count_distinct" ? 0 : null
      })
      outRows.push(out)
    }
  } else {
    outColumns = plan.select.length > 0 ? plan.select : columns
    // Sort before projecting so "ids ordered by amount" works even when
    // amount isn't selected.
    if (plan.orderBy.length > 0) working = sortRows(working, plan.orderBy)
    if (plan.select.length > 0 || plan.distinct) {
      const seen = plan.distinct ? new Set<string>() : null
      outRows = []
      for (const row of working) {
        const out: Row = {}
        for (const c of outColumns) out[c] = row[c]
        if (seen) {
          const key = outColumns.map((c) => keyOf(out[c])).join("\u0001")
          if (seen.has(key)) continue
          seen.add(key)
        }
        outRows.push(out)
      }
    } else {
      outRows = working
    }
  }

  // Aggregated output is sorted here; row listings were sorted before projection.
  if (aggregated && plan.orderBy.length > 0) {
    outRows = sortRows(outRows, plan.orderBy)
  }

  const totalRows = outRows.length
  // Aggregates without a limit show every group (up to the hard cap); row
  // listings default to a short page.
  const effectiveLimit = plan.limit ?? (aggregated ? MAX_RESULT_ROWS : DEFAULT_ROW_LIMIT)
  const limited = outRows.slice(0, Math.min(effectiveLimit, MAX_RESULT_ROWS))

  return {
    columns: outColumns,
    rows: limited,
    totalRows,
    truncated: limited.length < totalRows,
    aggregated,
  }
}

// ---------------------------------------------------------------------------
// Presentation helpers
// ---------------------------------------------------------------------------

function quoteIdent(name: string): string {
  return /^[a-z_][a-z0-9_]*$/i.test(name) ? name : `"${name.replace(/"/g, '""')}"`
}

function quoteLiteral(v: string): string {
  return Number.isFinite(Number(v)) && v.trim() !== "" ? v.trim() : `'${v.replace(/'/g, "''")}'`
}

/** Render a normalized plan as readable SQL — for display only, never executed. */
export function planToSql(plan: QueryPlan, columns: string[], table = "data"): string {
  const p = normalizePlan(plan, columns)
  const aggregated = p.aggregates.length > 0

  const selectList = aggregated
    ? [
        ...p.groupBy.map(quoteIdent),
        ...p.aggregates.map((a) => {
          const expr =
            a.fn === "count" && !a.column
              ? "COUNT(*)"
              : a.fn === "count_distinct"
                ? `COUNT(DISTINCT ${quoteIdent(a.column!)})`
                : `${a.fn.toUpperCase()}(${quoteIdent(a.column!)})`
          return a.alias && a.alias !== defaultAlias(a) ? `${expr} AS ${quoteIdent(a.alias)}` : expr
        }),
      ]
    : p.select.length > 0
      ? p.select.map(quoteIdent)
      : ["*"]

  const parts = [`SELECT ${p.distinct && !aggregated ? "DISTINCT " : ""}${selectList.join(", ")}`, `FROM ${table}`]

  if (p.where.length > 0) {
    const ops: Record<Operator, string> = {
      eq: "=",
      neq: "<>",
      gt: ">",
      gte: ">=",
      lt: "<",
      lte: "<=",
      contains: "ILIKE",
      starts_with: "ILIKE",
      ends_with: "ILIKE",
      in: "IN",
      is_null: "IS NULL",
      is_not_null: "IS NOT NULL",
    }
    const clauses = p.where.map((c) => {
      const col = quoteIdent(c.column)
      switch (c.op) {
        case "is_null":
        case "is_not_null":
          return `${col} ${ops[c.op]}`
        case "in":
          return `${col} IN (${(c.values ?? []).map(quoteLiteral).join(", ")})`
        case "contains":
          return `${col} ILIKE '%${(c.value ?? "").replace(/'/g, "''")}%'`
        case "starts_with":
          return `${col} ILIKE '${(c.value ?? "").replace(/'/g, "''")}%'`
        case "ends_with":
          return `${col} ILIKE '%${(c.value ?? "").replace(/'/g, "''")}'`
        default:
          return `${col} ${ops[c.op]} ${quoteLiteral(c.value ?? "")}`
      }
    })
    parts.push(`WHERE ${clauses.join(" AND ")}`)
  }
  if (p.groupBy.length > 0) parts.push(`GROUP BY ${p.groupBy.map(quoteIdent).join(", ")}`)
  if (p.orderBy.length > 0) {
    parts.push(
      `ORDER BY ${p.orderBy.map((s) => `${quoteIdent(s.column)} ${s.direction === "desc" ? "DESC" : "ASC"}`).join(", ")}`
    )
  }
  if (p.limit !== null) parts.push(`LIMIT ${p.limit}`)
  return parts.join("\n")
}

/** Format a cell for the model / compact display. */
export function formatCell(v: unknown, maxLen = 60): string {
  if (v === null || v === undefined) return "null"
  if (typeof v === "bigint") return v.toString()
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : String(Math.round(v * 10000) / 10000)
  if (v instanceof Date) return v.toISOString()
  let s = typeof v === "object" ? JSON.stringify(v) : String(v)
  if (s.length > maxLen) s = s.slice(0, maxLen - 1) + "…"
  return s
}

/**
 * Compact textual rendering of a result for the answer step. Keeps the token
 * budget small: at most `maxRows` rows and short cells.
 */
export function formatResultForModel(result: QueryResult, maxRows = 20): string {
  const header = result.columns.join(" | ")
  const lines = result.rows
    .slice(0, maxRows)
    .map((r) => result.columns.map((c) => formatCell(r[c], 40)).join(" | "))
  const shown = Math.min(result.rows.length, maxRows)
  const note =
    result.totalRows > shown ? `\n(${shown} of ${result.totalRows} result rows shown)` : ""
  return `${header}\n${lines.join("\n")}${note}`
}

// ---------------------------------------------------------------------------
// Prompt building
// ---------------------------------------------------------------------------

export interface SchemaColumn {
  name: string
  type: string
}

export interface PromptContext {
  fileName: string
  totalRows: number
  /** Rows actually available to the engine (may be fewer than totalRows for huge files). */
  loadedRows: number
  schema: SchemaColumn[]
  sampleRows: Row[]
}

const MAX_SCHEMA_COLUMNS = 80
const MAX_SAMPLE_VALUES = 3

/** Build the system prompt that teaches the model the table and the plan format. */
export function buildSystemPrompt(ctx: PromptContext): string {
  const cols = ctx.schema.slice(0, MAX_SCHEMA_COLUMNS)
  const columnLines = cols.map((c) => {
    const samples: string[] = []
    const seen = new Set<string>()
    for (const row of ctx.sampleRows) {
      const v = row[c.name]
      if (v === null || v === undefined) continue
      const s = formatCell(v, 30)
      if (seen.has(s)) continue
      seen.add(s)
      samples.push(s)
      if (samples.length >= MAX_SAMPLE_VALUES) break
    }
    const sample = samples.length > 0 ? ` (e.g. ${samples.join(", ")})` : ""
    return `- ${c.name}: ${simplifyType(c.type)}${sample}`
  })
  const more = ctx.schema.length > cols.length ? `\n- …and ${ctx.schema.length - cols.length} more columns` : ""
  const coverage =
    ctx.loadedRows < ctx.totalRows
      ? ` Only the first ${ctx.loadedRows.toLocaleString()} rows are available for querying.`
      : ""

  return [
    `You are a data analyst answering questions about a table loaded from the Parquet file "${ctx.fileName}".`,
    `The table has ${ctx.totalRows.toLocaleString()} rows.${coverage}`,
    ``,
    `Columns (name: type, with example values):`,
    ...columnLines,
    more,
    ``,
    `When asked a question, reply with ONLY a JSON query plan object with these optional fields:`,
    `- "explanation": one short sentence describing the query (required).`,
    `- "where": list of {"column","op","value"} conditions, all must hold. op is one of eq, neq, gt, gte, lt, lte, contains, starts_with, ends_with, in (use "values": [...]), is_null, is_not_null. "value" is always a string.`,
    `- "groupBy": list of columns to group by.`,
    `- "aggregates": list of {"fn","column","alias"}; fn is one of count, count_distinct, sum, avg, min, max. count may omit column.`,
    `- "select": columns to list when not aggregating (omit for all columns).`,
    `- "orderBy": list of {"column","direction"} with direction asc or desc. You may order by an aggregate alias.`,
    `- "limit": maximum number of rows (use for "top N" questions).`,
    `- "distinct": true to list unique combinations of the selected columns.`,
    ``,
    `Rules: use the exact column names listed above. For "how many" use a count aggregate. For "top N by X" use orderBy desc with limit N. For "average/total/highest/lowest" use avg/sum/max/min. Do not invent columns.`,
  ]
    .filter((line) => line !== undefined)
    .join("\n")
}

/** Shorten Arrow type names like "Timestamp<MICROSECOND, UTC>" → "timestamp". */
export function simplifyType(type: string): string {
  const t = type.toLowerCase()
  if (t.startsWith("timestamp")) return "timestamp"
  if (t.startsWith("date")) return "date"
  if (t.startsWith("time")) return "time"
  if (t.startsWith("utf8") || t.startsWith("largeutf8") || t.includes("string")) return "string"
  if (t.startsWith("bool")) return "boolean"
  if (t.startsWith("float") || t.startsWith("double") || t.startsWith("decimal")) return "number"
  if (t.startsWith("int") || t.startsWith("uint")) return "integer"
  if (t.startsWith("list") || t.startsWith("largelist")) return "list"
  if (t.startsWith("struct") || t.startsWith("map")) return "object"
  if (t.startsWith("binary") || t.startsWith("largebinary")) return "binary"
  return type
}

/** The follow-up prompt that turns a query result into a plain-language answer. */
export function buildAnswerPrompt(question: string, result: QueryResult, loadedRows: number, totalRows: number): string {
  const coverage =
    loadedRows < totalRows
      ? ` Note: only the first ${loadedRows.toLocaleString()} of ${totalRows.toLocaleString()} rows were queried; mention this briefly.`
      : ""
  return [
    `Query result:`,
    formatResultForModel(result),
    ``,
    `Using only this result, answer the question "${question}" in one to three plain sentences.${coverage}`,
    `Do not mention JSON, SQL, or query plans. If the result is empty, say that no rows matched.`,
  ].join("\n")
}

export interface SuggestedQuestion {
  question: string
  /** Ready-made plan so the suggestion works even without the on-device model. */
  plan: QueryPlan
}

/** Suggested starter questions, derived from the schema. */
export function suggestQuestions(schema: SchemaColumn[]): SuggestedQuestion[] {
  const kinds = schema.map((c) => ({ name: c.name, kind: simplifyType(c.type) }))
  const isIdLike = (name: string) => /(^|_)id$|^id(_|$)|_?key$/i.test(name)
  const numeric =
    kinds.find((c) => c.kind === "number") ??
    kinds.find((c) => c.kind === "integer" && !isIdLike(c.name)) ??
    kinds.find((c) => c.kind === "integer")
  const text = kinds.find((c) => c.kind === "string" && !isIdLike(c.name)) ?? kinds.find((c) => c.kind === "string")

  const suggestions: SuggestedQuestion[] = [
    { question: "How many rows are there?", plan: { aggregates: [{ fn: "count" }] } },
  ]
  if (text) {
    suggestions.push({
      question: `What are the most common values of ${text.name}?`,
      plan: {
        groupBy: [text.name],
        aggregates: [{ fn: "count" }],
        orderBy: [{ column: "count", direction: "desc" }],
        limit: 10,
      },
    })
  }
  if (numeric) {
    suggestions.push({
      question: `What is the average ${numeric.name}?`,
      plan: { aggregates: [{ fn: "avg", column: numeric.name }] },
    })
  }
  if (numeric && text) {
    const alias = `total_${numeric.name}`
    suggestions.push({
      question: `Top 5 ${text.name} by total ${numeric.name}`,
      plan: {
        groupBy: [text.name],
        aggregates: [{ fn: "sum", column: numeric.name, alias }],
        orderBy: [{ column: alias, direction: "desc" }],
        limit: 5,
      },
    })
  }
  if (!text && schema.length > 0) {
    const col = numeric ?? kinds[0]
    suggestions.push({
      question: `Show the 5 rows with the highest ${col.name}`,
      plan: { orderBy: [{ column: col.name, direction: "desc" }], limit: 5 },
    })
  }
  return suggestions.slice(0, 4)
}
