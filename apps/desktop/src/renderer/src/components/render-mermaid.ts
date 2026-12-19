import mermaid from "mermaid";

mermaid.initialize({
  startOnLoad: false,
  theme: "dark",
  securityLevel: "strict",
  fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
});

export function renderChart(id: string, chart: string) {
  return mermaid.render(id, chart);
}
