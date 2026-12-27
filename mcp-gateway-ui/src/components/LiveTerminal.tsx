import { useEffect, useRef, useState } from "react";
import { Eraser, Pause, Play, TerminalSquare, X } from "lucide-react";
import type { ApiClient } from "../api";
import type { TFunction } from "../i18n";
import type { TerminalEvent } from "../types";
import { inDisplayOrder, loadSortOrder, saveSortOrder, type SortOrder } from "../utils/sortOrder";

const SORT_STORAGE_KEY = "mcp-live-terminal-sort";

const MAX_LINES_PER_WINDOW = 2000;

interface TerminalLine {
  id: number;
  kind: "command" | "stdout" | "stderr" | "finish";
  text: string;
}

interface TerminalWindow {
  key: string;
  label: string;
  lastSeq: number;
  lines: TerminalLine[];
  autoScroll: boolean;
  paused: boolean;
  pending: TerminalLine[];
}

/** 从命令里解析 ssh 目标别名/host：`ssh -p 2222 quant '...'` -> `quant`。 */
export function parseSshTarget(command: string): string | null {
  const tokens = command.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  if (tokens.length === 0) return null;
  const program = (tokens[0] ?? "").replace(/^["']|["']$/g, "").split(/[\\/]/).pop()?.toLowerCase();
  if (program !== "ssh" && program !== "ssh.exe") return null;
  const optionsWithArg = new Set(["-b", "-c", "-D", "-E", "-e", "-F", "-I", "-i", "-J", "-L", "-l", "-m", "-O", "-o", "-p", "-Q", "-R", "-S", "-W", "-w"]);
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === "--") return tokens[i + 1] ?? null;
    if (token.startsWith("-") && token.length > 1) {
      if (optionsWithArg.has(token)) i += 1;
      continue;
    }
    return token.replace(/^["']|["']$/g, "");
  }
  return null;
}

function windowForStarted(event: TerminalEvent): { key: string; label: string } {
  const command = event.preview ?? "";
  const sshTarget = event.tool === "shell_command" ? parseSshTarget(command) : null;
  if (sshTarget) return { key: `ssh:${sshTarget}`, label: `ssh ${sshTarget}` };
  const cwd = event.cwd ?? "";
  const label = cwd ? `${event.tool} · ${cwd}` : event.tool;
  return { key: `${event.tool}:${cwd}`, label };
}

function lineForEvent(event: TerminalEvent): TerminalLine | null {
  if (event.kind === "started") {
    const time = new Date(event.timestamp).toLocaleTimeString();
    return { id: event.seq, kind: "command", text: `[${time}] $ ${event.preview ?? event.tool}` };
  }
  if (event.kind === "stdoutDelta" && event.text) {
    return { id: event.seq, kind: "stdout", text: event.text };
  }
  if (event.kind === "stderrDelta" && event.text) {
    return { id: event.seq, kind: "stderr", text: event.text };
  }
  if (event.kind === "finished") {
    const exit = event.exitCode ?? "?";
    const duration = event.durationMs != null ? ` · ${event.durationMs}ms` : "";
    return {
      id: event.seq,
      kind: "finish",
      text: `[${event.status ?? "finished"} · exit ${exit}${duration}]`,
    };
  }
  return null;
}

export function LiveTerminal({
  apiClient,
  running,
  t,
}: {
  apiClient: ApiClient | null;
  running: boolean;
  t: TFunction;
}) {
  const [windows, setWindows] = useState<TerminalWindow[]>([]);
  const [connected, setConnected] = useState(false);
  const [sortOrder, setSortOrder] = useState<SortOrder>(() => loadSortOrder(SORT_STORAGE_KEY));
  const callWindowRef = useRef(new Map<string, string>());
  const lastSeqRef = useRef(0);
  const bodyRefs = useRef(new Map<string, HTMLDivElement>());

  useEffect(() => {
    if (!apiClient || !running) {
      setConnected(false);
      return;
    }
    let cancelled = false;
    const controller = new AbortController();

    const applyEvent = (event: TerminalEvent) => {
      if (event.seq <= lastSeqRef.current) return;
      lastSeqRef.current = event.seq;
      const line = lineForEvent(event);
      if (!line) return;
      let key: string;
      let label: string | null = null;
      if (event.kind === "started") {
        const target = windowForStarted(event);
        key = target.key;
        label = target.label;
        callWindowRef.current.set(event.callId, key);
      } else {
        key = callWindowRef.current.get(event.callId) ?? `${event.tool}:${event.cwd ?? ""}`;
        if (event.kind === "finished") callWindowRef.current.delete(event.callId);
      }
      setWindows((prev) => {
        const index = prev.findIndex((win) => win.key === key);
        if (index === -1) {
          return [
            ...prev,
            {
              key,
              label: label ?? key,
              lastSeq: line.id,
              lines: [line],
              autoScroll: true,
              paused: false,
              pending: [],
            },
          ];
        }
        const next = [...prev];
        const win = { ...next[index], lastSeq: line.id };
        if (win.paused) {
          win.pending = [...win.pending, line].slice(-MAX_LINES_PER_WINDOW);
        } else {
          win.lines = [...win.lines, line].slice(-MAX_LINES_PER_WINDOW);
        }
        next[index] = win;
        return next;
      });
    };

    const run = async () => {
      while (!cancelled) {
        try {
          const response = await apiClient.openTerminalEventStream(
            lastSeqRef.current,
            controller.signal,
          );
          if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
          setConnected(true);
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let boundary = buffer.indexOf("\n\n");
            while (boundary !== -1) {
              const block = buffer.slice(0, boundary);
              buffer = buffer.slice(boundary + 2);
              boundary = buffer.indexOf("\n\n");
              const dataLine = block
                .split("\n")
                .find((line) => line.startsWith("data:"));
              if (!dataLine) continue;
              try {
                const payload = JSON.parse(dataLine.slice(5).trim()) as TerminalEvent;
                if (typeof payload.seq === "number") applyEvent(payload);
              } catch {
                // ready/keep-alive 等非事件数据忽略
              }
            }
          }
        } catch {
          if (cancelled) return;
        }
        setConnected(false);
        if (!cancelled) await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    };
    void run();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [apiClient, running]);

  // 自动跟随最新内容：最新在最上面时滚到顶部，最旧在最上面时滚到底部
  //（每窗口独立开关，暂停时不滚）
  useEffect(() => {
    for (const win of windows) {
      if (!win.autoScroll || win.paused) continue;
      const body = bodyRefs.current.get(win.key);
      if (body) body.scrollTop = sortOrder === "newest" ? 0 : body.scrollHeight;
    }
  }, [windows, sortOrder]);

  const updateWindow = (key: string, patch: Partial<TerminalWindow>) => {
    setWindows((prev) =>
      prev.map((win) => {
        if (win.key !== key) return win;
        const next = { ...win, ...patch };
        if (patch.paused === false && win.pending.length > 0) {
          next.lines = [...win.lines, ...win.pending].slice(-MAX_LINES_PER_WINDOW);
          next.pending = [];
        }
        return next;
      }),
    );
  };

  return (
    <section className="config-section">
      <div className="section-heading">{t("liveTerminalTitle")}</div>
      <div className="section-description">{t("liveTerminalHint")}</div>
      <div className="live-terminal-status">
        <span className={`status-dot ${connected ? "running" : "stopped"}`} />
        <span>
          {!running
            ? t("liveTerminalNotRunning")
            : connected
              ? t("liveTerminalConnected")
              : t("liveTerminalReconnecting")}
        </span>
        <label style={{ marginLeft: 12 }}>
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
      </div>
      {windows.length === 0 && <div className="audit-log-empty">{t("liveTerminalEmpty")}</div>}
      <div className="live-terminal-grid">
        {(sortOrder === "newest"
          ? [...windows].sort((a, b) => b.lastSeq - a.lastSeq)
          : windows
        ).map((win) => (
          <div className="live-terminal-window" key={win.key}>
            <div className="live-terminal-header">
              <TerminalSquare size={14} />
              <span className="live-terminal-label" title={win.label}>
                {win.label}
              </span>
              {win.pending.length > 0 && (
                <span className="live-terminal-pending">
                  +{win.pending.length} {t("liveTerminalPending")}
                </span>
              )}
              <button
                type="button"
                className="live-terminal-btn"
                title={win.paused ? t("liveTerminalResume") : t("liveTerminalPause")}
                onClick={() => updateWindow(win.key, { paused: !win.paused })}
              >
                {win.paused ? <Play size={13} /> : <Pause size={13} />}
              </button>
              <button
                type="button"
                className={`live-terminal-btn ${win.autoScroll ? "active" : ""}`}
                title={t("liveTerminalAutoScroll")}
                onClick={() => updateWindow(win.key, { autoScroll: !win.autoScroll })}
              >
                {t("liveTerminalAutoScrollShort")}
              </button>
              <button
                type="button"
                className="live-terminal-btn"
                title={t("liveTerminalClear")}
                onClick={() => updateWindow(win.key, { lines: [], pending: [] })}
              >
                <Eraser size={13} />
              </button>
              <button
                type="button"
                className="live-terminal-btn"
                title={t("liveTerminalClose")}
                onClick={() => setWindows((prev) => prev.filter((item) => item.key !== win.key))}
              >
                <X size={13} />
              </button>
            </div>
            <div
              className="live-terminal-body"
              ref={(node) => {
                if (node) bodyRefs.current.set(win.key, node);
                else bodyRefs.current.delete(win.key);
              }}
            >
              {inDisplayOrder(win.lines, sortOrder).map((line) => (
                <div className={`live-terminal-line ${line.kind}`} key={line.id}>
                  {line.text}
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
