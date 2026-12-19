import { useEffect, useState } from "react";

let seq = 0;

type RenderResult = { chart: string } & ({ svg: string } | { error: string });

export function MermaidBlock({ chart }: { chart: string }) {
  const [result, setResult] = useState<RenderResult | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function render() {
      try {
        const { renderChart } = await import("./render-mermaid");
        if (cancelled) return;
        const { svg } = await renderChart(`mermaid-${++seq}`, chart);
        if (!cancelled) setResult({ chart, svg });
      } catch (error) {
        if (!cancelled) setResult({ chart, error: error instanceof Error ? error.message : String(error) });
      }
    }
    void render();
    return () => { cancelled = true; };
  }, [chart]);

  if (result?.chart !== chart) return <div aria-busy="true" className="min-h-12" />;
  if ("error" in result) {
    return (
      <div role="status" className="rounded border border-red-900 bg-red-950/40 p-3 text-xs text-red-300">
        mermaid error: {result.error}
      </div>
    );
  }
  return <div className="overflow-x-auto" dangerouslySetInnerHTML={{ __html: result.svg }} />;
}
