import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ReactFlow,
  Background,
  Controls,
  MiniMap,
  Handle,
  Position,
  useNodesState,
  type Node,
  type Edge,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";

// ── API (mesma origem quando servido em /editor pela engine) ─────────────────
const jget = (p: string) => fetch(p).then((r) => { if (!r.ok) throw new Error(`${p} → ${r.status}`); return r.json(); });

interface BlocoCat { bloco: string; etapa: string; status?: string; icone?: string; descricao?: string; params?: Record<string, unknown>; }
interface FluxoCat { id: string; nome: string; icone?: string; status?: string; usadoPor?: string[]; }
interface NoData { etapa: string; bloco: string; status?: string; params?: Record<string, unknown>; catalogoTools?: string; fluxoRef?: boolean; tools?: { nome: string }[]; onRemove?: (id: string) => void; [key: string]: unknown; }

// ── Nó customizado ────────────────────────────────────────────────────────────
function BlocoNode({ id, data, selected }: NodeProps) {
  const d = data as NoData;
  const [nome, ver] = String(d.bloco).split("@");
  const badge = d.status === "fase-3" ? <span className="badge f3">F3</span> : d.status === "ativo" ? <span className="badge ok">ativo</span> : null;
  return (
    <div className={"rf-node" + (selected ? " sel" : "")}>
      <Handle type="target" position={Position.Left} />
      <div className="hd">
        <span className="etapa">{d.etapa}</span>
        <span className="bloco">{nome}</span>
        <span style={{ color: "var(--dim)", fontSize: 10 }}>@{ver || "1"}</span>
        {badge}
        {d.onRemove && <span className="rm" title="remover" onClick={(e) => { e.stopPropagation(); d.onRemove!(id); }}>×</span>}
      </div>
      <div className="bd">
        {Object.entries(d.params || {}).slice(0, 5).map(([k, v]) => (
          <div key={k}><b>{k}:</b> {String(v)}</div>
        ))}
        {d.catalogoTools && (
          Array.isArray(d.tools)
            ? <div className="tools">{d.tools.length} tools: {d.tools.slice(0, 6).map((t) => <span key={t.nome} className="chip">{t.nome}</span>)}</div>
            : <div className="tools" style={{ color: "var(--warn)" }}>catálogo {d.catalogoTools}</div>
        )}
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}
const nodeTypes = { bloco: BlocoNode };

// ── Edges: cadeia da esquerda para a direita (posição x) ─────────────────────
function edgesPorPosicao(nodes: Node[]): Edge[] {
  const ord = [...nodes].sort((a, b) => a.position.x - b.position.x);
  const es: Edge[] = [];
  for (let i = 0; i < ord.length - 1; i++) {
    es.push({ id: `e-${ord[i].id}-${ord[i + 1].id}`, source: ord[i].id, target: ord[i + 1].id, animated: true });
  }
  return es;
}

const ETAPAS = ["Canal", "Entrada", "Cérebro", "Saída"];
const paramBrowser = () => new URLSearchParams(location.search);

// Bots "executáveis" (formato do secretário) não guardam um pipeline[]; derivamos
// os 4 nós dos campos de runtime para o canvas ter o que mostrar.
function pipelineDeRuntime(def: any): NoData[] {
  const c = def.cerebro || {}, m = c.modelos || {};
  return [
    { etapa: "Canal", bloco: "http-turno@1", status: "ativo", params: { contrato: "POST /turno", auth: def.fonteDados?.auth || "jwt-usuario" } },
    { etapa: "Entrada", bloco: "transcrever-audio@1", status: "ativo", params: { "provedor padrão": def.entrada?.stt?.provedorPadrao, reserva: def.entrada?.stt?.provedorPadrao === "deepgram" ? "elevenlabs (Scribe)" : "deepgram (nova-3)" } },
    { etapa: "Cérebro", bloco: c.bloco || "agente-llm@1", status: "ativo", catalogoTools: c.catalogoTools, params: { "modelo rápido": m.rapido, "modelo pensante": m.pensante, "max tool turns": c.maxToolTurns, temperatura: c.temperatura } },
    { etapa: "Saída", bloco: "sintetizar-voz@1", status: "ativo", params: { provedor: def.saida?.tts?.provedor || "elevenlabs", oralização: "modo v3" } },
  ];
}
const ehExecutavel = (def: any) => !!(def.entrada?.stt?.provedorPadrao && def.cerebro?.modelos?.rapido);

export default function App() {
  const botId = paramBrowser().get("bot") || "";
  const [nodes, setNodes, onNodesChange] = useNodesState<Node>([]);
  const [nome, setNome] = useState("");
  const [blocos, setBlocos] = useState<BlocoCat[]>([]);
  const [fluxos, setFluxos] = useState<FluxoCat[]>([]);
  const [tools, setTools] = useState<{ nome: string }[] | null>(null);
  const [msg, setMsg] = useState<{ t: string; ok?: boolean } | null>(null);
  const idSeq = useRef(0);

  const removerNo = useCallback((id: string) => {
    setNodes((ns) => ns.filter((n) => n.id !== id));
  }, [setNodes]);

  // Carrega bot + paleta
  useEffect(() => {
    if (!botId) return;
    (async () => {
      const [def, cat, flx] = await Promise.all([
        jget(`/definicao/${botId}`),
        jget(`/blocos`).catch(() => []),
        jget(`/fluxos`).catch(() => []),
      ]);
      setNome(def.nome || botId);
      setBlocos(cat);
      setFluxos(flx);
      // Pipeline: o salvo, ou derivado do runtime (bots do tipo secretário).
      const pipe: NoData[] = (def.pipeline && def.pipeline.length)
        ? def.pipeline
        : (ehExecutavel(def) ? pipelineDeRuntime(def) : []);
      // tools do cérebro (se algum nó referencia catálogo)
      let toolsCat: { nome: string }[] | null = null;
      const temCat = pipe.some((p: NoData) => p.catalogoTools);
      if (temCat) toolsCat = await jget(`/catalogo-tools/tools-gestao`).catch(() => null);
      setTools(toolsCat);

      const layout = def.layout || {};
      const ns: Node[] = pipe.map((p, i) => {
        idSeq.current = i + 1;
        return {
          id: `n${i}`,
          type: "bloco",
          position: layout[i] || { x: 60 + i * 300, y: 120 },
          data: { ...p, tools: p.catalogoTools ? toolsCat ?? undefined : undefined, onRemove: removerNo },
        };
      });
      setNodes(ns);
    })().catch((e) => setMsg({ t: String(e.message || e) }));
  }, [botId, removerNo, setNodes]);

  const edges = useMemo(() => edgesPorPosicao(nodes), [nodes]);

  // Adicionar da paleta
  const addBloco = (b: BlocoCat) => {
    const i = idSeq.current++;
    const maxX = nodes.reduce((m, n) => Math.max(m, n.position.x), -200);
    const data: NoData = {
      etapa: b.etapa, bloco: b.bloco, status: b.status, params: { ...(b.params || {}) }, onRemove: removerNo,
    };
    if (b.bloco.startsWith("agente-llm")) { data.catalogoTools = "tools-gestao"; data.tools = tools ?? undefined; }
    setNodes((ns) => ns.concat({ id: `n${i}`, type: "bloco", position: { x: maxX + 300, y: 120 }, data }));
  };
  const addFluxo = (f: FluxoCat) => {
    const i = idSeq.current++;
    const maxX = nodes.reduce((m, n) => Math.max(m, n.position.x), -200);
    const data: NoData = {
      etapa: "Fluxo padrão", bloco: f.id, status: f.status, fluxoRef: true,
      params: { compartilhado: "sim", "usado por": `${(f.usadoPor || []).length} bots` }, onRemove: removerNo,
    };
    setNodes((ns) => ns.concat({ id: `n${i}`, type: "bloco", position: { x: maxX + 300, y: 260 }, data }));
  };

  // Salvar
  const salvar = async () => {
    setMsg({ t: "salvando…" });
    const ord = [...nodes].sort((a, b) => a.position.x - b.position.x);
    const pipeline = ord.map((n) => {
      const d = n.data as NoData;
      const item: Record<string, unknown> = { etapa: d.etapa, bloco: d.bloco, status: d.status, params: d.params || {} };
      if (d.catalogoTools) item.catalogoTools = d.catalogoTools;
      if (d.fluxoRef) item.fluxoRef = true;
      return item;
    });
    const fluxosRef = pipeline.filter((p) => p.fluxoRef).map((p) => p.bloco as string);
    const limpo = pipeline.map(({ fluxoRef, ...r }) => r);
    const layout: Record<number, { x: number; y: number }> = {};
    ord.forEach((n, i) => { layout[i] = { x: Math.round(n.position.x), y: Math.round(n.position.y) }; });
    try {
      const r = await fetch(`/definicao/${botId}`, {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ pipeline: limpo, fluxos: fluxosRef, layout }),
      });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.status);
      setMsg({ t: "salvo!", ok: true });
    } catch (e: any) { setMsg({ t: e.message || String(e) }); }
  };

  if (!botId) {
    return <div className="empty">Abra com <code>?bot=&lt;id&gt;</code> — ex.: <a href="/">volte à galeria</a> e clique em um funcionário.</div>;
  }

  const grupos = ETAPAS.map((et) => ({ et, itens: blocos.filter((b) => b.etapa === et) })).filter((g) => g.itens.length);

  return (
    <div className="app">
      <div className="top">
        <h1>🎨 Lyra — Editor</h1>
        <span className="sub">{nome}</span>
        <div className="tabs">
          <span className="tab on">🎨 Canvas</span>
          <a className="tab" href={`/#/bot/${botId}`}>📋 Detalhes</a>
        </div>
        <div className="spacer" />
        {msg && <span className={"msg " + (msg.ok ? "ok" : msg.t === "salvando…" ? "" : "bad")}>{msg.t}</span>}
        <a className="btn ghost" href="/" style={{ padding: "8px 14px" }}>Galeria</a>
        <button className="btn" onClick={salvar}>Salvar</button>
      </div>
      <div className="body">
        <div className="palette">
          <div className="pal-sec">Blocos</div>
          {grupos.map((g) => (
            <div key={g.et}>
              <div className="pal-grp">{g.et}</div>
              {g.itens.map((b) => (
                <div key={b.bloco} className="pal-item" onClick={() => addBloco(b)} title={b.descricao}>
                  <span>{b.icone || "▫️"}</span>
                  <span>{b.bloco.split("@")[0]}</span>
                  {b.status === "fase-3" && <span className="f3">F3</span>}
                </div>
              ))}
            </div>
          ))}
          <div className="pal-sec" style={{ marginTop: 16 }}>Fluxos padrões</div>
          {fluxos.map((f) => (
            <div key={f.id} className="pal-item" onClick={() => addFluxo(f)} title={f.nome}>
              <span>{f.icone || "🧩"}</span>
              <span>{f.nome}</span>
            </div>
          ))}
        </div>
        <div className="canvas">
          <ReactFlow
            nodes={nodes}
            edges={edges}
            onNodesChange={onNodesChange}
            nodeTypes={nodeTypes}
            fitView
            proOptions={{ hideAttribution: true }}
          >
            <Background color="#17212f" gap={22} />
            <Controls />
            <MiniMap nodeColor={() => "#1e2a3d"} maskColor="rgba(10,14,20,.7)" />
          </ReactFlow>
        </div>
      </div>
    </div>
  );
}
