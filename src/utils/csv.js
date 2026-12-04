const QUOTE = 34;
const COMMA = 44;
const LF = 10;
const CR = 13;
const HASH = 35;

// Scan RFC 4180 CSV text row by row and call onRow(fields, annotation) for
// each. Fields are cut out of the text with slice() instead of being built
// character by character. `fields` is reused between rows, so onRow must copy
// it if it keeps it. annotation is true when the row's first character is an
// unquoted '#': a quoted "#..." in the first column is data.
function scanRows(text, onRow) {
  const fields = [];
  const end = text.length;
  let i = 0;

  while (i < end) {
    const annotation = text.charCodeAt(i) === HASH;
    fields.length = 0;

    for (;;) {
      // One field: unquoted runs and quoted runs, joined as they come
      let value = "";
      let start = i;
      let delimiter = 0;

      for (;;) {
        let c = 0;
        while (i < end && (c = text.charCodeAt(i)) !== COMMA && c !== LF && c !== CR && c !== QUOTE) i++;
        value += text.slice(start, i);
        if (i >= end || c !== QUOTE) {
          delimiter = i < end ? c : 0;
          break;
        }

        // Quoted run: a doubled quote is an escaped quote
        i++;
        start = i;
        for (;;) {
          const quote = text.indexOf('"', i);
          if (quote === -1) {
            value += text.slice(start);
            i = end;
            break;
          }
          if (text.charCodeAt(quote + 1) === QUOTE) {
            value += text.slice(start, quote + 1);
            i = start = quote + 2;
          } else {
            value += text.slice(start, quote);
            i = start = quote + 1;
            break;
          }
        }
        if (i >= end) break;
      }

      if (delimiter === COMMA) {
        fields.push(value);
        i++;
        continue;
      }
      if (delimiter === 0) {
        // End of text: a final empty field after nothing is not a row
        if (value !== "" || fields.length > 0) {
          fields.push(value);
          onRow(fields, annotation);
        }
      } else {
        if (delimiter === CR && text.charCodeAt(i + 1) === LF) i++;
        i++;
        fields.push(value);
        onRow(fields, annotation);
      }
      break;
    }
  }
}

// Parse RFC 4180 CSV text into rows of fields. Handles quoted fields
// (including embedded commas, quotes and newlines) and LF or CRLF line endings.
export function parseCsvRows(text) {
  const rows = [];
  scanRows(text, (fields) => rows.push(fields.slice()));
  return rows;
}

function isBlankRow(fields) {
  for (let i = 0; i < fields.length; i++) {
    if (fields[i].trim() !== "") return false;
  }
  return true;
}

// Walk the tables of a Flux CSV response. Annotation rows (an unquoted '#' in
// column 0) and blank rows end the current table; the next row starts a new
// one with its own header row. onHeaders(headers) gets each header row (a new
// array) and onRow(fields) each data row (a reused array: copy it to keep it).
function walkFluxCsv(text, onHeaders, onRow) {
  let inTable = false;
  scanRows(text, (fields, annotation) => {
    if (annotation || isBlankRow(fields)) {
      inTable = false;
    } else if (!inTable) {
      inTable = true;
      onHeaders(fields.slice());
    } else {
      onRow(fields);
    }
  });
}

// Parse an InfluxDB Flux CSV response into tables of { headers, records }.
// A row with fewer fields than headers gets undefined for the missing columns;
// extra fields are dropped.
export function parseFluxCsv(text) {
  const tables = [];
  let headers;
  let records;

  walkFluxCsv(
    text,
    (row) => {
      headers = row;
      records = [];
      tables.push({ headers, records });
    },
    (fields) => {
      const record = {};
      for (let i = 0; i < headers.length; i++) {
        const header = headers[i];
        // A plain assignment to "__proto__" would replace the prototype, so
        // that column is defined as an own data property instead
        if (header === "__proto__") {
          Object.defineProperty(record, header, { value: fields[i], writable: true, enumerable: true, configurable: true });
        } else {
          record[header] = fields[i];
        }
      }
      records.push(record);
    },
  );

  return tables;
}

// Collect one column from every table of a Flux CSV response without building
// records. The header is matched after trimming, and a table without that
// column contributes nothing. Values are trimmed and empty ones dropped.
export function extractFluxColumn(text, column) {
  const values = [];
  let index = -1;

  walkFluxCsv(
    text,
    (headers) => {
      const header = headers.find((candidate) => candidate.trim() === column);
      // With repeated headers the last column wins, as it does in parseFluxCsv records
      index = header === undefined ? -1 : headers.lastIndexOf(header);
    },
    (fields) => {
      if (index < 0) return;
      const value = (fields[index] || "").trim();
      if (value !== "") values.push(value);
    },
  );

  return values;
}
