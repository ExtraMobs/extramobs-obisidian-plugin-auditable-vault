import type { CommitGraphLayout } from "./commit-graph";
import type { LinearTimelineLayout } from "./linear-timeline";

const SVG_NS = "http://www.w3.org/2000/svg";
export const GRAPH_ROW_HEIGHT = 46;
const LANE_WIDTH = 18;
const PAD_X = 14;

export interface GraphSvgOptions {
  selectedCommitSha: string | null;
  activeCommitSha: string | null;
  onSelectCommit: (commitSha: string) => void;
}

export interface LinearSvgOptions {
  selectedStepId: string | null;
  onSelectStep: (stepId: string) => void;
}

function createNodeCircles(
  cx: number,
  cy: number,
  key: string,
  color: string,
  isSelected: boolean,
  isCurrent: boolean,
  hollow: boolean,
  onClick: () => void
): [SVGCircleElement, SVGCircleElement] {
  const ring = document.createElementNS(SVG_NS, "circle");
  ring.setAttribute("data-role", "ring");
  ring.setAttribute("data-key", key);
  ring.setAttribute("cx", String(cx));
  ring.setAttribute("cy", String(cy));
  ring.setAttribute("r", isSelected ? "8" : "7");
  ring.setAttribute("fill", "none");
  ring.setAttribute("stroke", color);
  ring.setAttribute("stroke-width", "1.5");
  ring.setAttribute("opacity", isSelected ? "0.95" : isCurrent ? "0.6" : "0");

  const circle = document.createElementNS(SVG_NS, "circle");
  circle.setAttribute("data-role", "node");
  circle.setAttribute("data-key", key);
  circle.setAttribute("cx", String(cx));
  circle.setAttribute("cy", String(cy));
  circle.setAttribute("r", isSelected ? "5" : "4.2");
  circle.setAttribute("fill", hollow ? "var(--background-primary)" : color);
  circle.setAttribute("stroke", hollow ? color : "var(--background-primary)");
  circle.setAttribute("stroke-width", hollow ? "2" : "1.5");
  circle.style.cursor = "pointer";
  circle.addEventListener("click", onClick);

  return [ring, circle];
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

  for (const node of layout.nodes) {
    const cx = PAD_X + node.lane * LANE_WIDTH;
    const cy = node.row * GRAPH_ROW_HEIGHT + GRAPH_ROW_HEIGHT / 2;
    const [ring, circle] = createNodeCircles(
      cx,
      cy,
      node.commit.sha,
      node.color,
      node.commit.sha === options.selectedCommitSha,
      node.commit.sha === options.activeCommitSha,
      false,
      () => options.onSelectCommit(node.commit.sha)
    );
    svg.appendChild(ring);
    svg.appendChild(circle);
  }

  return svg;
}

/**
 * Renderiza o SVG da linha do tempo linear virtual (1 coluna, passos de `Ctrl+Z` tracejados).
 */
export function renderLinearTimelineSvg(
  layout: LinearTimelineLayout,
  options: LinearSvgOptions
): SVGSVGElement {
  const svgWidth = 34;
  const cx = 17;
  const svgHeight = layout.rowCount * GRAPH_ROW_HEIGHT;

  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "audit-graph-svg");
  svg.setAttribute("width", String(svgWidth));
  svg.setAttribute("height", String(svgHeight));
  svg.setAttribute("viewBox", `0 0 ${svgWidth} ${svgHeight}`);

  for (const edge of layout.edges) {
    const y1 = edge.fromRow * GRAPH_ROW_HEIGHT + GRAPH_ROW_HEIGHT / 2;
    const y2 = edge.toRow * GRAPH_ROW_HEIGHT + GRAPH_ROW_HEIGHT / 2;

    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", `M ${cx} ${y1} L ${cx} ${y2}`);
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", edge.color);
    path.setAttribute("stroke-width", "2.2");
    path.setAttribute("stroke-linecap", "round");
    if (edge.isUndoEdge) {
      path.setAttribute("stroke-dasharray", "4 3");
    }
    svg.appendChild(path);
  }

  for (const step of layout.steps) {
    const cy = step.row * GRAPH_ROW_HEIGHT + GRAPH_ROW_HEIGHT / 2;
    const [ring, circle] = createNodeCircles(
      cx,
      cy,
      step.stepId,
      step.color,
      step.stepId === options.selectedStepId,
      step.isActive,
      step.isUndoRepeat,
      () => options.onSelectStep(step.stepId)
    );
    svg.appendChild(ring);
    svg.appendChild(circle);
  }

  return svg;
}

/**
 * Atualiza apenas os anéis e raios dos nós no SVG existente ao trocar o item selecionado,
 * evitando reconstruir todo o DOM e o SVG.
 */
export function updateGraphSvgSelection(
  svg: SVGSVGElement,
  selectedKey: string | null,
  activeKey: string | null
): void {
  svg.querySelectorAll<SVGCircleElement>('circle[data-role="ring"]').forEach((ring) => {
    const key = ring.getAttribute("data-key");
    const isSelected = key === selectedKey;
    const isCurrent = key === activeKey;
    ring.setAttribute("r", isSelected ? "8" : "7");
    ring.setAttribute("opacity", isSelected ? "0.95" : isCurrent ? "0.6" : "0");
  });

  svg.querySelectorAll<SVGCircleElement>('circle[data-role="node"]').forEach((node) => {
    const isSelected = node.getAttribute("data-key") === selectedKey;
    node.setAttribute("r", isSelected ? "5" : "4.2");
  });
}
