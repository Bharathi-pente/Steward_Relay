export type FlowTone = 'default' | 'primary' | 'ok' | 'warn';

const BOX_STYLE: Record<FlowTone, { fill: string; stroke: string }> = {
  default: { fill: 'var(--surface-2)', stroke: 'var(--border)' },
  primary: { fill: 'var(--primary-soft)', stroke: 'var(--primary-border)' },
  ok: { fill: 'var(--success-soft)', stroke: 'var(--success-border)' },
  warn: { fill: 'var(--warn-soft)', stroke: 'var(--warn-border)' },
};

export interface FlowItem {
  title: string;
  sub?: string;
  tone?: FlowTone;
}

export interface FlowRow {
  label?: string;
  items: FlowItem[];
  /** Draw arrows between boxes. Off for grouped lists like storage. */
  connectors?: boolean;
}

const WIDTH = 860;
const MARGIN = 20;
const BOX_H = 46;
const ARROW_GAP = 26;
const ROW_STRIDE = 92;

/**
 * A lane-based flow diagram.
 *
 * Each row is a left-to-right pipeline with labelled boxes and arrows. It is
 * deliberately simple SVG: no diagram library, scales with the article, and
 * reads as part of the design system.
 */
export function Flow({ rows, caption }: { rows: FlowRow[]; caption?: string }) {
  const height = 24 + rows.length * ROW_STRIDE;

  return (
    <figure className="docs-flow">
      <svg viewBox={`0 0 ${WIDTH} ${height}`} role="img" aria-label={caption ?? 'Flow diagram'}>
        <defs>
          <marker
            id="flow-arrowhead"
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="7"
            markerHeight="7"
            orient="auto-start-reverse"
          >
            <path className="flow-arrowhead" style={{ fill: 'var(--muted-2)' }} d="M0,0 L10,5 L0,10 z" />
          </marker>
        </defs>

        {rows.map((row, rowIndex) => {
          const y = 24 + rowIndex * ROW_STRIDE;
          const count = row.items.length;
          const boxW = Math.min(
            170,
            (WIDTH - MARGIN * 2 - ARROW_GAP * (count - 1)) / Math.max(count, 1)
          );
          const totalW = boxW * count + ARROW_GAP * (count - 1);
          const startX = (WIDTH - totalW) / 2;

          return (
            <g key={rowIndex}>
              {row.label ? (
                <text
                  className="flow-row-label"
                  x={MARGIN}
                  y={y - 7}
                  fill="currentColor"
                  style={{ color: 'var(--muted-2)' }}
                >
                  {row.label}
                </text>
              ) : null}

              {row.items.map((item, itemIndex) => {
                const x = startX + itemIndex * (boxW + ARROW_GAP);
                return (
                  <g key={itemIndex}>
                    <rect
                      className={`flow-box ${item.tone ?? 'default'}`}
                      x={x}
                      y={y}
                      width={boxW}
                      height={BOX_H}
                      rx={9}
                      style={BOX_STYLE[item.tone ?? 'default']}
                    />
                    <text
                      className="flow-title"
                      x={x + boxW / 2}
                      y={y + (item.sub ? 19 : 27)}
                      textAnchor="middle"
                      fill="currentColor"
                      style={{ color: 'var(--text)' }}
                    >
                      {item.title}
                    </text>
                    {item.sub ? (
                      <text
                        className="flow-sub"
                        x={x + boxW / 2}
                        y={y + 34}
                        textAnchor="middle"
                        fill="currentColor"
                        style={{ color: 'var(--muted)' }}
                      >
                        {item.sub}
                      </text>
                    ) : null}

                    {row.connectors !== false && itemIndex < count - 1 ? (
                      <line
                        className="flow-arrow"
                        x1={x + boxW + 2}
                        y1={y + BOX_H / 2}
                        x2={x + boxW + ARROW_GAP - 4}
                        y2={y + BOX_H / 2}
                        markerEnd="url(#flow-arrowhead)"
                        style={{ stroke: 'var(--muted-2)' }}
                      />
                    ) : null}
                  </g>
                );
              })}
            </g>
          );
        })}
      </svg>
      {caption ? <figcaption>{caption}</figcaption> : null}
    </figure>
  );
}
