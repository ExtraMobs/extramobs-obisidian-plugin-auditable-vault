import type { CommitGraphLayout } from "./commit-graph";

const SVG_NS = "http://www.w3.org/2000/svg";
export const GRAPH_ROW_HEIGHT = 46;
const LANE_WIDTH = 18;
const PAD_X = 14;

export interface GraphSvgOptions {
  selectedCommitSha: string | null;
  activeCommitSha: string | null;
  onSelectCommit: (commitSha: string) => void;
}

/**
 * Renderiza o SVG do grafo de commits bottom-up (arestas Bezier, anéis e nós clicáveis).
 */
export function renderCommitGraphSvg(
  layout: CommitGraphLayout,
  options: GraphSvgOptions
): SVGSVGElement {
  const svgWidth = layout.laneCount * LANE_WIDTH + PAD_X * 2;
  const svgHeight = layout.rowCount * GRAPH_ROW_HEIGHT;

  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "audit-graph-svg");
  svg.setAttribute("width", String(svgWidth));
  svg.setAttribute("height", String(svgHeight));
  svg.setAttribute("viewBox", `0 0 ${svgWidth} ${svgHeight}`);

  // Desenha arestas de baixo para cima (pai -> filho)
  for (const edge of layout.edges) {
    const x1 = PAD_X + edge.fromLane * LANE_WIDTH;
    const y1 = edge.fromRow * GRAPH_ROW_HEIGHT + GRAPH_ROW_HEIGHT / 2;
    const x2 = PAD_X + edge.toLane * LANE_WIDTH;
    const y2 = edge.toRow * GRAPH_ROW_HEIGHT + GRAPH_ROW_HEIGHT / 2;

    const path = document.createElementNS(SVG_NS, "path");
    const d =
      x1 === x2
        ? `M ${x1} ${y1} L ${x2} ${y2}`
        : `M ${x1} ${y1} C ${x1} ${(y1 + y2) / 2}, ${x2} ${(y1 + y2) / 2}, ${x2} ${y2}`;
    path.setAttribute("d", d);
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", edge.color);
    path.setAttribute("stroke-width", "2.2");
    path.setAttribute("stroke-linecap", "round");
    svg.appendChild(path);
  }

  // Desenha nós sobre as arestas
  for (const node of layout.nodes) {
    const cx = PAD_X + node.lane * LANE_WIDTH;
    const cy = node.row * GRAPH_ROW_HEIGHT + GRAPH_ROW_HEIGHT / 2;
    const isSelected = node.commit.sha === options.selectedCommitSha;
    const isCurrent = node.commit.sha === options.activeCommitSha;

    if (isCurrent || isSelected) {
      const ring = document.createElementNS(SVG_NS, "circle");
      ring.setAttribute("cx", String(cx));
      ring.setAttribute("cy", String(cy));
      ring.setAttribute("r", isSelected ? "8" : "7");
      ring.setAttribute("fill", "none");
      ring.setAttribute("stroke", node.color);
      ring.setAttribute("stroke-width", "1.5");
      ring.setAttribute("opacity", isSelected ? "0.95" : "0.6");
      svg.appendChild(ring);
    }

    const circle = document.createElementNS(SVG_NS, "circle");
    circle.setAttribute("cx", String(cx));
    circle.setAttribute("cy", String(cy));
    circle.setAttribute("r", isSelected ? "5" : "4.2");
    circle.setAttribute("fill", node.color);
    circle.setAttribute("stroke", "var(--background-primary)");
    circle.setAttribute("stroke-width", "1.5");
    circle.style.cursor = "pointer";
    circle.addEventListener("click", () => options.onSelectCommit(node.commit.sha));
    svg.appendChild(circle);
  }

  return svg;
}
