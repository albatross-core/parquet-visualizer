# E2E fixtures

`sample.parquet` — 60 rows, Snappy-compressed, written with parquet-wasm:

| column   | type    | values                                                    |
| -------- | ------- | --------------------------------------------------------- |
| `id`     | Int32   | 1 … 60                                                    |
| `city`   | Utf8    | Paris, Berlin, Madrid, Rome, Lisbon (round-robin, 12 each) |
| `amount` | Float64 | `((i * 37) % 100) + 0.5` for row index `i`; sum 3020, mean 50.333… |
| `active` | Bool    | `i % 3 !== 0`                                             |

To regenerate it, run from the repo root:

```bash
node -e '
const { writeFileSync } = require("node:fs");
(async () => {
  const { tableFromArrays, tableToIPC } = await import("apache-arrow");
  const { Table, writeParquet, WriterPropertiesBuilder, Compression } = await import("parquet-wasm/node");
  const cities = ["Paris", "Berlin", "Madrid", "Rome", "Lisbon"], n = 60;
  const table = tableFromArrays({
    id: Int32Array.from({ length: n }, (_, i) => i + 1),
    city: Array.from({ length: n }, (_, i) => cities[i % cities.length]),
    amount: Float64Array.from({ length: n }, (_, i) => ((i * 37) % 100) + 0.5),
    active: Array.from({ length: n }, (_, i) => i % 3 !== 0),
  });
  const props = new WriterPropertiesBuilder().setCompression(Compression.SNAPPY).build();
  writeFileSync("e2e/fixtures/sample.parquet", writeParquet(Table.fromIPCStream(tableToIPC(table, "stream")), props));
})();
'
```
