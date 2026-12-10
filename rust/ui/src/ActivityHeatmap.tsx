import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { Grid3x3, RefreshCw } from "lucide-react";
import type { Summary } from "./types";
import type { ReadCache } from "./readCache";
import { formatNumber as num, message } from "./types";

const DAY = 86400000;
type Range = 90 | 365;
const weekdays = ["一", "二", "三", "四", "五", "六", "日"];
const keyFor = (timestamp: number) =>
  new Date(timestamp).toISOString().slice(0, 10);
const dateFormatter = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "UTC",
    month: "long",
    day: "numeric",
    weekday: "long",
  });
const dateLabel = (timestamp: number) => dateFormatter.format(timestamp);

interface CalendarDay {
  timestamp: number;
  key: string;
  requests: number;
  tokens: number | null;
  unmetered: number;
}
interface ActivityData {
  days: CalendarDay[];
  start: number;
  total: number | null;
  unmetered: number;
  requests: number;
}

const intensity = (tokens: number | null) => {
  if (tokens === null) return "unknown";
  if (tokens === 0) return 0;
  if (tokens < 1000) return 1;
  if (tokens < 10000) return 2;
  if (tokens < 100000) return 3;
  return 4;
};

const bins = ["0", "1–999", "1千–<1万", "1万–<10万", "≥10万"];

function tokenLabel(day: CalendarDay) {
  if (day.tokens === null) return "Token 未知";
  return `${day.unmetered ? "至少 " : ""}${num(day.tokens)} Token`;
}

export function ActivityHeatmap({
  cache,
  variant = "full",
  onUsage,
}: {
  cache: ReadCache;
  variant?: "full" | "board";
  onUsage?: () => void;
}) {
  const board = variant === "board";
  const [range, setRange] = useState<Range>(() => board && window.matchMedia("(max-width: 740px)").matches ? 90 : 365);
  const [data, setData] = useState<ActivityData>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [selected, setSelected] = useState(range - 1);
  const [hovered, setHovered] = useState<number>();
  const scroll = useRef<HTMLDivElement>(null);
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);

  useEffect(() => {
    const controller = new AbortController();
    const now = Date.now();
    const start = Math.floor(now / DAY) * DAY - (range - 1) * DAY;
    const query = new URLSearchParams({
      from: String(start),
      to: String(Math.max(now, start + 1)),
      group_by: "day",
    });
    setData(undefined);
    setError("");
    const cacheKey = `heatmap:${start}:${range}`;
    void cache.read<Summary>(cacheKey, `/usage/summary?${query}`)
      .then((summary) => {
        if (controller.signal.aborted) return;
        if (
          !Array.isArray(summary.rows) ||
          summary.rows.some(
            (row) =>
              !/^\d{4}-\d{2}-\d{2}$/.test(row.key) ||
              !Number.isSafeInteger(row.requests) ||
              row.requests < 0 ||
              (row.total_tokens != null &&
                (!Number.isSafeInteger(row.total_tokens) || row.total_tokens < 0)) ||
              !Number.isSafeInteger(row.unmetered_requests) ||
              row.unmetered_requests < 0 ||
              row.unmetered_requests > row.requests ||
              (row.requests > row.unmetered_requests && row.total_tokens == null),
          )
        ) {
          cache.forget(cacheKey);
          throw new Error("每日 Token 数据格式无效。");
        }
        const rows = new Map(summary.rows.map((row) => [row.key, row]));
        const days = Array.from({ length: range }, (_, index): CalendarDay => {
          const timestamp = start + index * DAY;
          const key = keyFor(timestamp);
          const row = rows.get(key);
          const requests = row?.requests ?? 0;
          const unmetered = row?.unmetered_requests ?? 0;
          return {
            timestamp,
            key,
            requests,
            unmetered,
            tokens: !requests ? 0 : unmetered === requests ? null : (row?.total_tokens ?? null),
          };
        });
        const measured = days.flatMap((day) =>
          day.requests > day.unmetered && day.tokens !== null ? [day.tokens] : [],
        );
        const requests = days.reduce((sum, day) => sum + day.requests, 0);
        const unmetered = days.reduce((sum, day) => sum + day.unmetered, 0);
        setData({
          days,
          start,
          requests,
          unmetered,
          total: measured.length ? measured.reduce((sum, tokens) => sum + tokens, 0) : requests ? null : 0,
        });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setError(message(error));
      });
    return () => controller.abort();
  }, [cache, retry, range]);

  useEffect(() => {
    if (!data || !scroll.current) return;
    scroll.current.scrollLeft = scroll.current.scrollWidth;
  }, [data]);

  const weeks = useMemo(() => {
    if (!data) return [];
    const offset = (new Date(data.start).getUTCDay() + 6) % 7;
    const length = data.days.length;
    return Array.from({ length: Math.ceil((length + offset) / 7) }, (_, week) =>
      Array.from({ length: 7 }, (_, row) => {
        const index = week * 7 + row - offset;
        return index < 0 || index >= length ? null : index;
      }),
    );
  }, [data]);

  function navigate(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.defaultPrevented
    )
      return;
    const current = buttons.current[index];
    if (!current) return;
    let candidate: HTMLButtonElement | undefined;
    if (event.key === "Home") candidate = buttons.current[0] ?? undefined;
    else if (event.key === "End")
      candidate = buttons.current[range - 1] ?? undefined;
    else if (
      ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)
    ) {
      const bounds = current.getBoundingClientRect();
      const horizontal =
        event.key === "ArrowLeft" || event.key === "ArrowRight";
      const forward = event.key === "ArrowRight" || event.key === "ArrowDown";
      const choices = buttons.current.flatMap((button) => {
        if (!button || button === current || !(button.checkVisibility?.() ?? !!button.getClientRects().length))
          return [];
        const rect = button.getBoundingClientRect();
        const gap = horizontal
          ? forward
            ? rect.left - bounds.right
            : bounds.left - rect.right
          : forward
            ? rect.top - bounds.bottom
            : bounds.top - rect.bottom;
        if (gap < -1) return [];
        const overlap = horizontal
          ? rect.top < bounds.bottom && rect.bottom > bounds.top
          : rect.left < bounds.right && rect.right > bounds.left;
        const offset = horizontal
          ? Math.abs((rect.top + rect.bottom - bounds.top - bounds.bottom) / 2)
          : Math.abs((rect.left + rect.right - bounds.left - bounds.right) / 2);
        return [{ button, overlap, gap, offset }];
      });
      choices.sort(
        (a, b) =>
          Number(b.overlap) - Number(a.overlap) ||
          (a.overlap
            ? a.gap - b.gap || a.offset - b.offset
            : a.gap + 2 * a.offset - b.gap - 2 * b.offset),
      );
      candidate = choices[0]?.button;
    }
    if (!candidate || candidate === current) return;
    event.preventDefault();
    candidate.focus();
    candidate.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  const preview = data?.days[hovered ?? selected];
  return (
    <div className="heatmap-stage" data-layout={variant}>
      <section
        id="activity-heatmap"
        className="activity-heatmap"
        aria-labelledby="heatmap-title"
      >
        <div className="heatmap-heading">
          <h2 id="heatmap-title">
            {board ? <><Grid3x3 size={15} aria-hidden="true" /> <span>Token 活动</span> <small>全部账号</small></> : data ? <><strong id="heatmap-total">{num(data.total)}</strong>{data.total === null ? " Token" : data.unmetered ? " Token 已计量" : " Token 消耗"}</> : "Token 消耗"}
          </h2>
          <div className="heatmap-range">
            <label className="visually-hidden" htmlFor="heatmap-range">热力图范围</label>
            <select id="heatmap-range" value={range} onChange={(event) => {
              const days = event.target.value === "90" ? 90 : 365;
              if (days === range) return;
              setData(undefined);
              setError("");
              setRange(days);
              setSelected(days - 1);
              setHovered(undefined);
            }}>
              <option value="365">近一年</option>
              <option value="90">近 90 天</option>
            </select>
            {board && onUsage && <button type="button" className="ghost heatmap-open-usage" onClick={onUsage}>用量明细</button>}
          </div>
        </div>
        {error ? (
          <div id="heatmap-error" className="heatmap-error" role="alert">
            <p>无法加载 Token 用量：{error}</p>
            <button
              type="button"
              className="secondary"
              onClick={() => setRetry((value) => value + 1)}
            >
              <RefreshCw size={15} />
              重试
            </button>
          </div>
        ) : !data ? (
          <div className="heatmap-loading">
            <RefreshCw className="spin" size={20} />
            <p>正在读取每日 Token 消耗…</p>
          </div>
        ) : (
          <>
            <figure className="heatmap-figure" data-range={range}>
              <div className="heatmap-scroll" ref={scroll}>
                <div className="heatmap-months" aria-hidden="true">
                  <span />
                  {weeks.map((week, index) => {
                    const month = week.find(
                      (day) =>
                        day !== null &&
                        (index === 0 ||
                          new Date(data.days[day].timestamp).getUTCDate() ===
                            1),
                    );
                    return (
                      <span key={index}>
                        {month == null
                          ? ""
                          : `${new Date(data.days[month].timestamp).getUTCMonth() + 1}月`}
                      </span>
                    );
                  })}
                </div>
                <div
                  id="heatmap-grid"
                  className="heatmap-grid"
                  role="grid"
                  aria-label={`近 ${range} 天每日 Token 消耗，使用方向键查看，Home 和 End 跳转首尾`}
                  aria-rowcount={7}
                  aria-colcount={weeks.length + 1}
                  onPointerLeave={() => setHovered(undefined)}
                >
                  {weekdays.map((weekday, row) => (
                    <div className="heatmap-row" role="row" key={weekday}>
                      <span role="rowheader" className="heatmap-weekday">
                        <span className={row === 0 || row === 2 || row === 4 ? undefined : "visually-hidden"}>{weekday}</span>
                      </span>
                      {weeks.map((week, column) => {
                        const index = week[row];
                        if (index === null)
                          return (
                            <span
                              role="gridcell"
                              key={column}
                              className="heatmap-padding"
                              aria-label="统计范围之外"
                            />
                          );
                        const day = data.days[index];
                        const level = intensity(day.tokens);
                        const partial = day.unmetered > 0 && day.tokens !== null;
                        return (
                          <div
                            role="gridcell"
                            key={column}
                            aria-selected={selected === index}
                          >
                            <button
                              ref={(element) => {
                                buttons.current[index] = element;
                              }}
                              type="button"
                              className={`heatmap-day heat-level-${level}${partial ? " heat-partial" : ""}`}
                              data-date={day.key}
                              data-requests={day.requests}
                              data-tokens={day.tokens ?? "unknown"}
                              tabIndex={selected === index ? 0 : -1}
                              aria-label={`${day.key}（UTC），${tokenLabel(day)}，${num(day.requests)} 次请求`}
                              onFocus={() => {
                                setSelected(index);
                                setHovered(undefined);
                              }}
                              onClick={() => {
                                setSelected(index);
                                setHovered(undefined);
                              }}
                              onPointerEnter={() => setHovered(index)}
                              onKeyDown={(event) => navigate(event, index)}
                            />
                          </div>
                        );
                      })}
                    </div>
                  ))}
                </div>
              </div>
              <figcaption className="heatmap-caption">
                <span id="heatmap-detail">
                  <strong>{preview ? dateLabel(preview.timestamp) : ""}</strong>
                  <span className="heatmap-detail-value">{preview ? tokenLabel(preview) : ""}</span>
                  <small>{num(preview?.requests)} 次请求{preview?.unmetered ? ` · ${num(preview.unmetered)} 次缺少 Token` : ""}</small>
                </span>
                <div className="heatmap-legend" aria-label="每日 Token 色阶">
                  <span>少</span>
                  {bins.map((label, level) => (
                    <i key={label} className={`heat-level-${level}`} title={`${label} Token`} role="img" aria-label={`${label} Token`} />
                  ))}
                  <span>多</span>
                  <span><i className="heat-level-unknown" aria-hidden="true" />未知</span>
                  <span><i className="heat-level-1 heat-partial" aria-hidden="true" />部分</span>
                </div>
              </figcaption>
            </figure>
            {!board && data.requests === 0 && (
              <p className="heatmap-empty">暂无调用。</p>
            )}
          </>
        )}
      </section>
    </div>
  );
}
