import { describe, test, expect } from "bun:test"
import {
  executePlan,
  normalizePlan,
  parsePlanResponse,
  planToSql,
  resolveColumn,
  compareValues,
  formatResultForModel,
  buildSystemPrompt,
  suggestQuestions,
  PlanError,
  MAX_RESULT_ROWS,
  DEFAULT_ROW_LIMIT,
  type Row,
} from "./query-plan"

const columns = ["id", "city", "amount", "active", "created_at", "big"]

const rows: Row[] = [
  { id: 1, city: "Paris", amount: 10.5, active: true, created_at: "2024-01-01T00:00:00.000Z", big: 10n },
  { id: 2, city: "paris", amount: 20, active: false, created_at: "2024-02-01T00:00:00.000Z", big: 20n },
  { id: 3, city: "Berlin", amount: 5, active: true, created_at: "2024-03-01T00:00:00.000Z", big: 30n },
  { id: 4, city: "Berlin", amount: null, active: true, created_at: null, big: null },
  { id: 5, city: null, amount: 100, active: false, created_at: "2023-12-31T00:00:00.000Z", big: 40n },
]

describe("parsePlanResponse", () => {
  test("parses plain JSON", () => {
    expect(parsePlanResponse('{"explanation":"x","limit":3}')).toEqual({ explanation: "x", limit: 3 })
  })

  test("strips code fences", () => {
    const raw = "Here you go:\n```json\n{\"explanation\":\"x\"}\n```"
    expect(parsePlanResponse(raw)).toEqual({ explanation: "x" })
  })

  test("extracts an object embedded in prose", () => {
    expect(parsePlanResponse('Sure! {"explanation":"x","limit":1} hope that helps')).toEqual({
      explanation: "x",
      limit: 1,
    })
  })

  test("throws on garbage", () => {
    expect(() => parsePlanResponse("no json here")).toThrow(PlanError)
    expect(() => parsePlanResponse("[1,2,3]")).toThrow(PlanError)
  })
})

describe("resolveColumn", () => {
  test("exact, case-insensitive and punctuation-insensitive matches", () => {
    expect(resolveColumn("city", columns)).toBe("city")
    expect(resolveColumn("City", columns)).toBe("city")
    expect(resolveColumn("Created At", columns)).toBe("created_at")
    expect(resolveColumn("created-at", columns)).toBe("created_at")
  })

  test("returns null for unknown columns", () => {
    expect(resolveColumn("country", columns)).toBeNull()
    expect(resolveColumn("", columns)).toBeNull()
  })
})

describe("normalizePlan", () => {
  test("fills aliases and resolves names", () => {
    const plan = normalizePlan(
      { groupBy: ["City"], aggregates: [{ fn: "sum", column: "Amount" }], orderBy: [{ column: "sum(amount)", direction: "desc" }] },
      columns
    )
    expect(plan.groupBy).toEqual(["city"])
    expect(plan.aggregates).toEqual([{ fn: "sum", column: "amount", alias: "sum(amount)" }])
    expect(plan.orderBy).toEqual([{ column: "sum(amount)", direction: "desc" }])
  })

  test("adds a count when grouping without aggregates", () => {
    const plan = normalizePlan({ groupBy: ["city"] }, columns)
    expect(plan.aggregates).toEqual([{ fn: "count", column: null, alias: "count" }])
  })

  test("allows ordering by the aggregated source column", () => {
    const plan = normalizePlan(
      { groupBy: ["city"], aggregates: [{ fn: "sum", column: "amount", alias: "total" }], orderBy: [{ column: "amount" }] },
      columns
    )
    expect(plan.orderBy[0].column).toBe("total")
  })

  test("rejects unknown columns with a helpful message", () => {
    expect(() => normalizePlan({ where: [{ column: "country", op: "eq", value: "FR" }] }, columns)).toThrow(
      /Unknown column "country".*Available columns/
    )
  })

  test("rejects unknown operators and aggregates", () => {
    // @ts-expect-error intentionally wrong
    expect(() => normalizePlan({ where: [{ column: "city", op: "like", value: "P" }] }, columns)).toThrow(PlanError)
    // @ts-expect-error intentionally wrong
    expect(() => normalizePlan({ aggregates: [{ fn: "median", column: "amount" }] }, columns)).toThrow(PlanError)
  })

  test("requires values where needed", () => {
    expect(() => normalizePlan({ where: [{ column: "city", op: "eq" }] }, columns)).toThrow(/needs a value/)
    expect(() => normalizePlan({ where: [{ column: "city", op: "in" }] }, columns)).toThrow(/needs values/)
    expect(() => normalizePlan({ aggregates: [{ fn: "sum" }] }, columns)).toThrow(/needs a column/)
  })

  test("clamps the limit to the hard cap", () => {
    expect(normalizePlan({ limit: 10_000 }, columns).limit).toBe(MAX_RESULT_ROWS)
    expect(normalizePlan({ limit: 0 }, columns).limit).toBeNull()
  })

  test("tolerates null arrays from the model", () => {
    const plan = normalizePlan({ where: null, groupBy: null, aggregates: null, select: null, orderBy: null }, columns)
    expect(plan.where).toEqual([])
    expect(plan.aggregates).toEqual([])
  })
})

describe("executePlan — row mode", () => {
  test("lists all rows with the default limit", () => {
    const result = executePlan(rows, {}, columns)
    expect(result.rows).toHaveLength(rows.length)
    expect(result.columns).toEqual(columns)
    expect(result.aggregated).toBe(false)
    expect(result.truncated).toBe(false)
  })

  test("applies the default row limit", () => {
    const many: Row[] = Array.from({ length: 50 }, (_, i) => ({ id: i }))
    const result = executePlan(many, {}, ["id"])
    expect(result.rows).toHaveLength(DEFAULT_ROW_LIMIT)
    expect(result.totalRows).toBe(50)
    expect(result.truncated).toBe(true)
  })

  test("filters with eq case-insensitively on strings", () => {
    const result = executePlan(rows, { where: [{ column: "city", op: "eq", value: "PARIS" }] }, columns)
    expect(result.rows.map((r) => r.id)).toEqual([1, 2])
  })

  test("compares numbers numerically, including bigint", () => {
    expect(executePlan(rows, { where: [{ column: "amount", op: "gt", value: "9" }] }, columns).rows.map((r) => r.id)).toEqual([1, 2, 5])
    expect(executePlan(rows, { where: [{ column: "big", op: "gte", value: "30" }] }, columns).rows.map((r) => r.id)).toEqual([3, 5])
  })

  test("compares booleans", () => {
    expect(executePlan(rows, { where: [{ column: "active", op: "eq", value: "true" }] }, columns).rows.map((r) => r.id)).toEqual([1, 3, 4])
    expect(executePlan(rows, { where: [{ column: "active", op: "eq", value: "false" }] }, columns).rows.map((r) => r.id)).toEqual([2, 5])
  })

  test("string operators", () => {
    expect(executePlan(rows, { where: [{ column: "city", op: "contains", value: "ar" }] }, columns).rows.map((r) => r.id)).toEqual([1, 2])
    expect(executePlan(rows, { where: [{ column: "city", op: "starts_with", value: "ber" }] }, columns).rows.map((r) => r.id)).toEqual([3, 4])
    expect(executePlan(rows, { where: [{ column: "city", op: "ends_with", value: "IS" }] }, columns).rows.map((r) => r.id)).toEqual([1, 2])
  })

  test("in and null operators", () => {
    expect(executePlan(rows, { where: [{ column: "city", op: "in", values: ["Berlin", "nowhere"] }] }, columns).rows.map((r) => r.id)).toEqual([3, 4])
    expect(executePlan(rows, { where: [{ column: "amount", op: "is_null" }] }, columns).rows.map((r) => r.id)).toEqual([4])
    expect(executePlan(rows, { where: [{ column: "city", op: "is_not_null" }] }, columns).rows).toHaveLength(4)
    expect(executePlan(rows, { where: [{ column: "city", op: "eq", value: "null" }] }, columns).rows.map((r) => r.id)).toEqual([5])
  })

  test("neq excludes nulls, multiple conditions AND together", () => {
    const result = executePlan(
      rows,
      { where: [{ column: "city", op: "neq", value: "Paris" }, { column: "active", op: "eq", value: "true" }] },
      columns
    )
    expect(result.rows.map((r) => r.id)).toEqual([3, 4])
  })

  test("date strings compare lexicographically (ISO)", () => {
    const result = executePlan(rows, { where: [{ column: "created_at", op: "lt", value: "2024-01-15" }] }, columns)
    expect(result.rows.map((r) => r.id)).toEqual([1, 5])
  })

  test("select, orderBy, limit, and nulls sort last", () => {
    const result = executePlan(
      rows,
      { select: ["id", "amount"], orderBy: [{ column: "amount", direction: "desc" }], limit: 3 },
      columns
    )
    expect(result.columns).toEqual(["id", "amount"])
    expect(result.rows).toEqual([
      { id: 5, amount: 100 },
      { id: 2, amount: 20 },
      { id: 1, amount: 10.5 },
    ])
    expect(result.totalRows).toBe(5)
    expect(result.truncated).toBe(true)

    const asc = executePlan(rows, { select: ["id"], orderBy: [{ column: "amount", direction: "asc" }] }, columns)
    expect(asc.rows.map((r) => r.id)).toEqual([3, 1, 2, 5, 4])
  })

  test("does not mutate the input rows when sorting", () => {
    const before = rows.map((r) => r.id)
    executePlan(rows, { orderBy: [{ column: "id", direction: "desc" }] }, columns)
    expect(rows.map((r) => r.id)).toEqual(before)
  })

  test("distinct", () => {
    const result = executePlan(rows, { select: ["active"], distinct: true, orderBy: [{ column: "active" }] }, columns)
    expect(result.rows).toEqual([{ active: false }, { active: true }])
  })
})

describe("executePlan — aggregates", () => {
  test("count without groups", () => {
    const result = executePlan(rows, { aggregates: [{ fn: "count" }] }, columns)
    expect(result.aggregated).toBe(true)
    expect(result.columns).toEqual(["count"])
    expect(result.rows).toEqual([{ count: 5 }])
  })

  test("count of a column skips nulls; count_distinct is case-sensitive on raw values", () => {
    const result = executePlan(
      rows,
      { aggregates: [{ fn: "count", column: "amount", alias: "n" }, { fn: "count_distinct", column: "city", alias: "cities" }] },
      columns
    )
    expect(result.rows).toEqual([{ n: 4, cities: 3 }])
  })

  test("sum / avg / min / max with bigint and nulls", () => {
    const result = executePlan(
      rows,
      {
        aggregates: [
          { fn: "sum", column: "amount" },
          { fn: "avg", column: "amount" },
          { fn: "min", column: "amount" },
          { fn: "max", column: "big" },
          { fn: "max", column: "city" },
        ],
      },
      columns
    )
    expect(result.rows[0]["sum(amount)"]).toBe(135.5)
    expect(result.rows[0]["avg(amount)"]).toBeCloseTo(33.875)
    expect(result.rows[0]["min(amount)"]).toBe(5)
    expect(result.rows[0]["max(big)"]).toBe(40n)
    expect(result.rows[0]["max(city)"]).toBe("paris")
  })

  test("group by with ordering on an alias and limit", () => {
    const result = executePlan(
      rows,
      {
        groupBy: ["city"],
        aggregates: [{ fn: "sum", column: "amount", alias: "total" }],
        orderBy: [{ column: "total", direction: "desc" }],
        limit: 2,
      },
      columns
    )
    expect(result.columns).toEqual(["city", "total"])
    // "Paris" and "paris" are distinct raw group keys
    expect(result.rows).toEqual([
      { city: null, total: 100 },
      { city: "paris", total: 20 },
    ])
    expect(result.totalRows).toBe(4)
  })

  test("group by without aggregates counts rows per group", () => {
    const result = executePlan(rows, { groupBy: ["active"], orderBy: [{ column: "count", direction: "desc" }] }, columns)
    expect(result.rows).toEqual([
      { active: true, count: 3 },
      { active: false, count: 2 },
    ])
  })

  test("filter then aggregate", () => {
    const result = executePlan(
      rows,
      { where: [{ column: "city", op: "eq", value: "berlin" }], aggregates: [{ fn: "avg", column: "amount", alias: "avg" }] },
      columns
    )
    expect(result.rows).toEqual([{ avg: 5 }])
  })

  test("aggregate over no matching rows yields one row of zeros/nulls", () => {
    const result = executePlan(
      rows,
      { where: [{ column: "city", op: "eq", value: "Rome" }], aggregates: [{ fn: "count" }, { fn: "sum", column: "amount" }] },
      columns
    )
    expect(result.rows).toEqual([{ count: 0, "sum(amount)": null }])
  })
})

describe("compareValues", () => {
  test("orders mixed types sensibly", () => {
    expect(compareValues(1, 2)).toBeLessThan(0)
    expect(compareValues(2n, 1)).toBeGreaterThan(0)
    expect(compareValues("a", "b")).toBeLessThan(0)
    expect(compareValues(null, 1)).toBeGreaterThan(0)
    expect(compareValues(1, undefined)).toBeLessThan(0)
    expect(compareValues(null, null)).toBe(0)
  })
})

describe("planToSql", () => {
  test("renders a readable aggregate query", () => {
    const sql = planToSql(
      {
        where: [
          { column: "city", op: "eq", value: "Paris" },
          { column: "amount", op: "gt", value: "5" },
          { column: "city", op: "contains", value: "ar" },
          { column: "id", op: "in", values: ["1", "2"] },
          { column: "created_at", op: "is_not_null" },
        ],
        groupBy: ["city"],
        aggregates: [{ fn: "sum", column: "amount", alias: "total" }, { fn: "count" }],
        orderBy: [{ column: "total", direction: "desc" }],
        limit: 5,
      },
      columns
    )
    expect(sql).toBe(
      [
        "SELECT city, SUM(amount) AS total, COUNT(*)",
        "FROM data",
        "WHERE city = 'Paris' AND amount > 5 AND city ILIKE '%ar%' AND id IN (1, 2) AND created_at IS NOT NULL",
        "GROUP BY city",
        "ORDER BY total DESC",
        "LIMIT 5",
      ].join("\n")
    )
  })

  test("renders a row listing and quotes odd identifiers", () => {
    const sql = planToSql({ select: ["Order Date"], distinct: true }, ["Order Date"])
    expect(sql).toBe('SELECT DISTINCT "Order Date"\nFROM data')
  })
})

describe("formatResultForModel", () => {
  test("renders a compact table and notes truncation", () => {
    const result = executePlan(rows, { select: ["id", "city"], limit: 2 }, columns)
    const text = formatResultForModel(result)
    expect(text).toBe("id | city\n1 | Paris\n2 | paris\n(2 of 5 result rows shown)")
  })

  test("caps rows passed to the model", () => {
    const many: Row[] = Array.from({ length: 100 }, (_, i) => ({ id: i }))
    const result = executePlan(many, { limit: 100 }, ["id"])
    const text = formatResultForModel(result, 10)
    expect(text.split("\n")).toHaveLength(12)
    expect(text).toContain("(10 of 100 result rows shown)")
  })
})

describe("buildSystemPrompt", () => {
  test("lists columns with simplified types and sample values", () => {
    const prompt = buildSystemPrompt({
      fileName: "sales.parquet",
      totalRows: 5,
      loadedRows: 5,
      schema: [
        { name: "city", type: "Utf8" },
        { name: "amount", type: "Float64" },
        { name: "created_at", type: "Timestamp<MICROSECOND, UTC>" },
      ],
      sampleRows: rows,
    })
    expect(prompt).toContain('"sales.parquet"')
    expect(prompt).toContain("- city: string (e.g. Paris, paris, Berlin)")
    expect(prompt).toContain("- amount: number (e.g. 10.5, 20, 5)")
    expect(prompt).toContain("- created_at: timestamp")
    expect(prompt).not.toContain("Only the first")
  })

  test("mentions partial coverage", () => {
    const prompt = buildSystemPrompt({
      fileName: "big.parquet",
      totalRows: 1_000_000,
      loadedRows: 100_000,
      schema: [{ name: "id", type: "Int64" }],
      sampleRows: [],
    })
    expect(prompt).toContain("Only the first 100,000 rows are available")
  })
})

describe("suggestQuestions", () => {
  test("derives questions from the schema, with runnable plans", () => {
    const suggestions = suggestQuestions([
      { name: "id", type: "Int64" },
      { name: "city", type: "Utf8" },
      { name: "amount", type: "Float64" },
    ])
    const questions = suggestions.map((s) => s.question)
    expect(questions[0]).toBe("How many rows are there?")
    expect(questions).toContain("What are the most common values of city?")
    expect(questions).toContain("What is the average amount?")
    expect(questions).toContain("Top 5 city by total amount")

    // every built-in plan must validate against its own schema
    for (const s of suggestions) {
      expect(() => normalizePlan(s.plan, ["id", "city", "amount"])).not.toThrow()
    }
    const top = suggestions.find((s) => s.question.startsWith("Top 5"))!
    const result = executePlan(rows, top.plan, columns)
    expect(result.columns).toEqual(["city", "total_amount"])
    expect(result.rows[0]).toEqual({ city: null, total_amount: 100 })
  })

  test("prefers non-id columns and always returns something", () => {
    expect(suggestQuestions([]).map((s) => s.question)).toEqual(["How many rows are there?"])
    const onlyInts = suggestQuestions([
      { name: "user_id", type: "Int64" },
      { name: "score", type: "Int32" },
    ])
    expect(onlyInts.map((s) => s.question)).toContain("What is the average score?")
    expect(onlyInts.map((s) => s.question)).toContain("Show the 5 rows with the highest score")
  })
})
