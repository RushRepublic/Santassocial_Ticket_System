"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Download, Upload } from "lucide-react";
import {
  BULK_FREE_HEADERS,
  bulkInvitationValidity,
  bulkCsvCell,
} from "../../config/bulk-free-tickets.js";
import { api, dateTime, post } from "@/lib/api";
import { Loading, Notice } from "./common";

const endpoint = "/admin/free-tickets/bulk";
const sample = [
  BULK_FREE_HEADERS.join(","),
  "Rahul Kumar,9876543210,2,1",
  "Priya Sharma,9876543211,1,0",
  "Arun Raj,9876543212,3,2",
  "Archana,9876543213,1,0",
].join("\r\n");
const ticketLabels = {
  GENERATED: "Generated",
  QUEUED: "Queued",
  FAILED: "Failed",
  SKIPPED: "Skipped",
  INVALID: "Invalid",
};
const previewColumns = ["Row", ...BULK_FREE_HEADERS, "Status"];
const resultColumns = [
  "Row",
  "Name",
  "Mobile Number",
  "Booking Reference",
  "Validity",
  "Ticket Status",
  "WhatsApp Status",
  "Actions",
];
const summaryLabels = {
  total: "Total CSV records",
  pending: "Generation queued",
  generated: "Tickets generated",
  failed: "Generation failed",
  skipped: "Skipped",
  invalid: "Invalid",
  queued: "WhatsApp queued",
  sending: "WhatsApp sending",
  accepted: "WhatsApp accepted",
  delivered: "WhatsApp delivered",
  whatsappFailed: "WhatsApp failed",
  uncertain: "Delivery unconfirmed",
  simulated: "WhatsApp simulated",
};

function downloadCsv(name, content) {
  const url = URL.createObjectURL(
    new Blob(["\uFEFF", content], { type: "text/csv;charset=utf-8" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Summary({ items }) {
  return (
    <dl className="bulk-free-summary">
      {items.map(([label, count]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{count}</dd>
        </div>
      ))}
    </dl>
  );
}

function BulkTable({ label, columns, children }) {
  return (
    <div
      className="table-scroll bulk-free-table"
      role="region"
      aria-label={label}
      tabIndex={0}
    >
      <table>
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column} scope="col">
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

export function BulkFreeTickets({ active }) {
  const [history, setHistory] = useState(null);
  const [historyError, setHistoryError] = useState("");
  const [historyPage, setHistoryPage] = useState(1);
  const [file, setFile] = useState(null);
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [includeWarnings, setIncludeWarnings] = useState(false);
  const [authorized, setAuthorized] = useState(false);
  const [resultId, setResultId] = useState("");
  const [result, setResult] = useState(null);
  const [resultError, setResultError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const dialog = useRef(null);
  const input = useRef(null);
  const resultHeading = useRef(null);
  const focusResult = useRef(false);
  const submitting = useRef(false);
  const approvedCount = preview
    ? preview.summary.valid - (includeWarnings ? 0 : preview.summary.warnings)
    : 0;

  const loadHistory = useCallback(async (page, signal) => {
    setHistoryError("");
    try {
      const data = await api(`${endpoint}?page=${page}`, { signal });
      if (!signal?.aborted) setHistory(data);
    } catch (failure) {
      if (!signal?.aborted) setHistoryError(failure.message);
    }
  }, []);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    loadHistory(historyPage, controller.signal);
    return () => controller.abort();
  }, [active, historyPage, loadHistory]);

  useEffect(() => {
    if (!active || !resultId) return;
    if (focusResult.current) {
      focusResult.current = false;
      resultHeading.current?.focus();
    }
    const controller = new AbortController();
    let timer;
    let historyUpdated = false;
    async function readResult() {
      try {
        const data = await api(`${endpoint}/${resultId}`, {
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        setResult(data);
        setResultError("");
        const { pending, queued, sending } = data.summary;
        if (pending || queued || sending) timer = setTimeout(readResult, 3000);
        if (!pending && !historyUpdated) {
          historyUpdated = true;
          loadHistory(historyPage, controller.signal);
        }
      } catch (failure) {
        if (!controller.signal.aborted) setResultError(failure.message);
      }
    }
    readResult();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [active, resultId, refresh, historyPage, loadHistory]);

  function openImport(id) {
    focusResult.current = true;
    if (resultId !== id) setResult(null);
    setResultError("");
    setResultId(id);
    setRefresh((value) => value + 1);
  }

  async function upload(path, selected, headers = {}) {
    return api(path, {
      method: "POST",
      body: await selected.arrayBuffer(),
      headers: {
        "Content-Type": "text/csv",
        "X-CSV-Filename": encodeURIComponent(selected.name),
        ...headers,
      },
    });
  }

  async function review(selected) {
    if (!selected || submitting.current) return;
    submitting.current = true;
    setFile(selected);
    setPreview(null);
    setIncludeWarnings(false);
    setBusy("preview");
    setError("");
    try {
      if (!/\.csv$/i.test(selected.name)) throw Error("Choose a .csv file.");
      if (selected.size > history.limits.maxBytes)
        throw Error("This CSV exceeds the upload size limit.");
      setPreview(await upload(`${endpoint}/preview`, selected));
    } catch (failure) {
      setError(failure.message);
    } finally {
      submitting.current = false;
      setBusy("");
      if (input.current) input.current.value = "";
    }
  }

  function confirm() {
    setAuthorized(false);
    dialog.current.showModal();
  }

  async function generate() {
    if (!authorized || !approvedCount || submitting.current) return;
    submitting.current = true;
    dialog.current.close();
    setBusy("generate");
    setError("");
    try {
      const { id } = await upload(endpoint, file, {
        "X-Bulk-Review": preview.review,
        "X-WhatsApp-Authorized": "true",
        "X-Allow-Likely-Duplicates": String(includeWarnings),
      });
      setPreview(null);
      setFile(null);
      setHistoryPage(1);
      openImport(id);
    } catch (failure) {
      setError(failure.message);
    } finally {
      submitting.current = false;
      setBusy("");
    }
  }

  async function retry(rowNumber) {
    if (submitting.current) return;
    submitting.current = true;
    setBusy("retry");
    setResultError("");
    try {
      await post(`${endpoint}/${resultId}/rows/${rowNumber}/retry`, {});
      setRefresh((value) => value + 1);
    } catch (failure) {
      setResultError(failure.message);
    } finally {
      submitting.current = false;
      setBusy("");
    }
  }

  function downloadErrors() {
    const header = ["Row", ...BULK_FREE_HEADERS, "Error"];
    const invalid = preview.rows
      .filter(({ error }) => error)
      .map(({ rowNumber, data, error }) => [
        rowNumber,
        data.name,
        data.mobile,
        data.adults,
        data.kids,
        error,
      ]);
    downloadCsv(
      "bulk-free-ticket-validation-errors.csv",
      [header, ...invalid]
        .map((row) => row.map(bulkCsvCell).join(","))
        .join("\r\n"),
    );
  }

  return (
    <div className="bulk-free">
      <section className="admin-card" aria-labelledby="bulk-upload-title">
        <h2 id="bulk-upload-title">Upload Customer CSV</h2>
        <p className="bulk-free-muted">
          Upload a CSV file containing customer names, mobile numbers, adult counts,
          and child counts. Each Special Invitation is valid for entry on either
          December 5 or 6, 2026, for one day only.
        </p>
        <div className="bulk-free-upload">
          <div className="bulk-free-file">
            <label className="sr-only" htmlFor="bulk-customer-csv">
              Choose CSV File
            </label>
            <input
              id="bulk-customer-csv"
              ref={input}
              type="file"
              accept=".csv,text/csv"
              aria-describedby={history ? "bulk-csv-limits" : undefined}
              disabled={!history || Boolean(busy)}
              onChange={(event) => review(event.target.files?.[0])}
            />
          </div>
          <button
            type="button"
            className="button outline small"
            onClick={() =>
              downloadCsv("santa-social-free-tickets-sample.csv", sample)
            }
          >
            <Download size={16} aria-hidden="true" /> Download Sample CSV
          </button>
        </div>
        {history && (
          <p className="bulk-free-muted" id="bulk-csv-limits">
            Up to {history.limits.maxRows} rows and{" "}
            {Math.floor(history.limits.maxBytes / 1024)} KB per file.
          </p>
        )}
        {busy === "preview" && <p role="status">Validating CSV…</p>}
        {busy === "generate" && <p role="status">Queuing ticket generation…</p>}
        {error && <Notice>{error}</Notice>}
      </section>

      {preview && (
        <section className="admin-card" aria-labelledby="bulk-preview-title">
          <h2 id="bulk-preview-title">CSV preview</h2>
          <p className="bulk-free-muted">{file.name}</p>
          <Summary
            items={[
              ["Total records", preview.summary.total],
              ["Valid records", preview.summary.valid],
              ["Invalid records", preview.summary.invalid],
              ["Duplicate warnings", preview.summary.warnings],
            ]}
          />
          <BulkTable label="CSV preview rows" columns={previewColumns}>
            {preview.rows.map(({ rowNumber, data, warning, error }) => (
              <tr
                key={rowNumber}
                className={error ? "bulk-free-invalid" : undefined}
              >
                <td>{rowNumber}</td>
                <td>{data.name}</td>
                <td>{data.mobile}</td>
                <td>{data.adults}</td>
                <td>{data.kids}</td>
                <td>
                  <span
                    className={`status status-${error ? "failed" : warning ? "pending_cash" : "paid"}`}
                  >
                    {error
                      ? "Invalid"
                      : warning
                        ? "Duplicate warning"
                        : "Valid"}
                  </span>
                  {(error || warning) && <small>{error || warning}</small>}
                </td>
              </tr>
            ))}
          </BulkTable>
          {preview.summary.warnings > 0 && !preview.existingImportId && (
            <label className="bulk-free-check">
              <input
                type="checkbox"
                checked={includeWarnings}
                disabled={Boolean(busy)}
                onChange={(event) => setIncludeWarnings(event.target.checked)}
              />
              Include rows that match existing bookings
            </label>
          )}
          <div className="bulk-free-actions">
            {preview.existingImportId ? (
              <button
                type="button"
                className="button"
                onClick={() => openImport(preview.existingImportId)}
              >
                View existing import
              </button>
            ) : (
              <button
                type="button"
                className="button"
                disabled={!approvedCount || Boolean(busy)}
                onClick={confirm}
              >
                <Upload size={16} aria-hidden="true" /> Generate Bulk Special
                Invitations
              </button>
            )}
            {preview.summary.invalid > 0 && (
              <button
                type="button"
                className="button outline small"
                onClick={downloadErrors}
              >
                Download validation errors
              </button>
            )}
            {error && (
              <button
                type="button"
                className="button outline small"
                onClick={() => review(file)}
              >
                Recheck CSV
              </button>
            )}
          </div>
        </section>
      )}

      {resultId && (
        <section className="admin-card" aria-labelledby="bulk-result-title">
          <div className="bulk-free-actions bulk-free-heading">
            <h2 id="bulk-result-title" ref={resultHeading} tabIndex={-1}>
              Import results
            </h2>
            {result && (
              <a
                className="button outline small"
                href={`/api${endpoint}/${resultId}?format=csv`}
              >
                Download Results CSV
              </a>
            )}
          </div>
          {resultError && (
            <>
              <Notice>{resultError}</Notice>
              <button
                className="button outline small bulk-free-retry"
                type="button"
                onClick={() => openImport(resultId)}
              >
                Refresh results
              </button>
            </>
          )}
          {!result && !resultError && <Loading />}
          {result && (
            <>
              <p className="bulk-free-muted">
                {result.fileName} · {dateTime(result.createdAt)}
              </p>
              {result.summary.pending > 0 && (
                <p role="status">
                  Generating tickets. You can check progress from Import
                  history.
                </p>
              )}
              <Summary
                items={Object.entries(summaryLabels).map(([key, label]) => [
                  label,
                  result.summary[key],
                ])}
              />
              <p className="bulk-free-muted">
                AskEVA acceptance confirms submission to the provider. Check
                AskEVA Reports for delivery confirmation.
              </p>
              <BulkTable
                label="Ticket generation results"
                columns={resultColumns}
              >
                {result.rows.map((row) => (
                  <tr key={row.rowNumber}>
                    <td>{row.rowNumber}</td>
                    <td>{row.name}</td>
                    <td>{row.mobile}</td>
                    <td>{row.reference || "—"}</td>
                    <td>{row.eventDate ?? bulkInvitationValidity}</td>
                    <td>
                      {ticketLabels[row.status]}
                      {row.errorDescription && (
                        <small>{row.errorDescription}</small>
                      )}
                    </td>
                    <td>
                      {row.whatsappLabel || "—"}
                      {row.whatsappError && <small>{row.whatsappError}</small>}
                    </td>
                    <td>
                      {row.bookingId && (
                        <div className="bulk-free-actions">
                          <a
                            href={`/ticket/${row.bookingId}`}
                            target="_blank"
                            rel="noreferrer"
                          >
                            View ticket
                          </a>
                          <a
                            href={`/api/tickets/${row.bookingId}/download?format=pdf`}
                          >
                            Download PDF
                          </a>
                          {row.whatsappStatus === "FAILED" && (
                            <button
                              type="button"
                              className="button outline small"
                              disabled={Boolean(busy)}
                              aria-label={`Retry WhatsApp for row ${row.rowNumber}`}
                              onClick={() => retry(row.rowNumber)}
                            >
                              Retry WhatsApp
                            </button>
                          )}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </BulkTable>
            </>
          )}
        </section>
      )}

      <section className="admin-card" aria-labelledby="bulk-history-title">
        <h2 id="bulk-history-title">Import history</h2>
        {historyError && (
          <>
            <Notice>{historyError}</Notice>
            <button
              type="button"
              className="button outline small bulk-free-retry"
              onClick={() => loadHistory(historyPage)}
            >
              Retry
            </button>
          </>
        )}
        {!history && !historyError && <Loading />}
        {history &&
          (history.imports.length === 0 ? (
            <p className="bulk-free-empty">No imports yet.</p>
          ) : (
            <>
              <BulkTable
                label="Past bulk ticket imports"
                columns={[
                  "Import date",
                  "File Name",
                  "Total Records",
                  "Generated",
                  "Failed",
                  "Results",
                ]}
              >
                {history.imports.map((entry) => (
                  <tr key={entry.id}>
                    <td>{dateTime(entry.createdAt)}</td>
                    <td>{entry.fileName}</td>
                    <td>{entry.totalRecords}</td>
                    <td>{entry.generated}</td>
                    <td>{entry.failed}</td>
                    <td>
                      <button
                        type="button"
                        className="button outline small"
                        aria-label={`View results for ${entry.fileName}`}
                        onClick={() => openImport(entry.id)}
                      >
                        View results
                      </button>
                    </td>
                  </tr>
                ))}
              </BulkTable>
              {history.pages > 1 && (
                <div className="pagination">
                  <button
                    type="button"
                    className="button outline small"
                    disabled={historyPage <= 1 || historyPage !== history.page}
                    onClick={() => setHistoryPage(historyPage - 1)}
                  >
                    Previous
                  </button>
                  <span>
                    Page {history.page} of {history.pages}
                  </span>
                  <button
                    type="button"
                    className="button outline small"
                    disabled={
                      historyPage >= history.pages ||
                      historyPage !== history.page
                    }
                    onClick={() => setHistoryPage(historyPage + 1)}
                  >
                    Next
                  </button>
                </div>
              )}
            </>
          ))}
      </section>

      <dialog
        className="modal-card bulk-free-dialog"
        ref={dialog}
        aria-labelledby="bulk-confirm-title"
      >
        <h2 id="bulk-confirm-title">Generate Special Invitations?</h2>
        <p>
          You are about to generate {approvedCount} special{" "}
          {approvedCount === 1 ? "invitation" : "invitations"}. Each approved
          row creates a separate booking with a Group QR ticket and queues a
          WhatsApp confirmation.
        </p>
        <label className="bulk-free-check">
          <input
            type="checkbox"
            checked={authorized}
            onChange={(event) => setAuthorized(event.target.checked)}
          />
          I confirm these recipients have opted in or otherwise authorized
          these Marketing invitations on WhatsApp.
        </label>
        <div className="bulk-free-actions">
          <button
            className="button outline"
            autoFocus
            type="button"
            onClick={() => dialog.current.close()}
          >
            Cancel
          </button>
          <button
            className="button"
            disabled={!authorized || Boolean(busy)}
            type="button"
            onClick={generate}
          >
            Confirm &amp; Generate
          </button>
        </div>
      </dialog>
    </div>
  );
}
