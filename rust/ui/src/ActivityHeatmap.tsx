import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { CalendarDays, Flame, RefreshCw, TrendingUp } from "lucide-react";
import type { Api, Summary } from "./types";
import { formatNumber as num, message } from "./types";

const DAY = 86400000;
const DAYS = 90;
const weekdays = ["一", "二", "三", "四", "五", "六", "日"];
const keyFor = (timestamp: number) =>
  new Date(timestamp).toISOString().slice(0, 10);
const dateLabel = (timestamp: number) =>
  new Intl.DateTimeFormat("zh-CN", {
    timeZone: "UTC",
    month: "long",
    day: "numeric",
    weekday: "long",
  }).format(timestamp);

interface CalendarDay {
  timestamp: number;
  key: string;
  requests: number;
}
interface ActivityData {
  days: CalendarDay[];
  start: number;
  peak: number;
  total: number;
  active: number;
}

export function ActivityHeatmap({
  api,
  revision,
}: {
  api: Api;
  revision: number;
}) {
  const [data, setData] = useState<ActivityData>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [selected, setSelected] = useState(DAYS - 1);
  const [hovered, setHovered] = useState<number>();
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);

  useEffect(() => {
    const controller = new AbortController();
    const now = Date.now();
    const start = Math.floor(now / DAY) * DAY - (DAYS - 1) * DAY;
    const query = new URLSearchParams({
      from: String(start),
      to: String(now),
      group_by: "day",
    });
    setData(undefined);
    setError("");
    void api<Summary>(`/usage/summary?${query}`, { signal: controller.signal })
      .then((summary) => {
        if (controller.signal.aborted) return;
        if (
          !Array.isArray(summary.rows) ||
          summary.rows.some(
            (row) =>
              !/^\d{4}-\d{2}-\d{2}$/.test(row.key) ||
              !Number.isSafeInteger(row.requests) ||
              row.requests < 0,
          )
        )
          throw new Error("每日调用数据格式无效。");
        const counts = new Map(
          summary.rows.map((row) => [row.key, row.requests]),
        );
        const days = Array.from({ length: DAYS }, (_, index) => {
          const timestamp = start + index * DAY;
          const key = keyFor(timestamp);
          return { timestamp, key, requests: counts.get(key) ?? 0 };
        });
        setData({
          days,
          start,
          peak: Math.max(...days.map((day) => day.requests)),
          total: days.reduce((sum, day) => sum + day.requests, 0),
          active: days.filter((day) => day.requests > 0).length,
        });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setError(message(error));
      });
    return () => controller.abort();
  }, [api, revision, retry]);

  const weeks = useMemo(() => {
    if (!data) return [];
    const offset = (new Date(data.start).getUTCDay() + 6) % 7;
    return Array.from({ length: Math.ceil((DAYS + offset) / 7) }, (_, week) =>
      Array.from({ length: 7 }, (_, row) => {
        const index = week * 7 + row - offset;
        return index < 0 || index >= DAYS ? null : index;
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
      candidate = buttons.current[DAYS - 1] ?? undefined;
    else if (
      ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)
    ) {
      const bounds = current.getBoundingClientRect();
      const horizontal =
        event.key === "ArrowLeft" || event.key === "ArrowRight";
      const forward = event.key === "ArrowRight" || event.key === "ArrowDown";
      const choices = buttons.current.flatMap((button) => {
        if (!button || button === current || !button.checkVisibility())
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
    <div className="heatmap-glass-stage">
      <section
        id="activity-heatmap"
        className="activity-heatmap"
        aria-labelledby="heatmap-title"
      >
        <div className="heatmap-heading">
          <div>
            <span className="eyebrow">YOUR ACTIVITY, AT A GLANCE</span>
            <h2 id="heatmap-title">
              <CalendarDays size={20} />
              调用活跃度
            </h2>
            <p>一格一天，记录每一次灵感与探索。</p>
          </div>
          <span className="heatmap-period">近 90 天 · UTC</span>
        </div>
        {error ? (
          <div id="heatmap-error" className="heatmap-error" role="alert">
            <p>无法加载活跃度：{error}</p>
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
            <p>正在读取每日调用记录…</p>
          </div>
        ) : (
          <>
            <div className="heatmap-stats">
              <div>
                <strong id="heatmap-total">{num(data.total)}</strong>
                <span>次调用</span>
              </div>
              <div>
                <Flame size={17} />
                <strong>{data.active}</strong>
                <span>个活跃日</span>
              </div>
              <div>
                <TrendingUp size={17} />
                <strong>{num(data.peak)}</strong>
                <span>单日峰值</span>
              </div>
            </div>
            <figure className="heatmap-figure">
              <div className="heatmap-scroll">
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
                  aria-label="近 90 天每日请求数，使用方向键查看，Home 和 End 跳转首尾"
                  aria-rowcount={7}
                  aria-colcount={weeks.length + 1}
                  onPointerLeave={() => setHovered(undefined)}
                >
                  {weekdays.map((weekday, row) => (
                    <div className="heatmap-row" role="row" key={weekday}>
                      <span role="rowheader" className="heatmap-weekday">
                        {weekday}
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
                        const level =
                          day.requests === 0
                            ? 0
                            : Math.max(
                                1,
                                Math.ceil((day.requests / data.peak) * 4),
                              );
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
                              className={`heatmap-day heat-level-${level}`}
                              data-date={day.key}
                              data-requests={day.requests}
                              tabIndex={selected === index ? 0 : -1}
                              aria-label={`${day.key}（UTC），${num(day.requests)} 次请求`}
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
                  <span>{num(preview?.requests)} 次请求</span>
                </span>
                <span
                  className="heatmap-legend"
                  aria-label={`颜色表示请求数：从 0 到 ${data.peak} 次，相对当前范围峰值`}
                >
                  <span>少</span>
                  {[0, 1, 2, 3, 4].map((level) => (
                    <i
                      className={`heat-level-${level}`}
                      aria-hidden="true"
                      key={level}
                    />
                  ))}
                  <span>多</span>
                </span>
              </figcaption>
            </figure>
            {data.total === 0 && (
              <p className="heatmap-empty">
                这 90
                天还没有本服务的调用记录。接入客户端后，活跃足迹会出现在这里。
              </p>
            )}
            <p className="heatmap-footnote">
              仅统计此服务保留的请求记录；颜色按当前范围峰值分级。选中方格查看数值，今天的数据持续累积。
            </p>
          </>
        )}
      </section>
    </div>
  );
}
