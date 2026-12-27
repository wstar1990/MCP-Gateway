import { useCallback, useEffect, useState } from "react";
import { ChevronDown, ChevronRight, RefreshCw } from "lucide-react";
import type { ApiClient } from "../api";
import type { TFunction } from "../i18n";
import type { AuditEntry, AuditLogsResult } from "../types";
import { formatTime } from "../utils/display";
import { loadSortOrder, saveSortOrder, type SortOrder } from "../utils/sortOrder";

const SORT_STORAGE_KEY = "mcp-audit-logs-sort";

function statusLabel(status: string, t: TFunction): string {
  if (status === "success") return t("auditLogStatusSuccess");
  if (status === "denied") return t("auditLogStatusDenied");
  return t("auditLogStatusError");
}

export function AuditLogs({
  apiClient,
  running,
  t,
}: {
  apiClient: ApiClient | null;
  running: boolean;
  t: TFunction;
}) {
  const [result, setResult] = useState<AuditLogsResult | null>(null);
  const [toolFilter, setToolFilter] = useState("");
  const [keyword, setKeyword] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [expanded, setExpanded] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [enabledDraft, setEnabledDraft] = useState<boolean | null>(null);
  const [retentionDraft, setRetentionDraft] = useState<string>("");
  const [savedHint, setSavedHint] = useState(false);
  const [sortOrder, setSortOrder] = useState<SortOrder>(() => loadSortOrder(SORT_STORAGE_KEY));

  const refresh = useCallback(async () => {
    if (!apiClient || !running) return;
    setLoading(true);
    try {
      const data = await apiClient.getAuditLogs({
        limit: 200,
        tool: toolFilter.trim() || undefined,
        status: statusFilter || undefined,
        keyword: keyword.trim() || undefined,
      });
      setResult(data);
      setEnabledDraft(data.enabled);
      setRetentionDraft(String(data.retentionDays));
      setError(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, [apiClient, running, toolFilter, statusFilter, keyword]);

  useEffect(() => {
    void refresh();
    // 只在进入页面/网关状态变化时自动拉取，筛选条件变化由刷新按钮触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [apiClient, running]);

  const saveSettings = async () => {
    if (!apiClient || enabledDraft === null) return;
    try {
      const cfg = await apiClient.getConfig();
      cfg.auditLog = {
        enabled: enabledDraft,
        retentionDays: Math.max(0, Number.parseInt(retentionDraft, 10) || 0),
      };
      await apiClient.updateConfig(cfg);
      setSavedHint(true);
      setTimeout(() => setSavedHint(false), 2000);
      await refresh();
    } catch (e) {
      setError(String(e));
    }
  };

  if (!running) {
    return (
      <section className="config-section">
        <div className="section-heading">{t("auditLogsTitle")}</div>
        <div className="empty-hint">{t("auditLogNotRunning")}</div>
      </section>
    );
  }

  const entries: AuditEntry[] = result?.entries ?? [];
  // 后端已按最新优先返回，这里再按所选排序显式排一次，保证显示顺序与配置一致。
  const displayEntries = entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      const diff = Date.parse(a.entry.ts) - Date.parse(b.entry.ts);
      const byTime = Number.isNaN(diff) ? a.entry.ts.localeCompare(b.entry.ts) : diff;
      return sortOrder === "newest" ? -byTime : byTime;
    });
  const logDisabled = result !== null && !result.enabled;

  return (
    <section className="config-section">
      <div className="section-heading">{t("auditLogsTitle")}</div>
      <p className="software-intro-text">{t("auditLogsHint")}</p>

      {logDisabled && (
        <div className="alert alert-error" role="alert">
          {t("auditLogDisabledWarning")}
        </div>
      )}
      {error && (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      )}

      <div className="audit-log-settings">
        <label>
          <input
            type="checkbox"
            checked={enabledDraft ?? true}
            onChange={(event) => setEnabledDraft(event.target.checked)}
          />{" "}
          {t("auditLogEnabled")}
        </label>
        <label>
          {t("auditLogRetentionDays")}
          <input
            type="number"
            min={0}
            value={retentionDraft}
            onChange={(event) => setRetentionDraft(event.target.value)}
            style={{ width: 72, marginLeft: 6 }}
          />
        </label>
        <button type="button" className="btn btn-secondary btn-sm" onClick={saveSettings}>
          {t("auditLogSaveSettings")}
        </button>
        {savedHint && <span>{t("auditLogSaved")}</span>}
        {result?.logDir && (
          <span className="audit-log-dir">
            {t("auditLogDir")}: <code>{result.logDir}</code>
          </span>
        )}
      </div>

      <div className="audit-log-filters">
        <input
          type="text"
          placeholder={t("auditLogToolFilter")}
          value={toolFilter}
          onChange={(event) => setToolFilter(event.target.value)}
        />
        <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}>
          <option value="">{t("auditLogStatusAll")}</option>
          <option value="success">{t("auditLogStatusSuccess")}</option>
          <option value="error">{t("auditLogStatusError")}</option>
          <option value="denied">{t("auditLogStatusDenied")}</option>
        </select>
        <input
          type="text"
          placeholder={t("auditLogKeywordFilter")}
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") void refresh();
          }}
        />
        <label>
          {t("sortOrder")}{" "}
          <select
            value={sortOrder}
            onChange={(event) => {
              const order = event.target.value as SortOrder;
              setSortOrder(order);
              saveSortOrder(SORT_STORAGE_KEY, order);
            }}
          >
            <option value="newest">{t("sortNewestFirst")}</option>
            <option value="oldest">{t("sortOldestFirst")}</option>
          </select>
        </label>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void refresh()} disabled={loading}>
          <RefreshCw size={14} /> {t("auditLogRefresh")}
        </button>
      </div>

      {entries.length === 0 ? (
        <div className="empty-hint">{t("auditLogEmpty")}</div>
      ) : (
        <div className="audit-log-list">
          {displayEntries.map(({ entry, index }) => (
            <div className="audit-log-item" key={`${entry.ts}-${index}`}>
              <button
                type="button"
                className="audit-log-head"
                onClick={() => setExpanded(expanded === index ? null : index)}
              >
                {expanded === index ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                <span className="audit-log-time">{formatTime(entry.ts)}</span>
                <span className="skill-chip">{entry.tool}</span>
                <span className={`audit-log-status audit-log-status-${entry.status}`}>
                  {statusLabel(entry.status, t)}
                </span>
                <span className="audit-log-meta">
                  {entry.server} · {entry.durationMs}ms
                  {entry.client ? ` · ${entry.client}` : ""}
                </span>
              </button>
              {expanded === index && (
                <pre className="audit-log-detail">{JSON.stringify(entry, null, 2)}</pre>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
