// ══════════════════════════════════════════════════════════════
// Dashboard pública CPlug Suporte — estado, filtros e renderização.
// Dados: tabelas agg_* do Supabase (janela móvel = JANELA_DIAS do sync).
// ══════════════════════════════════════════════════════════════

(() => {
  // Período com que a dashboard abre (e para onde "Limpar" e o logout voltam). É "ontem" porque
  // a regra combinada com os usuários é "dados até o dia anterior": o sync diário publica cedo e
  // o dia corrente só tem dado depois de um sync manual. O atalho "Hoje" continua disponível
  // justamente para esses syncs manuais.
  const PRESET_PADRAO = "ontem";

  const estado = {
    dados: null,
    perfil: null,      // {is_gestor, agent_id, agent_name, email} — define gestão vs analista
    metricaDia: "volume",   // indicador plotado no card "Indicadores por dia"
    preset: PRESET_PADRAO,  // hoje | ontem | semana (dom→hoje) | semana-passada (dom–sáb fechada)
                       // | mes (dia 1→hoje) | mes-passado (mês fechado) — âncora = hoje (BRT)
    range: null,       // {inicio, fim} quando período personalizado ativo
    fila: ["todas"],   // seleção PENDENTE. ARRAY = filas (multi, somadas); STRING = tag:/orig:/eu
    filaAplicada: ["todas"],   // seleção de fato aplicada — é ESTA que os renders leem.
                               // Marcar um item só mexe em `fila`; o botão "Aplicar" copia
                               // pendente → aplicada e re-renderiza UMA vez (evita re-render
                               // a cada clique quando se escolhe várias filas/tags/origens).

    secao: "performance",
    rankingSort: { col: "score", dir: "desc" },  // ordenação da tabela de ranking (gestão)
    temaSort: { col: "pares", dir: "desc" },     // ordenação do top de assuntos reincidentes
    catSort: { col: "volume", dir: "desc" },     // ordenação das tabelas de "Por Categoria"
    rankingView: "fila",                         // "fila" (2 categorias) | "geral" (todo o Suporte)
    catView: "geral",                            // Por Categoria: "geral" (todas) | "fila" (Est+Conv / Especializado)
    mostrarEncerramentos: false,                 // preferência do navegador (localStorage), não vai pro banco
    rankingRows: [],                             // analistas agregados do período (p/ re-ordenar/exportar)
    rankingPorTime: {},                          // {est_conv:[], especializado:[]} já ordenados e sem quem ficou fora do piso
    // seleção PENDENTE dos filtros de tickets (servicos/pesos = campos personalizados do Octadesk)
    tkt: { forms: [], statuses: [], analistas: [], servicos: [], pesos: [], issue: "todos", porFechamento: false },
    // filtros de fato aplicados (a query usa este)
    tktAplicado: { forms: [], statuses: [], analistas: [], servicos: [], pesos: [], issue: "todos", porFechamento: false },
    tktPeriodoAplicado: null,                    // {inicio, fim} do último "Aplicar" (período também espera o botão)
    tktExport: { forms: [], ranking: [] },                              // último resultado p/ CSV
  };

  // Papel: analista = logado, autorizado, MAS não-gestão (vê só os próprios dados).
  const ehAnalista = () => !!(estado.perfil && !estado.perfil.is_gestor);
  // Fontes de categorias/horas que trocam para as RPCs por-analista no modo analista
  // (mesma forma de retorno → os renders são reaproveitados sem alteração).
  const fonteCategorias = (ini, fim, membros) =>
    ehAnalista() ? API.categoriasPeriodoAnalista(ini, fim) : API.categoriasPeriodo(membros, ini, fim);
  const fonteChatsHora = (ini, fim, membros) =>
    ehAnalista() ? API.chatsHoraPeriodoAnalista(ini, fim) : API.chatsHoraPeriodo(membros, ini, fim);

  const charts = {};   // registry de instâncias Chart.js

  const $ = (id) => document.getElementById(id);

  Chart.defaults.font = { family: "Inter", size: 11 };
  // Cores de tema dos gráficos: lidas das variáveis CSS (--grid / --chart-text) para
  // acompanhar claro/escuro. Reaplicadas a cada render() e no toggle (window.onThemeChange).
  const cssVar = (nome, fb) => getComputedStyle(document.documentElement).getPropertyValue(nome).trim() || fb;
  // Escapa string vinda do banco antes de injetar via innerHTML (defesa contra XSS).
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  let GRID = "rgba(255,255,255,0.05)";
  let CHART_TEXT = "#8893aa";
  function aplicarTemaCharts() {
    GRID = cssVar("--grid", "rgba(255,255,255,0.05)");
    CHART_TEXT = cssVar("--chart-text", "#8893aa");
    Chart.defaults.color = CHART_TEXT;
  }
  aplicarTemaCharts();

  function novoChart(id, cfg) {
    const el = $(id);
    if (!el) return;   // canvas ausente no HTML (layout enxuto) → ignora
    if (charts[id]) charts[id].destroy();
    charts[id] = new Chart(el, cfg);
  }

  // Plugin inline (sem dependência externa): escreve o valor acima de cada barra.
  const rotuloBarras = {
    id: "rotuloBarras",
    afterDatasetsDraw(chart) {
      const meta = chart.getDatasetMeta(0);
      if (!meta || !meta.data) return;
      const ctx = chart.ctx;
      const cor = getComputedStyle(document.documentElement).getPropertyValue("--text").trim() || "#e6ebf5";
      ctx.save();
      ctx.font = "600 11px system-ui, -apple-system, sans-serif";
      ctx.fillStyle = cor;
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      meta.data.forEach((bar, i) => {
        const v = chart.data.datasets[0].data[i];
        if (!v) return;   // não rotula zero/nulo
        ctx.fillText(Number(v).toLocaleString("pt-BR"), bar.x, bar.y - 4);
      });
      ctx.restore();
    },
  };

  // Idem, mas rotula TODAS as barras (datasets agrupados) — valor arredondado.
  const rotuloBarrasGrupo = {
    id: "rotuloBarrasGrupo",
    afterDatasetsDraw(chart) {
      const ctx = chart.ctx;
      const cor = getComputedStyle(document.documentElement).getPropertyValue("--text").trim() || "#e6ebf5";
      ctx.save();
      ctx.font = "600 10px system-ui, -apple-system, sans-serif";
      ctx.fillStyle = cor;
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      chart.data.datasets.forEach((ds, di) => {
        const meta = chart.getDatasetMeta(di);
        if (!meta || meta.hidden || !meta.data) return;
        meta.data.forEach((bar, i) => {
          const v = ds.data[i];
          if (v == null) return;
          ctx.fillText(Math.round(v).toLocaleString("pt-BR"), bar.x, bar.y - 3);
        });
      });
      ctx.restore();
    },
  };

  // Valor DENTRO da barra (barras agrupadas). Usado nos histogramas de Peso: com 3 datasets
  // por faixa, rótulo em cima briga com a barra vizinha; dentro, cada número fica colado no
  // seu dono. Barra baixa demais (< 16px) não comporta o texto → cai para cima dela.
  // A cor do texto vem da luminância da própria barra, senão some no violeta escuro.
  const rotuloDentroBarra = {
    id: "rotuloDentroBarra",
    // `options.plugins.rotuloDentroBarra.fmt` troca a formatação (p/ duração ou %); sem ela,
    // número inteiro — que é o que os histogramas de peso/serviço esperam.
    afterDatasetsDraw(chart, _args, opcoes) {
      const fmt = (opcoes && opcoes.fmt) || ((v) => Math.round(v).toLocaleString("pt-BR"));
      const ctx = chart.ctx;
      const corFora = getComputedStyle(document.documentElement).getPropertyValue("--text").trim() || "#e6ebf5";
      // Luminância perceptual. Aceita #rrggbb e #rrggbbaa (o alfa é ignorado de propósito:
      // barra translúcida sobre o card escuro fica MAIS escura, então segue pedindo texto claro).
      const claro = (hex) => {
        const h = String(hex || "").replace("#", "").slice(0, 6);
        if (h.length !== 6) return true;
        const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
        return (0.299 * r + 0.587 * g + 0.114 * b) > 150;
      };
      ctx.save();
      ctx.font = "700 11px system-ui, -apple-system, sans-serif";
      ctx.textAlign = "center";
      chart.data.datasets.forEach((ds, di) => {
        const meta = chart.getDatasetMeta(di);
        if (!meta || meta.hidden || !meta.data) return;
        // Gráfico MISTO (barra + linha, como o card "Escalado errado"): a linha tem o
        // rotuloPontos dela. Sem esta guarda, o valor da linha sairia aqui como se fosse
        // contagem de barra — e `bar.base` não existe em ponto, então cairia sempre no
        // ramo "não cabe". Em gráfico só de barras, meta.type é 'bar' e nada muda.
        if (meta.type && meta.type !== "bar") return;
        meta.data.forEach((bar, i) => {
          // Cor POR BARRA: quando backgroundColor é array (semanas parciais), ler do dataset
          // daria a string inteira e o contraste sairia errado em todas as barras.
          const corBarra = (bar.options && bar.options.backgroundColor) || ds.backgroundColor;
          const dentro = claro(corBarra) ? "#0a0f1e" : "#ffffff";
          const v = ds.data[i];
          if (v == null) return;
          const cabe = (bar.base - bar.y) >= 16;
          ctx.fillStyle = cabe ? dentro : corFora;
          ctx.textBaseline = cabe ? "top" : "bottom";
          ctx.fillText(fmt(v), bar.x, cabe ? bar.y + 4 : bar.y - 3);
        });
      });
      ctx.restore();
    },
  };

  // Rótulo para barra HORIZONTAL EMPILHADA (indexAxis:'y'). Dois trabalhos:
  //  1) o valor DENTRO de cada segmento, só quando o texto cabe na LARGURA dele. Diferente do
  //     rotuloDentroBarra (vertical), aqui NÃO existe "cair para fora": num empilhado, fora é
  //     dentro do vizinho. Segmento estreito fica sem número — está no tooltip.
  //  2) um texto livre na PONTA direita da barra, vindo de
  //     options.plugins.rotuloBarraH.pontas[i] = {texto, alerta, prefixo}. `prefixo` (o total)
  //     só entra quando a barra inteira é fina demais p/ qualquer número dentro — senão um tipo
  //     de 1 ticket não mostraria número nenhum.
  const rotuloBarraH = {
    id: "rotuloBarraH",
    afterDatasetsDraw(chart, _args, opcoes) {
      const ctx = chart.ctx;
      const raiz = getComputedStyle(document.documentElement);
      const corFora = raiz.getPropertyValue("--text").trim() || "#e6ebf5";
      const corAlerta = raiz.getPropertyValue("--warn").trim() || "#f2b544";
      const claro = (hex) => {
        const h = String(hex || "").replace("#", "");
        if (h.length !== 6) return true;
        const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
        return (0.299 * r + 0.587 * g + 0.114 * b) > 150;
      };
      const FOLGA = 10, ALTURA_MIN = 14;
      const pontas = [];   // x da ponta de cada barra (maior x entre os datasets VISÍVEIS)
      ctx.save();
      ctx.font = "700 11px system-ui, -apple-system, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      chart.data.datasets.forEach((ds, di) => {
        if (!chart.isDatasetVisible(di)) return;
        const meta = chart.getDatasetMeta(di);
        if (!meta || !meta.data) return;
        const dentro = claro(ds.backgroundColor) ? "#0a0f1e" : "#ffffff";
        meta.data.forEach((bar, i) => {
          pontas[i] = Math.max(pontas[i] == null ? -Infinity : pontas[i], bar.x);
          const v = ds.data[i];
          if (!v) return;                                 // 0/null não recebe rótulo
          if ((bar.height || 99) < ALTURA_MIN) return;     // horizontal: height = espessura
          const txt = Math.round(v).toLocaleString("pt-BR");
          if (Math.abs(bar.x - bar.base) < ctx.measureText(txt).width + FOLGA) return;
          ctx.fillStyle = dentro;
          ctx.fillText(txt, (bar.base + bar.x) / 2, bar.y);
        });
      });
      const lista = (opcoes && opcoes.pontas) || [];
      const meta0 = chart.getDatasetMeta(0);
      const x0 = chart.scales.x.getPixelForValue(0);
      ctx.font = "600 11px system-ui, -apple-system, sans-serif";
      ctx.textAlign = "left";
      lista.forEach((p, i) => {
        const bar = meta0 && meta0.data && meta0.data[i];
        if (!p || !p.texto || !bar || pontas[i] == null) return;
        const estreita = p.prefixo != null
          && (pontas[i] - x0) < ctx.measureText(String(p.prefixo)).width + FOLGA;
        ctx.fillStyle = p.alerta ? corAlerta : corFora;
        ctx.fillText((estreita ? `${p.prefixo} · ` : "") + p.texto + (p.alerta ? " ⚠" : ""),
                     pontas[i] + 6, bar.y);
      });
      ctx.restore();
    },
  };

  // Valor em cima de cada ponto da linha. SÓ quando há poucos pontos (`maxPontos`): num mês
  // inteiro seriam 60 números em cima da linha e vira borrão — aí o tooltip continua sendo o
  // caminho. Cada série escreve na SUA cor e em lado oposto (1ª acima, 2ª abaixo), senão os
  // dois números se encavalam quando as linhas se aproximam.
  const rotuloPontos = {
    id: "rotuloPontos",
    afterDatasetsDraw(chart, _args, opcoes) {
      const max = (opcoes && opcoes.maxPontos) || 12;
      if ((chart.data.labels || []).length > max) return;
      // `fmt` troca a formatação (p/ % ou duração), como no rotuloDentroBarra; sem ela,
      // inteiro — que é o que a evolução diária espera.
      const fmt = (opcoes && opcoes.fmt) || ((v) => Math.round(v).toLocaleString("pt-BR"));
      const ehLinha = (di) => {
        const m = chart.getDatasetMeta(di);
        return !!m && (!m.type || m.type === "line");
      };
      // Com UMA linha só (gráfico misto), nada em cima dela p/ encavalar: o rótulo vai
      // sempre ACIMA. Com duas ou mais, mantém o alternado — que é o que impede os números
      // de se encavalarem quando as séries se aproximam.
      const umaLinha = chart.data.datasets.filter((_, di) => ehLinha(di)).length === 1;
      // `halo` (opt-in) contorna o número antes de pintá-lo. Serve para gráfico misto em que
      // a linha passa POR DENTRO das barras: sem ele, a taxa em âmbar escuro cai sobre o
      // verde da barra e quase some. Os gráficos de uma série só não passam `halo` e seguem
      // desenhando exatamente como antes.
      const halo = opcoes && opcoes.halo;
      const ctx = chart.ctx;
      ctx.save();
      ctx.font = "700 10px system-ui, -apple-system, sans-serif";
      ctx.textAlign = "center";
      ctx.lineJoin = "round";
      ctx.miterLimit = 2;
      chart.data.datasets.forEach((ds, di) => {
        const meta = chart.getDatasetMeta(di);
        if (!meta || meta.hidden || !meta.data) return;
        // Gráfico MISTO: as barras têm o rotuloDentroBarra delas (ver a guarda gêmea lá).
        if (!ehLinha(di)) return;
        const acima = umaLinha || di === 0;
        ctx.fillStyle = ds.borderColor || "#e6ebf5";
        meta.data.forEach((pt, i) => {
          const v = ds.data[i];
          if (v == null) return;
          // Ponto colado no TOPO da área (taxa de 100%, pico da série): o rótulo acima
          // sairia do gráfico e pisaria na legenda — então ele desce para dentro.
          const cima = acima && (pt.y - 12) > chart.chartArea.top;
          ctx.textBaseline = cima ? "bottom" : "top";
          const txt = fmt(v);
          const y = pt.y + (cima ? -7 : 9);
          if (halo) {
            ctx.lineWidth = 3;
            ctx.strokeStyle = halo;
            ctx.strokeText(txt, pt.x, y);
          }
          ctx.fillText(txt, pt.x, y);
        });
      });
      ctx.restore();
    },
  };

  // Total no miolo do gráfico de rosca (o vazio do `cutout` estava sobrando). Soma só as
  // fatias VISÍVEIS, então esconder uma pela legenda recalcula o número.
  const totalNoMiolo = {
    id: "totalNoMiolo",
    afterDatasetsDraw(chart, _args, opcoes) {
      const meta = chart.getDatasetMeta(0);
      const arco = meta && meta.data && meta.data[0];
      if (!arco) return;
      const dados = (chart.data.datasets[0] || {}).data || [];
      const total = dados.reduce((a, v, i) => a + (chart.getDataVisibility(i) ? Number(v) || 0 : 0), 0);
      const raiz = getComputedStyle(document.documentElement);
      const ctx = chart.ctx;
      ctx.save();
      ctx.textAlign = "center";
      ctx.fillStyle = raiz.getPropertyValue("--text").trim() || "#e6ebf5";
      ctx.font = "700 20px system-ui, -apple-system, sans-serif";
      ctx.textBaseline = "bottom";
      ctx.fillText(total.toLocaleString("pt-BR"), arco.x, arco.y + 2);
      ctx.fillStyle = raiz.getPropertyValue("--muted").trim() || "#8893aa";
      ctx.font = "600 10px system-ui, -apple-system, sans-serif";
      ctx.textBaseline = "top";
      ctx.fillText((opcoes && opcoes.rotulo) || "total", arco.x, arco.y + 5);
      ctx.restore();
    },
  };

  // ── Período selecionado ──
  // fim = último dia com dados; início = fim - dias + 1 (ou início da janela).
  function periodo() {
    const dias = estado.dados.chatsDia.map((r) => r.dia).sort();
    if (!dias.length) return null;
    const maxDia = dias[dias.length - 1];
    const minDia = dias[0];
    // Período personalizado (data inicial/final), clampado à janela de dados.
    if (estado.range) {
      let { inicio, fim } = estado.range;
      if (inicio < minDia) inicio = minDia;
      if (fim > maxDia) fim = maxDia;
      if (fim < inicio) return null;
      return { inicio, fim, minDia };
    }
    // Presets ancorados em HOJE (horário de Brasília, UTC-3 — casa com o "dia" BRT dos
    // dados, independente do fuso do navegador). Semana = domingo→hoje; mês = dia 1→hoje
    // (to-date). NÃO usa o último dia com dados como âncora: senão "Ontem" viraria
    // anteontem e "Essa semana" começaria num domingo isolado quando o sync atrasa.
    // Dias ainda sem dados simplesmente somam 0 — não distorcem a comparação.
    const iso = (dt) => `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
    const brt = new Date(Date.now() - 3 * 3600 * 1000);   // "agora" em BRT
    const ref = new Date(Date.UTC(brt.getUTCFullYear(), brt.getUTCMonth(), brt.getUTCDate()));  // meia-noite de hoje (BRT)
    let ini = new Date(ref), fim = new Date(ref);
    if (estado.preset === "ontem") {
      ini.setUTCDate(ini.getUTCDate() - 1); fim = new Date(ini);
    } else if (estado.preset === "semana") {
      ini.setUTCDate(ini.getUTCDate() - ref.getUTCDay());   // volta ao domingo (getUTCDay: 0=dom)
    } else if (estado.preset === "semana-passada") {
      // Semana anterior FECHADA: domingo→sábado (não to-date). Do domingo desta semana
      // volta 7 dias (= domingo passado) e o fim é o sábado seguinte a ele.
      ini.setUTCDate(ini.getUTCDate() - ref.getUTCDay() - 7);
      fim = new Date(ini); fim.setUTCDate(fim.getUTCDate() + 6);
    } else if (estado.preset === "mes") {
      ini = new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), 1));
    } else if (estado.preset === "mes-passado") {
      // Mês anterior FECHADO: dia 1 → último dia (dia 0 do mês atual devolve o último do anterior).
      ini = new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth() - 1, 1));
      fim = new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), 0));
    }                                                        // "hoje": ini = fim = hoje
    let inicio = iso(ini);
    const fimS = iso(fim);
    if (inicio < minDia) inicio = minDia;   // piso da janela de 120 dias
    if (fimS < inicio) return null;
    return { inicio, fim: fimS, minDia };
  }

  function periodoAnterior(p) {
    const dur = (new Date(p.fim) - new Date(p.inicio)) / 86400000 + 1;
    const fimAnt = new Date(p.inicio + "T00:00:00");
    fimAnt.setDate(fimAnt.getDate() - 1);
    const iniAnt = new Date(fimAnt);
    iniAnt.setDate(iniAnt.getDate() - dur + 1);
    const inicio = iniAnt.toISOString().slice(0, 10);
    const fim = fimAnt.toISOString().slice(0, 10);
    if (inicio < p.minDia) return null;  // período anterior não cabe na janela
    return { inicio, fim };
  }

  const entre = (v, ini, fim) => v >= ini && v <= fim;

  function mesesDoPeriodo(p) {
    // 1º dia dos meses que intersectam o período
    const meses = new Set();
    const d = new Date(p.inicio + "T00:00:00");
    d.setDate(1);
    while (d.toISOString().slice(0, 10) <= p.fim) {
      meses.add(d.toISOString().slice(0, 10));
      d.setMonth(d.getMonth() + 1);
    }
    return meses;
  }

  // ── Filas combinadas ──
  // Cada fila-base soma sua versão "Plantão" (ex.: "Estendido" = estendido +
  // estendido-plantao). 'todas' e 'plantao' (Plantão Geral) ficam isolados.
  // Base e plantão têm aliases distintos no banco → conjuntos DISJUNTOS, então
  // somar nunca duplica contagem.
  const CAMPOS_CHATS_DIA = [
    "volume_atendido", "total_transferidos", "total_fechados", "fechados_sem_atender",
    "tme_soma_seg", "tme_n", "tma_soma_seg", "tma_n",
    "csat_respondidos", "csat_satisfeitos", "csat_soma_score", "csat_n",
    "resolvidos_sim", "resolvidos_total",
  ];

  function construirGruposFila() {
    const label = new Map();
    for (const r of estado.dados.chatsDia)
      if (!label.has(r.fila_slug)) label.set(r.fila_slug, r.fila_label);
    const ordena = (arr) => arr.sort((a, b) => label.get(a).localeCompare(label.get(b), "pt-BR"));
    const grupos = [];

    // Filas (slug sem prefixo). Pareia base + -plantao ("X (+Plantão)").
    if (label.has("todas"))
      grupos.push({ slug: "todas", label: "Todas as filas", membros: ["todas"], dim: "fila" });
    const bases = ordena([...label.keys()].filter(
      (s) => !s.includes(":") && s !== "todas" && s !== "plantao" && !s.endsWith("-plantao")));
    for (const base of bases) {
      const membros = [base];
      let lbl = label.get(base);
      if (label.has(base + "-plantao")) { membros.push(base + "-plantao"); lbl += " (+Plantão)"; }
      grupos.push({ slug: base, label: lbl, membros, dim: "fila" });
    }

    // Tags (tag:*) e Origem (orig:*) — independentes, sem combinação (membro único).
    for (const s of ordena([...label.keys()].filter((s) => s.startsWith("tag:"))))
      grupos.push({ slug: s, label: label.get(s), membros: [s], dim: "tag" });
    for (const s of ordena([...label.keys()].filter((s) => s.startsWith("orig:"))))
      grupos.push({ slug: s, label: label.get(s), membros: [s], dim: "origem" });

    return grupos;
  }

  // Aceita um slug único (fila/tag/origem) OU um array de slugs de fila (multi-seleção):
  // devolve a UNIÃO dos membros (fila_slugs crus), sem duplicar. Base e plantão de cada fila
  // são conjuntos disjuntos no banco, então somar filas nunca conta o mesmo chat duas vezes.
  function membrosDaFila(sel) {
    const slugs = Array.isArray(sel) ? sel : [sel];
    const out = new Set();
    for (const slug of slugs) {
      const g = (estado.gruposFila || []).find((x) => x.slug === slug);
      (g ? g.membros : [slug]).forEach((m) => out.add(m));
    }
    return [...out];
  }

  // Linhas diárias da fila (somando os membros do grupo) — uma linha por dia.
  function linhasFilaPorDia(slug, ini, fim) {
    const membros = new Set(membrosDaFila(slug));
    const porDia = new Map();
    for (const r of estado.dados.chatsDia) {
      if (!membros.has(r.fila_slug) || !entre(r.dia, ini, fim)) continue;
      let acc = porDia.get(r.dia);
      if (!acc) {
        acc = { dia: r.dia, fila_slug: Array.isArray(slug) ? "sel" : slug };
        for (const c of CAMPOS_CHATS_DIA) acc[c] = 0;
        porDia.set(r.dia, acc);
      }
      for (const c of CAMPOS_CHATS_DIA) acc[c] += Number(r[c]) || 0;
    }
    return [...porDia.values()].sort((a, b) => (a.dia < b.dia ? -1 : 1));
  }

  // ══════════════ PERFORMANCE ══════════════

  // Acionamentos por dia (dom→sáb). SÓ nos filtros de semana: em Hoje/Ontem seria uma barra
  // só, e em Mês ainda não foi decidido se é total ou média por dia da semana. Lê das mesmas
  // `linhas` que os KPIs já usam (agg_chats_dia em memória) — zero consulta nova e segue o
  // filtro de fila/tag/origem de graça.
  const DIAS_SEMANA = ["Domingo", "Segunda", "Terça", "Quarta", "Quinta", "Sexta", "Sábado"];
  // Um indicador por vez (abas no topo do card). `val` recebe o retorno de KPIS.kpisChats do dia,
  // então as barras seguem as MESMAS fórmulas dos cards do topo. Cores = as dos KPI cards.
  // Duração é plotada em MINUTOS (número comparável) e rotulada com fmtDuracao.
  const METRICAS_DIA = {
    volume:      { rot: "Acionamentos", cor: "#4f7cf7", suf: "",
                   val: (k) => k.volume, fmt: (v) => KPIS.fmtInt(v) },
    tme:         { rot: "TME", cor: "#22d3ee", suf: "min",
                   val: (k) => (k.tmeSeg == null ? null : k.tmeSeg / 60), fmt: (v) => KPIS.fmtDuracao(v * 60) },
    tma:         { rot: "TMA", cor: "#14b8a6", suf: "min",
                   val: (k) => (k.tmaSeg == null ? null : k.tmaSeg / 60), fmt: (v) => KPIS.fmtDuracao(v * 60) },
    abandono:    { rot: "Abandono", cor: "#f87171", suf: "%",
                   val: (k) => k.abandonoPct, fmt: (v) => KPIS.fmtPct(v) },
    engajamento: { rot: "Engajamento", cor: "#a78bfa", suf: "%",
                   val: (k) => k.engajamentoPct, fmt: (v) => KPIS.fmtPct(v) },
    csat:        { rot: "CSAT", cor: "#34d399", suf: "%",
                   val: (k) => k.csatPct, fmt: (v) => KPIS.fmtPct(v) },
    resolvidos:  { rot: "Resolvidos", cor: "#818cf8", suf: "%",
                   val: (k) => k.resolvidosPct, fmt: (v) => KPIS.fmtPct(v) },
  };
  let dadosVolumeDia = null;   // último {linhas, p} — p/ redesenhar ao trocar de indicador
  function renderVolumeDia(linhas, p) {
    const grid = $("gridVolumeDia");
    if (!grid) return;
    // Período personalizado (estado.range) fica de fora: pode ter qualquer tamanho.
    const porDia = estado.preset === "semana" || estado.preset === "semana-passada";
    const porSemana = estado.preset === "mes" || estado.preset === "mes-passado";
    grid.hidden = estado.range || !(porDia || porSemana);
    if (grid.hidden) return;

    // ── Grupos do eixo: um por DIA (filtros de semana) ou um por SEMANA dom→sáb (filtros de
    // mês). O laço anda dia a dia pelo CALENDÁRIO, não pelas linhas do banco: assim um dia sem
    // dado ainda conta para o tamanho da semana (é o que permite detectar semana parcial), e
    // dia futuro não entra (o laço para em p.fim).
    const iso = (dt) => dt.toISOString().slice(0, 10);
    const porDiaMap = new Map(linhas.map((r) => [r.dia, r]));
    const grupos = [];
    const d = new Date(p.inicio + "T00:00:00Z");
    const fimDt = new Date(p.fim + "T00:00:00Z");
    while (d <= fimDt) {
      const dia = iso(d), row = porDiaMap.get(dia) || null, dow = d.getUTCDay();
      if (porDia) {
        grupos.push({ ini: dia, fim: dia, dow, dias: 1, rows: row ? [row] : [] });
      } else {
        const dom = new Date(d); dom.setUTCDate(dom.getUTCDate() - dow);   // domingo da semana
        const chave = iso(dom);
        let g = grupos[grupos.length - 1];
        if (!g || g.chave !== chave) { g = { chave, ini: dia, fim: dia, dias: 0, rows: [] }; grupos.push(g); }
        g.fim = dia; g.dias += 1;
        if (row) g.rows.push(row);
      }
      d.setUTCDate(d.getUTCDate() + 1);
    }
    // Semana com menos de 7 dias DENTRO do mês: começo/fim de mês e o mês em curso.
    grupos.forEach((g) => { g.parcial = !porDia && g.dias < 7; });

    dadosVolumeDia = { linhas, p };   // p/ o clique nas abas redesenhar sem ir ao banco
    const m = METRICAS_DIA[estado.metricaDia] || METRICAS_DIA.volume;
    const titulo = $("tituloVolumeDia");
    if (titulo) titulo.textContent = porDia ? "Indicadores por dia" : "Indicadores por semana";

    const kPeriodo = KPIS.kpisChats(linhas);
    const vPeriodo = m.val(kPeriodo);
    const parciais = grupos.filter((g) => g.parcial).length;
    const sub = $("subVolumeDia");
    if (sub) sub.textContent = grupos.length
      ? `${KPIS.fmtDiaCurto(p.inicio)} a ${KPIS.fmtDiaCurto(p.fim)}`
        + ` · ${m.rot} no período: ${vPeriodo == null ? "—" : m.fmt(vPeriodo)}`
        + ` · ${filaLabel(estado.filaAplicada)}`
        + (parciais ? ` · ${parciais} semana(s) parcial(is), em tom mais claro` : "")
      : "Sem dias no período";

    // ~110px por rótulo é o que "Domingo - 11/10" ocupa a 11px; abaixo disso, 2 linhas.
    const larguraCanvas = (($("chartVolumeDia") || {}).parentElement || {}).clientWidth || 0;
    const umaLinha = larguraCanvas >= grupos.length * 110;
    const rotulo = (g) => {
      if (porDia) {
        const nome = DIAS_SEMANA[g.dow], data = KPIS.fmtDiaCurto(g.ini);
        return umaLinha ? `${nome} - ${data}` : [nome, data];
      }
      const faixa = `${KPIS.fmtDiaCurto(g.ini)} a ${KPIS.fmtDiaCurto(g.fim)}`;
      return g.parcial ? [faixa, `${g.dias} dias`] : faixa;
    };
    const valores = grupos.map((g) => (g.rows.length ? m.val(KPIS.kpisChats(g.rows)) : null));
    // Semana parcial com a mesma cor, só que apagada + contorno: continua comparável no olho,
    // mas avisa que aquela barra não cobre 7 dias.
    const fundo = grupos.map((g) => (g.parcial ? m.cor + "59" : m.cor));

    novoChart("chartVolumeDia", {
      type: "bar",
      data: {
        labels: grupos.map(rotulo),
        datasets: [{ data: valores, backgroundColor: fundo,
                     borderColor: m.cor, borderWidth: grupos.map((g) => (g.parcial ? 1 : 0)),
                     borderRadius: 7, borderSkipped: false, maxBarThickness: 64 }],
      },
      options: (() => {
        const o = opts({ y: { beginAtZero: true, grace: "12%",
          ticks: { callback: (v) => `${KPIS.fmtInt(Math.round(v))}${m.suf}` } } });
        o.plugins.rotuloDentroBarra = { fmt: m.fmt };   // rótulo na unidade do indicador
        o.plugins.tooltip = { callbacks: {
          label: (c) => ` ${m.rot}: ${c.parsed.y == null ? "—" : m.fmt(c.parsed.y)}`,
          afterLabel: (c) => (grupos[c.dataIndex].parcial
            ? `semana parcial — ${grupos[c.dataIndex].dias} de 7 dias` : ""),
        } };
        return o;
      })(),
      plugins: [rotuloDentroBarra],
    });
  }

  function renderPerformance() {
    const p = periodo();
    if (!p) return;
    const linhas = linhasFilaPorDia(estado.filaAplicada, p.inicio, p.fim);
    const k = KPIS.kpisChats(linhas);
    renderVolumeDia(linhas, p);   // card por dia (só nos filtros de semana)

    const pAnt = periodoAnterior(p);
    const kAnt = pAnt
      ? KPIS.kpisChats(linhasFilaPorDia(estado.filaAplicada, pAnt.inicio, pAnt.fim))
      : {};

    const setar = (id, txt) => { const el = $(id); if (el) el.textContent = txt; };
    const setarH = (id, html) => { const el = $(id); if (el) el.innerHTML = html; };
    const media1 = (x) => (x == null ? "—" : x.toLocaleString("pt-BR", { maximumFractionDigits: 1 }));

    // Valores
    setar("kpiVolume", KPIS.fmtInt(k.volume));
    setar("kpiTme", KPIS.fmtDuracao(k.tmeSeg));
    setar("kpiTma", KPIS.fmtDuracao(k.tmaSeg));
    setar("kpiAbandono", KPIS.fmtPct(k.abandonoPct, 2));
    setar("kpiCsat", KPIS.fmtPct(k.csatPct, 2));
    setar("kpiResolvidos", KPIS.fmtPct(k.resolvidosPct, 2));

    // Delta % relativo (estilo octa-api)
    setarH("kpiVolumeDelta", KPIS.deltaPctHtml(k.volume, kAnt.volume));
    setarH("kpiTmeDelta", KPIS.deltaPctHtml(k.tmeSeg, kAnt.tmeSeg, true));
    setarH("kpiTmaDelta", KPIS.deltaPctHtml(k.tmaSeg, kAnt.tmaSeg, true));
    setarH("kpiAbandonoDelta", KPIS.deltaPctHtml(k.abandonoPct, kAnt.abandonoPct, true));
    setarH("kpiCsatDelta", KPIS.deltaPctHtml(k.csatPct, kAnt.csatPct));
    setarH("kpiResolvidosDelta", KPIS.deltaPctHtml(k.resolvidosPct, kAnt.resolvidosPct));

    // ANTERIOR (valor absoluto do período anterior)
    setar("kpiVolumeAnt", KPIS.fmtInt(kAnt.volume));
    setar("kpiTmeAnt", KPIS.fmtDuracao(kAnt.tmeSeg));
    setar("kpiTmaAnt", KPIS.fmtDuracao(kAnt.tmaSeg));
    setar("kpiAbandonoAnt", KPIS.fmtPct(kAnt.abandonoPct, 2));
    setar("kpiCsatAnt", KPIS.fmtPct(kAnt.csatPct, 2));
    setar("kpiResolvidosAnt", KPIS.fmtPct(kAnt.resolvidosPct, 2));

    // Rodapé de contexto (igual octa-api)
    setar("kpiVolumeFoot", `de ${KPIS.fmtInt(k.transferidos)} transferidos`);
    setar("kpiTmeFoot", `baseado em ${KPIS.fmtInt(k.tmeN)} chats`);
    setar("kpiTmaFoot", `baseado em ${KPIS.fmtInt(k.tmaN)} chats`);
    setar("kpiAbandonoFoot", `${KPIS.fmtInt(k.semAtender)} de ${KPIS.fmtInt(k.transferidos)} transferidos`);
    setar("kpiCsatFoot", `${KPIS.fmtInt(k.respondidos)} resp. · méd. ${media1(k.csatMedia)} · ${KPIS.fmtPct(k.engajamentoPct)} eng.`);
    setar("kpiResolvidosFoot", `${KPIS.fmtInt(k.resolvSim)} / ${KPIS.fmtInt(k.resolvTotal)} resolvidos`);

    // (Aqui havia 2 gráficos LEGADOS por dia — `chartVolumeDia` em linha e `chartTempoDia`.
    //  Os canvases deles saíram do HTML num enxugamento de layout e o código ficou rodando no
    //  vazio, porque novoChart ignora canvas inexistente. Ao criar o canvas do card novo
    //  "Acionamentos por dia", o legado reencontrou o id `chartVolumeDia`, desenhou a linha por
    //  cima das barras e ainda sobrescreveu o `subVolumeDia`. Removido: quem desenha esse id
    //  agora é renderVolumeDia, no topo desta seção.)
  }

  // Distribuição de TMA do PERÍODO selecionado, FILTRADA pela fila — histograma +
  // percentis, no estilo do octa-api. Dado: agg_tma_distribuicao_dia (por dia e fila).
  // Histograma/n/média somam os dias do período × membros da fila (aditivos, exatos);
  // percentis são exatos p/ 1 linha (dia único + fila única) e média ponderada por n
  // nos demais casos (multi-dia ou fila combinada).
  // Modo analista: a distribuição dele já vem em memória (agg_analista_tma_dist_dia, fila_slug='eu').
  // Agrega igual à RPC (soma buckets + percentis ponderados por n) e devolve o mesmo formato.
  function agregarDistTmaAnalista(ini, fim) {
    const rows = (estado.dados.tmaDistDia || []).filter((r) => entre(r.dia, ini, fim));
    if (!rows.length) return { n: 0 };
    const base0 = typeof rows[0].buckets === "string" ? JSON.parse(rows[0].buckets) : rows[0].buckets;
    const counts = base0.map(() => 0);
    let n = 0, mediaSoma = 0, p50Soma = 0, p90Soma = 0, p95Soma = 0;
    for (const r of rows) {
      const bs = typeof r.buckets === "string" ? JSON.parse(r.buckets) : r.buckets;
      bs.forEach((b, i) => { counts[i] += b.count || 0; });
      const ni = r.n || 0; n += ni;
      if (r.media_min != null) mediaSoma += r.media_min * ni;
      if (r.p50_min != null) p50Soma += r.p50_min * ni;
      if (r.p90_min != null) p90Soma += r.p90_min * ni;
      if (r.p95_min != null) p95Soma += r.p95_min * ni;
    }
    if (!n) return { n: 0 };
    return {
      n, media_min: mediaSoma / n, p50_min: p50Soma / n, p90_min: p90Soma / n, p95_min: p95Soma / n,
      buckets: base0.map((b, i) => ({ label: b.label, count: counts[i] })),
    };
  }

  let distTmaSeq = 0;   // guarda de corrida da RPC de distribuição
  async function renderDistTma() {
    const p = periodo();
    if (!p) return;
    const stats = $("statsTmaDist");
    const min1 = (x) => (x == null ? "—" : x.toLocaleString("pt-BR", { maximumFractionDigits: 1 }) + " min");
    const semDados = () => {
      estado.distTmaExport = null;   // desabilita o export enquanto não há dados
      if (stats) stats.textContent = "Sem dados no período";
      novoChart("chartTmaDistP", { type: "bar", data: { labels: [], datasets: [{ data: [] }] },
        options: opts({ y: { beginAtZero: true } }) });
    };

    // Distribuição agregada server-side (RPC dist_tma_periodo) — some a soma de buckets +
    // percentis ponderados por n do cliente, sem baixar ~2k linhas. Fórmula idêntica.
    const meuSeq = ++distTmaSeq;
    const membros = membrosDaFila(estado.filaAplicada);
    let d;
    try {
      d = ehAnalista()
        ? await agregarDistTmaAnalista(p.inicio, p.fim)   // modo analista: já tem em memória
        : await API.distTmaPeriodo(membros, p.inicio, p.fim);
    } catch (e) { console.error(e); return; }
    if (meuSeq !== distTmaSeq) return;   // filtro/período mudou: resposta velha
    if (!d || !d.n) return semDados();

    const buckets = typeof d.buckets === "string" ? JSON.parse(d.buckets) : (d.buckets || []);
    const labels = buckets.map((b) => b.label);
    const counts = buckets.map((b) => b.count || 0);
    const n = d.n, media = d.media_min, p50 = d.p50_min, p90 = d.p90_min, p95 = d.p95_min;

    const periodoLbl = p.inicio === p.fim
      ? KPIS.fmtDiaCurto(p.inicio)
      : `${KPIS.fmtDiaCurto(p.inicio)} a ${KPIS.fmtDiaCurto(p.fim)}`;
    // Guarda o agregado já calculado (em memória) p/ o export Excel — sem query nova ao banco.
    estado.distTmaExport = { labels, counts, media, p50, p90, p95, n,
      filaLbl: filaLabel(estado.filaAplicada), ini: p.inicio, fim: p.fim };
    if (stats) stats.innerHTML =
      `${periodoLbl} · ${filaLabel(estado.filaAplicada)} · Média <b>${min1(media)}</b> · ` +
      `P50 <b>${min1(p50)}</b> · P90 <b>${min1(p90)}</b> · P95 <b>${min1(p95)}</b> · n <b>${KPIS.fmtInt(n)}</b>`;
    // Tooltip enriquecido: "N chats (X% do total)" + "Até aqui: Y%" (acumulado da
    // esquerda até a barra). Lê os counts do próprio dataset (já agregados no sync).
    const tmaOpts = opts({ y: { beginAtZero: true, grace: "12%" } });
    tmaOpts.plugins.tooltip.callbacks = {
      label: (ctx) => {
        const cs = ctx.chart.data.datasets[0].data;
        const tot = cs.reduce((a, b) => a + (b || 0), 0);
        const val = ctx.parsed.y || 0;
        const pct = tot ? (val / tot * 100).toFixed(2) : "0.00";
        let cum = 0;
        for (let i = 0; i <= ctx.dataIndex; i++) cum += (cs[i] || 0);
        const cumPct = tot ? (cum / tot * 100).toFixed(2) : "0.00";
        return [`${KPIS.fmtInt(val)} chats (${pct}% do total)`, `Até aqui: ${cumPct}%`];
      },
    };
    novoChart("chartTmaDistP", {
      type: "bar",
      data: {
        labels,
        datasets: [{
          data: counts,
          backgroundColor: "rgba(139,92,246,0.8)", borderRadius: 7, borderSkipped: false,
        }],
      },
      options: tmaOpts,
      plugins: [rotuloBarras],
    });
  }

  // Preenche uma tabela de categorias somando o período a partir de agg_categorias_dia.
  // TMA: mediana exata quando o filtro é um único dia; senão média ponderada.
  const catSeq = new Map();   // guarda de corrida POR TABELA (permite 2+ tabelas em paralelo)

  // Encerramentos automáticos (inatividade/abandono) continuam contando em TODAS as métricas
  // gerais — só são ocultados do top-10 da Performance (ocultar=true), onde poluiriam o "top
  // por volume". A seção "Por Categoria" (ocultar=false) mostra tudo.
  // "Encerramento - ..." e "Sem resposta - Inatividade/Abandono" são DESFECHO, não assunto:
  // o chat acabou sem o cliente responder. Entram no volume, mas poluem o top de categorias —
  // "Encerramento - Inatividade / Sem Resposta" sozinho tem mais que o DOBRO do 2º colocado,
  // então, visível, ele é sempre #1 e empurra um assunto real pra fora da lista.
  // Prefixo (e não lista fixa) porque a taxonomia do Octadesk ganha nomes novos: o
  // "Sem resposta - Inatividade/Abandono" é recente e escapava da lista antiga.
  // Mesmo critério que a Reincidência já usa no sync (queries.py REINC_ENC_PREFIXO).
  const ehEncerramento = (c) => {
    const folha = (c.categoria_nome || "").trim();
    return folha.startsWith("Encerramento -") || folha === "Sem resposta - Inatividade/Abandono";
  };

  // Mostrar ou não esses encerramentos é gosto de cada gestor, então vira preferência DO
  // NAVEGADOR (localStorage), não dado: nada vai pro banco e some se o usuário limpar o
  // navegador. Padrão = escondido. A leitura é defensiva — modo privativo/ITP pode lançar.
  const PREF_ENC = "octa_mostrar_encerramentos";
  function lerPrefEnc() {
    try { return localStorage.getItem(PREF_ENC) === "1"; } catch (e) { return false; }
  }
  function salvarPrefEnc(v) {
    try { localStorage.setItem(PREF_ENC, v ? "1" : "0"); } catch (e) {}
  }

  // Grupos de fila da visão "Por fila" (mesmo mapeamento do ranking, ver sync/queries.py
  // CATEGORIAS_FILA): plantão soma na fila-mãe. São conjuntos disjuntos.
  const FILA_CATEGORIA = {
    est_conv: ["estendido", "estendido-plantao", "convencional", "convencional-plantao"],
    especializado: ["canais", "canais-plantao", "dd", "dd-plantao", "enterprise", "enterprise-plantao"],
  };

  // Rótulo da categoria = CAMINHO completo ("PDV / Frente de Caixa > Hardware > TEF /
  // Pinpad > Erro pin pad/TEF"), mesma régua do octa-api: o nome final sozinho junta ramos
  // diferentes ("Configuração" existe em PDV e em ERP) numa linha só. O fallback cobre
  // resposta antiga ainda no cache do navegador, de antes da coluna existir.
  const catRotulo = (c) => c.categoria_path || c.categoria_nome;

  // membrosOverride: usa filas explícitas (visão "Por fila") em vez do filtro global.
  // Colunas ordenáveis de "Por Categoria". Mesma mecânica do ranking e do top de assuntos.
  const CAT_COLS = {
    categoria:   { get: (c) => catRotulo(c), tipo: "txt" },
    volume:      { get: (c) => c.volume },
    com_ticket:  { get: (c) => c.com_ticket },
    tma:         { get: (c) => (c.tma_n ? c.tma_soma_seg / c.tma_n : null) },
    csat:        { get: (c) => (c.csat_respondidos ? c.csat_soma_score / c.csat_respondidos : null) },
    respondidos: { get: (c) => c.csat_respondidos },
  };

  function ordenarCategorias(rows) {
    const { col, dir } = estado.catSort;
    const def = CAT_COLS[col] || CAT_COLS.volume;
    const mul = dir === "asc" ? 1 : -1;
    return [...rows].sort((a, b) => {
      const va = def.get(a), vb = def.get(b);
      if (va == null && vb == null) return 0;
      if (va == null) return 1;      // nulo sempre por último
      if (vb == null) return -1;
      if (def.tipo === "txt") return mul * String(va).localeCompare(String(vb), "pt-BR");
      return mul * (va - vb);
    });
  }

  // `comTicket`: a coluna "Virou ticket" (atendimentos daquela categoria que geraram ticket,
  // via v2_chat_tickets). Só as 3 tabelas de "Por Categoria" pedem — o card top-10 da
  // Performance fica com 5 colunas, senão aperta ao lado dos gráficos.
  async function preencherCategorias(tabelaId, subId, limite, membrosOverride = null,
                                     comTicket = false) {
    const tabela = $(tabelaId);
    if (!tabela) return;
    const p = periodo();
    if (!p) return;
    const meuSeq = (catSeq.get(tabelaId) || 0) + 1;
    catSeq.set(tabelaId, meuSeq);
    const membros = membrosOverride || membrosDaFila(estado.filaAplicada);
    let cats;
    try {
      cats = await fonteCategorias(p.inicio, p.fim, membros);
    } catch (e) {
      console.error(e);
      return;
    }
    if (meuSeq !== catSeq.get(tabelaId)) return;   // esta tabela teve nova chamada (filtro/período mudou)
    // Filtra ANTES do slice para não desperdiçar vaga do top com categoria oculta.
    if (!estado.mostrarEncerramentos) cats = cats.filter((c) => !ehEncerramento(c));
    // Ordena ANTES de cortar: trocar a coluna troca QUAIS categorias aparecem, não só a ordem.
    // A RPC devolve até 250 (todas as do período), então o top sai do critério escolhido e não
    // só das maiores em volume. O card da Performance não é .sortable: mantém a ordem da RPC.
    const ordenavel = tabela.classList.contains("sortable");
    if (ordenavel) cats = ordenarCategorias(cats);
    cats = cats.slice(0, limite);
    const sub = $(subId);
    if (sub) sub.textContent =
      `Top ${cats.length} categorias — ${KPIS.fmtDiaCurto(p.inicio)} a ${KPIS.fmtDiaCurto(p.fim)}`;
    tabela.querySelector("tbody").innerHTML = cats.map((c) => {
      const tma = c.tma_n ? c.tma_soma_seg / c.tma_n : null;
      return `<tr>
        <td>${esc(catRotulo(c))}</td>
        <td class="num">${KPIS.fmtInt(c.volume)}</td>
        ${comTicket ? `<td class="num">${KPIS.fmtInt(c.com_ticket)}</td>` : ""}
        <td class="num">${KPIS.fmtDuracao(tma)}</td>
        <td class="num">${c.csat_respondidos ? KPIS.fmtPct((c.csat_soma_score / c.csat_respondidos) / 5 * 100) : "—"}</td>
        <td class="num">${KPIS.fmtInt(c.csat_respondidos)}</td>
      </tr>`;
    }).join("") || `<tr><td colspan="${comTicket ? 6 : 5}" class="empty-note">Sem dados no período</td></tr>`;
    if (ordenavel) {
      tabela.querySelectorAll("thead th[data-col]").forEach((th) => {
        const ativa = th.dataset.col === estado.catSort.col;
        th.classList.toggle("sort-asc", ativa && estado.catSort.dir === "asc");
        th.classList.toggle("sort-desc", ativa && estado.catSort.dir === "desc");
      });
    }
  }

  function renderCategoriasPerf() {
    preencherCategorias("tabelaCategoriasP", "subCategoriasP", 10);
  }

  // ══════════════ DIA X HORA ══════════════

  let diaHoraReqSeq = 0;   // guarda de corrida (descarta resposta obsoleta da RPC)

  const presetSemana = () =>
    !estado.range && (estado.preset === "semana" || estado.preset === "semana-passada");

  // ── Grade dia × hora ── só nos filtros de SEMANA ────────────────────────────────
  // A RPC agrega por (dow, hora), não por (dia, hora). Numa semana dom→sáb cada dow é UMA
  // data concreta, então a célula é a CONTAGEM daquele dia — não média de várias semanas.
  // Em qualquer período maior a mesma célula somaria 4 ou 5 segundas e o número só faria
  // sentido dividido pelo nº de ocorrências (outra conta) — por isso o card some fora da semana.
  function renderHeatSemana(grade, hs, p) {
    const grid = $("gridDiaHora");
    if (!grid) return;
    grid.hidden = !presetSemana();
    if (grid.hidden) return;

    // Linhas = dias JÁ DECORRIDOS: em "Essa semana" o laço para em p.fim, então dia que
    // ainda não aconteceu não vira linha vazia.
    const dias = [];
    const d = new Date(p.inicio + "T00:00:00Z"), fimDt = new Date(p.fim + "T00:00:00Z");
    while (d <= fimDt) {
      dias.push({ dow: d.getUTCDay(), iso: d.toISOString().slice(0, 10) });
      d.setUTCDate(d.getUTCDate() + 1);
    }
    // O ÚLTIMO dia pode vir zerado mesmo tendo acontecido: o sync é diário, então hoje só
    // entra amanhã. Linha vazia no fim não informa nada e some. Dia zerado no MEIO da semana
    // fica — ali o vazio é o dado.
    while (dias.length && !hs.some((h) => grade[dias[dias.length - 1].dow][h])) dias.pop();

    let max = 0, total = 0, pico = null;
    for (const dia of dias) for (const h of hs) {
      const v = grade[dia.dow][h] || 0;
      total += v;
      if (v > max) { max = v; pico = { dia, h, v }; }
    }

    // Cor do número: a célula é o accent com ALFA, então quem decide o contraste é o que
    // está atrás (o card). Misturo na mão e escolho pelo resultado — serve aos dois temas
    // sem `if (claro)`, e o toggle de tema já chama render() de novo.
    const hexRgb = (v, padrao) => {
      const h = String(v || "").trim().replace("#", "");
      return h.length === 6 ? [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) : padrao;
    };
    const fundo = hexRgb(getComputedStyle(document.documentElement).getPropertyValue("--surface"), [17, 24, 39]);
    const ACC = [79, 124, 247];
    const corTexto = (a) => {
      const PESO = [0.299, 0.587, 0.114];
      const lum = PESO.reduce((s, w, i) => s + w * (a * ACC[i] + (1 - a) * fundo[i]), 0);
      return lum > 150 ? "#0a0f1e" : "#ffffff";
    };

    const DOWS = ["Domingo", "Segunda", "Terça", "Quarta", "Quinta", "Sexta", "Sábado"];
    let html = `<div class="hm-corner"></div>`
      + hs.map((h) => `<div class="hm-hour">${h}h</div>`).join("")
      + `<div class="hm-hour hm-total-h">Total</div>`;
    for (const dia of dias) {
      html += `<div class="hm-dow"><b>${DOWS[dia.dow].slice(0, 3)}</b> ${KPIS.fmtDiaCurto(dia.iso)}</div>`;
      let totalDia = 0;
      for (const h of hs) {
        const v = grade[dia.dow][h] || 0;
        totalDia += v;
        if (!v) { html += `<div class="hm-cell"></div>`; continue; }
        const a = 0.12 + 0.88 * (v / (max || 1));
        html += `<div class="hm-cell cheia"`
          + ` title="${DOWS[dia.dow]}, ${KPIS.fmtDiaCurto(dia.iso)} às ${h}h — ${KPIS.fmtInt(v)} chats"`
          + ` style="background:rgba(${ACC.join(",")},${a.toFixed(2)});color:${corTexto(a)}"`
          + `>${KPIS.fmtInt(v)}</div>`;
      }
      // Total do dia. Sem preenchimento de escala: ele é uma ordem de grandeza acima das
      // células, e colorido na mesma régua deixaria todas elas com cara de vazias.
      html += `<div class="hm-cell hm-total${totalDia ? "" : " vazio"}"`
        + ` title="${DOWS[dia.dow]}, ${KPIS.fmtDiaCurto(dia.iso)} — ${KPIS.fmtInt(totalDia)} chats no dia"`
        + `>${KPIS.fmtInt(totalDia)}</div>`;
    }
    const el = $("heatmap");
    if (el) {
      // Nº de colunas muda com as horas que tiveram movimento — por isso inline, não no CSS.
      el.style.gridTemplateColumns = `78px repeat(${hs.length}, minmax(34px, 1fr)) 52px`;
      el.innerHTML = html;
    }
    const sub = $("subDiaHora");
    if (sub) sub.textContent = total
      ? `${KPIS.fmtDiaCurto(p.inicio)} a ${KPIS.fmtDiaCurto(p.fim)} · ${KPIS.fmtInt(total)} chats`
        + ` · pico ${DOWS[pico.dia.dow].toLowerCase()} às ${pico.h}h com ${KPIS.fmtInt(pico.v)}`
        + ` · ${filaLabel(estado.filaAplicada)}`
      : "Sem chats no período";
  }

  async function renderDiaHora() {
    const p = periodo();
    if (!p) return;
    const meuSeq = ++diaHoraReqSeq;
    const gh = $("gridDiaHora");
    if (gh) gh.hidden = !presetSemana();   // antes do await: nao deixa piscar a grade velha
    let linhas;   // linhas agregadas por (dow, hora) vindas da RPC
    try {
      linhas = await fonteChatsHora(p.inicio, p.fim, membrosDaFila(estado.filaAplicada));
    } catch (e) {
      console.error(e);
      return;
    }
    if (meuSeq !== diaHoraReqSeq) return;   // filtro/período mudou: resposta velha

    // Heatmap DOW × hora
    const grade = Array.from({ length: 7 }, () => Array(24).fill(0));
    const tmePorHora = Array.from({ length: 24 }, () => ({ soma: 0, n: 0 }));
    const tmaPorHora = Array.from({ length: 24 }, () => ({ soma: 0, n: 0 }));
    const csatPorHora = Array.from({ length: 24 }, () => ({ resp: 0, sat: 0, soma: 0, rsim: 0, rtot: 0 }));
    const volPorHora = Array(24).fill(0);
    const abandonoPorHora = Array(24).fill(0);    // chats fechados sem resposta do atendente
    const tmeMinPorHora = Array(24).fill(null);   // menor TME (min dos mínimos diários)
    const tmeMaxPorHora = Array(24).fill(null);   // maior TME (max dos máximos diários)
    const analistasPorHora = Array.from({ length: 24 }, () => new Set());  // distintos no período
    for (const r of linhas) {
      grade[r.dow][r.hora] += r.volume;             // dow (0=Dom) já vem do banco
      volPorHora[r.hora] += r.volume;
      abandonoPorHora[r.hora] += r.abandono || 0;
      tmePorHora[r.hora].soma += r.tme_soma_seg || 0;
      tmePorHora[r.hora].n += r.tme_n || 0;
      tmaPorHora[r.hora].soma += r.tma_soma_seg || 0;
      tmaPorHora[r.hora].n += r.tma_n || 0;
      const c = csatPorHora[r.hora];
      c.resp += r.csat_respondidos || 0;
      c.sat += r.csat_satisfeitos || 0;
      c.soma += r.csat_soma_score || 0;
      c.rsim += r.resolvidos_sim || 0;
      c.rtot += r.resolvidos_total || 0;
      if (r.tme_min_seg != null)
        tmeMinPorHora[r.hora] = tmeMinPorHora[r.hora] == null ? r.tme_min_seg : Math.min(tmeMinPorHora[r.hora], r.tme_min_seg);
      if (r.tme_max_seg != null)
        tmeMaxPorHora[r.hora] = tmeMaxPorHora[r.hora] == null ? r.tme_max_seg : Math.max(tmeMaxPorHora[r.hora], r.tme_max_seg);
      // analistas = array dos arrays diários (jsonb_agg); achata e deduplica.
      for (const arr of (r.analistas || [])) for (const a of arr) analistasPorHora[r.hora].add(a);
    }
    // Só as horas com volume (remove madrugada/horários vazios) — usado por todos os
    // gráficos horários (Volume, TME e Série temporal).
    let hIni = 24, hFim = -1;
    for (let h = 0; h < 24; h++) if (volPorHora[h] > 0) { if (h < hIni) hIni = h; if (h > hFim) hFim = h; }
    if (hFim < hIni) { hIni = 0; hFim = 23; }
    const hs = [];
    for (let h = hIni; h <= hFim; h++) hs.push(h);
    renderHeatSemana(grade, hs, p);
    const pctH = (a, b) => (b ? 100 * a / b : null);
    const minH = (o) => (o.n ? o.soma / o.n / 60 : null);

    novoChart("chartVolumeHora", {
      type: "bar",
      data: {
        labels: hs.map((h) => `${h}h`),
        datasets: [{ data: hs.map((h) => volPorHora[h]), backgroundColor: "rgba(79,124,247,0.8)", borderRadius: 5, borderSkipped: false }],
      },
      options: opts({ y: { beginAtZero: true, grace: "12%" } }),
      plugins: [rotuloBarras],
    });

    novoChart("chartSerieHora", {
      type: "line",
      data: {
        labels: hs.map((h) => `${h}h`),
        datasets: [
          { label: "Volume", data: hs.map((h) => volPorHora[h]),
            borderColor: "#818cf8", backgroundColor: "rgba(129,140,248,0.12)", fill: true,
            tension: 0.4, pointRadius: 0, borderWidth: 2, yAxisID: "yVol" },
          { label: "TMA (min)", data: hs.map((h) => minH(tmaPorHora[h])),
            borderColor: "#f59e0b", tension: 0.4, pointRadius: 0, borderWidth: 2, yAxisID: "yMin" },
          { label: "TME (min)", data: hs.map((h) => minH(tmePorHora[h])),
            borderColor: "#2dd4bf", borderDash: [5, 4], tension: 0.4, pointRadius: 0, borderWidth: 2, yAxisID: "yMin" },
          { label: "CSAT %", data: hs.map((h) => (csatPorHora[h].resp ? (csatPorHora[h].soma / csatPorHora[h].resp) / 5 * 100 : null)),
            borderColor: "#22d3ee", borderDash: [5, 4], tension: 0.4, pointRadius: 0, borderWidth: 2, yAxisID: "yPct" },
          { label: "Resolvidos %", data: hs.map((h) => pctH(csatPorHora[h].rsim, csatPorHora[h].rtot)),
            borderColor: "#4ade80", borderDash: [5, 4], tension: 0.4, pointRadius: 0, borderWidth: 2, yAxisID: "yPct" },
          { label: "Engajamento %", data: hs.map((h) => pctH(csatPorHora[h].resp, volPorHora[h])),
            borderColor: "#a78bfa", borderDash: [2, 3], tension: 0.4, pointRadius: 0, borderWidth: 2, yAxisID: "yPct" },
        ],
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: { display: true, position: "top",
            labels: { boxWidth: 12, usePointStyle: true, pointStyle: "line", color: CHART_TEXT, font: { size: 11 } } },
          tooltip: { mode: "index", intersect: false },
        },
        scales: {
          x: { grid: { color: GRID } },
          yVol: { position: "left", beginAtZero: true, grid: { color: GRID },
            title: { display: true, text: "Volume", color: "#818cf8", font: { size: 10 } } },
          yMin: { position: "right", beginAtZero: true, grid: { drawOnChartArea: false },
            title: { display: true, text: "Minutos", color: "#f59e0b", font: { size: 10 } } },
          yPct: { position: "right", beginAtZero: true, max: 100, grid: { drawOnChartArea: false },
            ticks: { callback: (v) => v + "%" },
            title: { display: true, text: "%", color: "#22d3ee", font: { size: 10 } } },
        },
      },
    });

    // ── TME × TMA × Abandonos por hora (barras agrupadas; min nos eixos TME/TMA, contagem
    //    de abandono em eixo próprio oculto yAband) — paridade com o octa-api v2 ──
    novoChart("chartTmeTmaHora", {
      type: "bar",
      data: {
        labels: hs.map((h) => `${h}h`),
        datasets: [
          { label: "TME", data: hs.map((h) => minH(tmePorHora[h])), yAxisID: "yTme",
            backgroundColor: "rgba(16,185,129,0.6)", borderColor: "#10b981", borderWidth: 1, borderRadius: 4 },
          { label: "TMA", data: hs.map((h) => minH(tmaPorHora[h])), yAxisID: "yTma",
            backgroundColor: "rgba(99,102,241,0.55)", borderColor: "#6366f1", borderWidth: 1, borderRadius: 4 },
          { label: "Abandonos", data: hs.map((h) => abandonoPorHora[h] || 0), yAxisID: "yAband",
            backgroundColor: "rgba(244,63,94,0.55)", borderColor: "#f43f5e", borderWidth: 1, borderRadius: 4 },
        ],
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: { display: true, position: "top",
            labels: { boxWidth: 12, usePointStyle: true, pointStyle: "rect", color: CHART_TEXT, font: { size: 11 } } },
          tooltip: {
            callbacks: {
              label: (ctx) => ctx.dataset.label === "Abandonos"
                ? `Abandonos: ${KPIS.fmtInt(ctx.parsed.y || 0)}`
                : `${ctx.dataset.label}: ${ctx.parsed.y == null ? "—" : KPIS.fmtDuracao(ctx.parsed.y * 60)}`,
              afterBody: (items) => {
                const h = hs[items[0].dataIndex];
                return [
                  `Volume atendido: ${KPIS.fmtInt(volPorHora[h])}`,
                  `Analistas: ${analistasPorHora[h].size}`,
                ];
              },
            },
          },
        },
        scales: {
          x: { grid: { color: GRID } },
          yTme: { position: "left", beginAtZero: true, grace: "12%", grid: { color: GRID },
            title: { display: true, text: "TME (min)", color: "#10b981", font: { size: 10 } } },
          yTma: { position: "right", beginAtZero: true, grace: "12%", grid: { drawOnChartArea: false },
            title: { display: true, text: "TMA (min)", color: "#6366f1", font: { size: 10 } } },
          yAband: { position: "right", display: false, beginAtZero: true, grid: { drawOnChartArea: false } },
        },
      },
      plugins: [rotuloBarrasGrupo],
    });

    // ── CSAT / Resolvidos por hora (barras agrupadas %) ──
    novoChart("chartCsatResolvHora", {
      type: "bar",
      data: {
        labels: hs.map((h) => `${h}h`),
        datasets: [
          { label: "CSAT %", data: hs.map((h) => (csatPorHora[h].resp ? (csatPorHora[h].soma / csatPorHora[h].resp) / 5 * 100 : null)),
            backgroundColor: "rgba(14,165,233,0.6)", borderColor: "#0ea5e9", borderWidth: 1, borderRadius: 4 },
          { label: "Resolvidos %", data: hs.map((h) => pctH(csatPorHora[h].rsim, csatPorHora[h].rtot)),
            backgroundColor: "rgba(20,184,166,0.55)", borderColor: "#14b8a6", borderWidth: 1, borderRadius: 4 },
        ],
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: { display: true, position: "top",
            labels: { boxWidth: 12, usePointStyle: true, pointStyle: "rect", color: CHART_TEXT, font: { size: 11 } } },
          tooltip: {
            callbacks: {
              label: (ctx) => `${ctx.dataset.label}: ${ctx.parsed.y == null ? "—" : KPIS.fmtPct(ctx.parsed.y)}`,
              afterBody: (items) => {
                const h = hs[items[0].dataIndex];
                return [`Respondidas: ${KPIS.fmtInt(csatPorHora[h].resp)}`];
              },
            },
          },
        },
        scales: {
          x: { grid: { color: GRID } },
          y: { beginAtZero: true, max: 115, grid: { color: GRID }, ticks: { stepSize: 20, callback: (v) => (v <= 100 ? v + "%" : "") } },
        },
      },
      plugins: [rotuloBarrasGrupo],
    });

    // ── Engajamento por hora (respondidas; engajamento% e volume no tooltip) ──
    novoChart("chartEngajHora", {
      type: "bar",
      data: {
        labels: hs.map((h) => `${h}h`),
        datasets: [{
          data: hs.map((h) => csatPorHora[h].resp),
          backgroundColor: "rgba(167,139,250,0.7)", borderColor: "#a78bfa", borderWidth: 1, borderRadius: 5, borderSkipped: false,
        }],
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: {
            displayColors: false,
            callbacks: {
              title: (items) => items[0].label,
              label: (item) => {
                const h = hs[item.dataIndex];
                const eng = pctH(csatPorHora[h].resp, volPorHora[h]);
                return [
                  `Respondidas: ${KPIS.fmtInt(csatPorHora[h].resp)}`,
                  `Volume atendido: ${KPIS.fmtInt(volPorHora[h])}`,
                  `Engajamento: ${eng == null ? "—" : KPIS.fmtPct(eng)}`,
                ];
              },
            },
          },
        },
        scales: { x: { grid: { color: GRID } }, y: { grid: { color: GRID }, beginAtZero: true, grace: "12%" } },
      },
      plugins: [rotuloBarras],
    });
  }

  // ══════════════ TICKETS ══════════════

  let tktReqSeq = 0;   // guarda de corrida das RPCs de tickets

  // Os filtros/período de tickets esperam o botão "Aplicar": renderTickets usa o SNAPSHOT aplicado,
  // não a seleção pendente (estado.tkt) nem o período global vivo.
  const clonarFiltro = (t) => ({
    forms: [...(t.forms || [])], statuses: [...(t.statuses || [])], analistas: [...(t.analistas || [])],
    servicos: [...(t.servicos || [])], pesos: [...(t.pesos || [])],
    issue: t.issue || "todos", porFechamento: !!t.porFechamento,
  });
  const chaveTkt = (t, per) => JSON.stringify({
    forms: [...(t.forms || [])].sort(), statuses: [...(t.statuses || [])].sort(),
    analistas: [...(t.analistas || [])].sort(), servicos: [...(t.servicos || [])].sort(),
    pesos: [...(t.pesos || [])].sort(), issue: t.issue || "todos", porFechamento: !!t.porFechamento,
    ini: per && per.inicio, fim: per && per.fim,
  });
  // Destaca o botão Aplicar quando a seleção pendente (+ período) difere do que está aplicado.
  function marcarTktPendente() {
    const btn = $("tktAplicar");
    if (!btn || !estado.dados) return;
    const pend = chaveTkt(estado.tkt, periodo()) !== chaveTkt(estado.tktAplicado, estado.tktPeriodoAplicado);
    btn.classList.toggle("pendente", pend);
  }
  // Copia pendente → aplicado (filtros + período) e roda a query UMA vez.
  function aplicarTkt() {
    if (!estado.dados) return;
    estado.tktAplicado = clonarFiltro(estado.tkt);
    estado.tktPeriodoAplicado = periodo();
    renderTickets();
    marcarTktPendente();
  }
  // Período: instantâneo fora de Tickets; em Tickets só atualiza os inputs + marca pendente (sem query).
  function renderOuAdiar() {
    if (estado.secao === "tickets") { atualizarControlesData(); marcarTktPendente(); }
    else render();
  }

  async function renderTickets() {
    if (!estado.dados) return;
    if (ehAnalista()) return;   // Tickets é só-gestão: nem renderiza, nem consulta o banco
    const p = estado.tktPeriodoAplicado || periodo();
    if (!p) return;
    const meuSeq = ++tktReqSeq;
    const t = estado.tktAplicado || estado.tkt;
    const f = {
      forms: t.forms || [],
      status: t.statuses || [],
      analistas: t.analistas || [],
      servicosN2: t.servicos || [],
      pesos: t.pesos || [],
      issue: t.issue || "todos",
      ini: p.inicio, fim: p.fim, porFechamento: t.porFechamento,
    };
    estado.tktFiltro = f;                          // guarda p/ a modal de SLA estourado
    const pAnt = periodoAnterior(p);
    const fAnt = pAnt ? { ...f, ini: pAnt.inicio, fim: pAnt.fim } : null;

    // 1 RPC (tickets_painel) traz kpis+timeseries+por_formulario+por_status+ranking num JSON
    // (1 scan da tabela-fato em vez de 6). O período ANTERIOR (só p/ os deltas dos KPIs) é a 2ª.
    let painel, painelAnt;
    try {
      [painel, painelAnt] = await Promise.all([
        API.ticketsPainel(f),
        fAnt ? API.ticketsPainel(fAnt) : Promise.resolve({}),
      ]);
    } catch (e) { console.error(e); return; }
    if (meuSeq !== tktReqSeq) return;              // filtro/período mudou: resposta velha
    painel = painel || {};
    const kpis = painel.kpis || {};
    const kAnt = (painelAnt && painelAnt.kpis) || {};
    const ts = painel.timeseries || [];
    const forms = painel.por_formulario || [];
    const ranking = painel.ranking_analistas || [];
    const status = painel.por_status || [];
    estado.tktExport = { forms, ranking, peso: painel.por_peso || [] };

    const setar = (id, v) => { const el = $(id); if (el) el.textContent = v; };
    const setarH = (id, h) => { const el = $(id); if (el) el.innerHTML = h; };
    const int = (x) => KPIS.fmtInt(x || 0);
    const horas = (h) => (h == null ? "—" : KPIS.fmtHoras(h));

    // KPIs
    setar("kpiTktTotal", int(kpis.total));
    setar("kpiTktAbertos", int(kpis.abertos));
    setar("kpiTktFechados", int(kpis.fechados));
    setar("kpiTktTma", horas(kpis.tma_mediana_h));
    setarH("kpiTktTotalDelta", KPIS.deltaPctHtml(kpis.total, kAnt.total));
    setarH("kpiTktFechadosDelta", KPIS.deltaPctHtml(kpis.fechados, kAnt.fechados));
    setarH("kpiTktTmaDelta", KPIS.deltaPctHtml(kpis.tma_mediana_h, kAnt.tma_mediana_h, true));
    setar("kpiTktTotalAnt", int(kAnt.total));
    setar("kpiTktFechadosAnt", int(kAnt.fechados));
    setar("kpiTktTmaAnt", horas(kAnt.tma_mediana_h));
    const comFormPct = kpis.total ? 100 * (kpis.com_form || 0) / kpis.total : 0;
    setar("kpiTktTotalFoot", `${KPIS.fmtPct(comFormPct)} com formulário`);
    setar("kpiTktTmaFoot", `mediana de ${int(kpis.fechados)} fechados`);
    setar("subTktFluxo", `${int(kpis.abertos_fluxo)} criados · ${int(kpis.fechados_fluxo)} fechados no período`);

    // Evolução diária (total / fechados)
    renderTktFluxo(ts);

    // Por formulário + SLA
    $("tabelaTktForm").querySelector("tbody").innerHTML = forms.map((r) => `
      <tr>
        <td title="${esc(r.form_name)}">${esc(r.form_name)}</td>
        <td class="num">${int(r.total)}</td>
        <td class="num">${int(r.em_aberto)}</td>
        <td class="num">${int(r.fechados)}</td>
        <td class="num">${horas(r.tma_mediana_h)}</td>
        <td class="num">${r.alvo_horas != null ? horas(r.alvo_horas) : "—"}</td>
        <td class="num">${r.pct_dentro_sla != null ? KPIS.fmtPct(r.pct_dentro_sla) : "—"}</td>
        <td class="num">${
          r.alvo_horas == null ? "—"
          : r.sla_estourado > 0
            ? `<button class="sla-badge" data-form="${esc(r.form_name)}" title="Ver tickets estourados">${int(r.sla_estourado)}</button>`
            : `<span class="sla-zero">0</span>`
        }</td>
      </tr>`).join("") || `<tr><td colspan="8" class="empty-note">Sem dados no período</td></tr>`;

    // Tempo de vida por Peso (duas pernas: vida de quem fechou + idade de quem não fechou)
    renderTktPeso(painel.por_peso, painel.peso_cobertura, t);
    // Volume e vida por Serviço N2 (barra horizontal; '(sem serviço)' fica fora do gráfico)
    renderTktServico(painel.por_servico, t);
    // Escalado errado: taxa de escalonamento indevido do N1 p/ o N2 (campo manual, nov/2026)
    renderTktEscalado(painel.por_escalado, painel.escalado_cobertura, t);
    // O MESMO campo, mês a mês e desde o começo: tabela própria, logo não depende do período
    // nem dos filtros — busca 1× por sessão em vez de entrar no fluxo que refaz a cada filtro.
    // O `= null` no catch é para uma falha de rede não deixar o card morto o resto da sessão.
    if (!estado.tktEscMes) {
      estado.tktEscMes = API.ticketsEscaladoMes()
        .then((rows) => { renderTktEscaladoMes(rows || []); return rows; })
        .catch((e) => { console.error(e); estado.tktEscMes = null; renderTktEscaladoMes(null); });
    }

    // Ranking de analistas
    $("tabelaTktRanking").querySelector("tbody").innerHTML = ranking.map((r) => `
      <tr>
        <td class="num">${r.posicao}</td>
        <td>${esc(r.assigned_name)}</td>
        <td class="num">${int(r.produtividade)}</td>
        <td class="num">${KPIS.fmtPct(100 * (r.qualidade_frac || 0))}</td>
        <td class="num">${r.sla_pct != null ? KPIS.fmtPct(r.sla_pct) : "—"}</td>
        <td class="num"><strong>${(r.media_final || 0).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong></td>
      </tr>`).join("") || `<tr><td colspan="6" class="empty-note">Sem dados no período</td></tr>`;

    // Por status
    renderTktStatus(status);
  }

  // Evolução diária: linha dupla (total × fechados) com o valor em cima de cada ponto quando
  // o período é curto — ver rotuloPontos. Função própria p/ poder testar com dado real.
  function renderTktFluxo(ts) {
    novoChart("chartTicketsFluxo", {
      type: "line",
      data: {
        labels: ts.map((r) => KPIS.fmtDiaCurto(r.dia)),
        datasets: [
          { label: "Total", data: ts.map((r) => r.total),
            borderColor: "#4f7cf7", backgroundColor: "rgba(79,124,247,0.08)", tension: 0.4, pointRadius: 2, fill: true },
          { label: "Fechados", data: ts.map((r) => r.fechados),
            borderColor: "#34d399", backgroundColor: "rgba(52,211,153,0.08)", tension: 0.4, pointRadius: 2, fill: true },
        ],
      },
      options: (() => {
        const o = opts({ y: { beginAtZero: true, grace: "12%" } });   // grace: respiro p/ o rótulo do topo
        o.plugins.rotuloPontos = { maxPontos: 12 };
        return o;
      })(),
      plugins: [rotuloPontos],
    });
  }

  // Por status: rosca com o número JUNTO do rótulo na legenda (e o total no miolo) — antes só
  // aparecia no hover. Porcentagem sem casa decimal: é leitura de relance, não conferência.
  function renderTktStatus(status) {
    const CORES = ["#34d399", "#4f7cf7", "#fbbf24", "#f87171", "#a78bfa", "#22d3ee"];
    const total = status.reduce((a, r) => a + (Number(r.total) || 0), 0);
    novoChart("chartTicketsStatus", {
      type: "doughnut",
      data: {
        labels: status.map((r) => r.status_name),
        datasets: [{ data: status.map((r) => r.total), backgroundColor: CORES, borderWidth: 0 }],
      },
      options: {
        responsive: true, maintainAspectRatio: false, cutout: "62%",
        plugins: {
          totalNoMiolo: { rotulo: "tickets" },
          legend: {
            position: "right",
            labels: {
              boxWidth: 10, font: { size: 11 }, color: CHART_TEXT,
              // Monta o rótulo à mão: "Resolvido · 3.010 (72%)". `index` + `hidden` mantêm o
              // clique da legenda funcionando (o onClick padrão da rosca usa os dois).
              // ⚠️ `fontColor` é OBRIGATÓRIO em generateLabels próprio: o Chart.js desenha o
              // texto com `ctx.fillStyle = legendItem.fontColor` (o `color` de labels só vale
              // para quem usa o generateLabels padrão). Sem ele, cai no preto do canvas e o
              // texto some no tema escuro.
              generateLabels(chart) {
                const ds = chart.data.datasets[0] || { data: [] };
                const cor = cssVar("--chart-text", "#8893aa");   // lido na hora: acompanha o tema
                return (chart.data.labels || []).map((rot, i) => {
                  const v = Number(ds.data[i]) || 0;
                  const pct = total ? ` (${KPIS.fmtPct(100 * v / total, 0)})` : "";
                  return {
                    text: `${rot} · ${KPIS.fmtInt(v)}${pct}`,
                    fillStyle: CORES[i % CORES.length], strokeStyle: CORES[i % CORES.length],
                    fontColor: cor, lineWidth: 0,
                    hidden: !chart.getDataVisibility(i), index: i,
                  };
                });
              },
            },
          },
          tooltip: { callbacks: { label: (c) => ` ${KPIS.fmtInt(c.parsed)}`
            + (total ? ` · ${KPIS.fmtPct(100 * c.parsed / total, 1)}` : "") } },
        },
      },
      plugins: [totalNoMiolo],
    });
  }

  // ── Tempo de vida por Peso ──
  // Peso é campo personalizado do Octadesk (custom_field → agg_tickets_fato.peso). "Vida" tem
  // DUAS pernas porque ticket aberto ainda não tem tempo de vida (censura à direita): a mediana
  // dos fechados sozinha inverte a leitura — o peso que quase não fecha vira o "mais rápido".
  // A ORDEM das faixas é CONTRATO com os jsonb_build_array de tickets_painel
  // (sync/migration_tkt_vida_peso.sql): mudar aqui exige mudar lá.
  const FAIXAS_VIDA = ["<1d", "1–3d", "3–7d", "7–15d", "15–30d", "30d+"];
  // Rampa ORDINAL de 1 hue (peso é ordinal, não categoria solta).
  const COR_PESO = { "Peso 1": "#ddd6fe", "Peso 2": "#a78bfa", "Peso 3": "#7c3aed" };
  const PESO_N_MIN = 10;   // abaixo disso a mediana pula com 1 ticket → marca ⚠
  // A coluna da direita é CONTAGEM ("3 de 12"), não percentil: na mesa, P90 não se lê de
  // passagem — contar quantos estouraram 30 dias responde a mesma pergunta sem conceito.
  // É a ÚLTIMA faixa do histograma dos fechados (30d+), então acompanha FAIXAS_VIDA.
  const I_VIDA_LONGA = FAIXAS_VIDA.length - 1;

  function renderTktPeso(linhas, cob, t) {
    const tbody = $("tabelaTktPeso") && $("tabelaTktPeso").querySelector("tbody");
    if (!tbody) return;
    const int = (x) => KPIS.fmtInt(x || 0);
    const dias = (x) => KPIS.fmtDias(x);
    const vazio = (msg) => {
      tbody.innerHTML = `<tr><td colspan="9" class="empty-note">${esc(msg)}</td></tr>`;
      // Limpa a linha de cobertura junto: sobrando do render anterior, ela descreveria
      // um recorte que não está mais na tela.
      if ($("statsTktPeso")) $("statsTktPeso").textContent = "";
      const sem = { type: "bar", data: { labels: FAIXAS_VIDA, datasets: [] },
                    options: opts({ y: { beginAtZero: true } }) };
      novoChart("chartTktPesoFechados", sem);
      novoChart("chartTktPesoAbertos", sem);
    };

    // undefined (≠ []) = resposta guardada por uma versão ANTERIOR do site: os params da RPC
    // não mudaram, então sem o bump do ?v= o cache serve o JSON velho, sem por_peso.
    if (linhas === undefined) {
      vazio("Recarregue a página (Ctrl+F5) — resposta em cache de uma versão anterior.");
      return;
    }
    linhas = linhas || [];
    const comPeso = linhas.filter((r) => r.peso !== "(sem peso)");

    // O bloco obedece aos filtros da barra; duas combinações zeram uma das pernas — diz qual.
    const avisos = [];
    if (t.porFechamento) avisos.push("modo <b>Fechamento</b>: a fila aberta sai do recorte");
    if ((t.statuses || []).length) avisos.push("filtro de <b>Status</b>: % fechado e vida refletem só o status escolhido");
    const sub = $("subTktPeso");
    if (sub) sub.innerHTML = "Abertura → fechamento de quem fechou · hoje − abertura de quem não fechou"
      + (avisos.length ? ` — ${avisos.join(" · ")}` : "");

    if (!comPeso.length) {
      vazio("Nenhum ticket com Peso preenchido no recorte");
      return;
    }

    tbody.innerHTML = linhas.map((r) => {
      const poucos = (r.vida_n || 0) < PESO_N_MIN;
      const med = poucos
        ? `<span class="amostra-baixa" title="Só ${int(r.vida_n)} fechado(s) com vida medida: mediana instável">${dias(r.vida_med_d)} ⚠</span>`
        : dias(r.vida_med_d);
      const ref = r.peso === "(sem peso)"
        ? ` class="linha-ref" title="Referência — inclui formulários que não usam o campo Peso"` : "";
      const cor = COR_PESO[r.peso];
      const marca = cor ? `<span class="peso-swatch" style="background:${cor}"></span>` : "";
      // "X de Y": X = fechados que passaram de 30d, Y = fechados com vida medida (= soma
      // das faixas). Sem fechado medido não há o que contar → "—", nunca "0 de 0".
      const longos = (r.buckets_fechados || [])[I_VIDA_LONGA] || 0;
      // Contagem > 0 vira botão: abre a modal com QUAIS tickets são (nº + analista), igual
      // ao badge de SLA estourado. Zero não é clicável (não há lista para mostrar).
      const celLongos = !r.vida_n ? "—"
        : longos
          ? `<button class="vida-badge" data-peso="${esc(r.peso)}" title="Ver quais tickets">${int(longos)}</button>`
            + ` <span class="de-total">de ${int(r.vida_n)}</span>`
          : `0 <span class="de-total">de ${int(r.vida_n)}</span>`;
      // Ordem: o total se abre em Abertos + Fechados logo de cara, e só depois vêm as
      // métricas. Mexeu aqui? Mexa no <thead> do index.html e no CSV — não há mapa de colunas.
      return `<tr${ref}>
        <td>${marca}${esc(r.peso)}</td>
        <td class="num">${int(r.total)}</td>
        <td class="num">${int(r.abertos)}</td>
        <td class="num">${int(r.fechados)}</td>
        <td class="num">${KPIS.fmtPct(r.taxa_fech_pct, 1)}</td>
        <td class="num">${med}</td>
        <td class="num" title="Tickets fechados que levaram mais de 30 dias">${celLongos}</td>
        <td class="num">${dias(r.idade_med_d)}</td>
        <td class="num">${r.idade_max_d != null ? dias(r.idade_max_d) : "—"}</td>
      </tr>`;
    }).join("");

    // Cobertura: peso é manual e só existe em alguns formulários — a lista vem do dado.
    if ($("statsTktPeso")) {
      if (cob && cob.nos_forms) {
        const nomes = (cob.forms || []).map(esc).join(" e ");
        $("statsTktPeso").innerHTML =
          `Peso preenchido em <b>${int(cob.com_peso)}</b> de <b>${int(cob.nos_forms)}</b> tickets dos formulários `
          + `que usam o campo (<b>${KPIS.fmtPct(100 * cob.com_peso / cob.nos_forms, 1)}</b>) · `
          + `${int(cob.total)} tickets no recorte inteiro · campo manual, só em ${nomes}`;
      } else {
        $("statsTktPeso").textContent = "";
      }
    }

    // Dois gráficos de barras AGRUPADAS (x = faixa, 1 dataset por peso). "(sem peso)" fica FORA:
    // milhares ao lado de unidades esmagariam a escala — ele vive só na tabela.
    // 0 → null para o rotuloBarrasGrupo não escrever "0" em cada faixa vazia.
    const cfg = (campo) => {
      const o = opts({ y: { beginAtZero: true, grace: "18%" } });
      o.plugins.legend = { display: true, position: "top",
        labels: { boxWidth: 12, usePointStyle: true, pointStyle: "rect", color: CHART_TEXT, font: { size: 11 } } };
      return {
        type: "bar",
        data: {
          labels: FAIXAS_VIDA,
          datasets: comPeso.map((r) => ({
            label: r.peso,
            data: (r[campo] || []).map((v) => Number(v) || null),
            backgroundColor: COR_PESO[r.peso] || "#a78bfa",
            borderRadius: 5, borderSkipped: false,
          })),
        },
        options: o,
        // Rótulo DENTRO da barra (cai para cima quando a barra é baixa demais). Só as faixas
        // COM ticket recebem número, porque o 0 virou null acima.
        plugins: [rotuloDentroBarra],
      };
    };
    novoChart("chartTktPesoFechados", cfg("buckets_fechados"));
    novoChart("chartTktPesoAbertos", cfg("buckets_abertos"));
    // Sem delta vs período anterior de propósito: a coorte anterior teve mais tempo para fechar,
    // então qualquer delta de % fechado ou de vida seria viés de maturação, não melhora/piora.
  }

  // ── Volume e vida por Serviço N2 ──
  // 1 barra por serviço, empilhada abertos+fechados (soma = volume), já ordenada por volume
  // pela RPC. A vida mediana dos FECHADOS vai na ponta direita. '(sem serviço)' fica FORA do
  // gráfico (3,2 mil contra 1 esmagaria a escala) e vira a linha de cobertura embaixo.
  const COR_TKT_ABERTOS = "#fbbf24";    // âmbar — a mesma do KPI card "Em aberto"
  const COR_TKT_FECHADOS = "#34d399";   // verde — a mesma do KPI card "Fechados"
  const SERVICO_SEM = "(sem serviço)";  // CONTRATO com o COALESCE de servico_lin na migration
  const SERVICO_N_MIN = 10;             // mesmo corte do bloco de Peso: abaixo disso, ⚠

  function renderTktServico(linhas, t) {
    if (!$("chartTktServico")) return;
    const stats = $("statsTktServico"), sub = $("subTktServico");
    const int = (x) => KPIS.fmtInt(x || 0);
    const vazio = (msg) => {
      novoChart("chartTktServico", {
        type: "bar", data: { labels: [], datasets: [] },
        options: { responsive: true, maintainAspectRatio: false, indexAxis: "y",
                   plugins: { legend: { display: false }, tooltip: { enabled: false } },
                   scales: { x: { display: false }, y: { display: false } } },
      });
      if (stats) stats.textContent = msg;
    };

    // undefined (≠ []) = JSON guardado por uma versão ANTERIOR do site (os params da RPC não
    // mudaram, então sem o bump do ?v= o cache serve a resposta velha, sem por_servico).
    if (linhas === undefined) {
      vazio("Recarregue a página (Ctrl+F5) — resposta em cache de uma versão anterior.");
      return;
    }
    linhas = linhas || [];
    const semServico = linhas.find((r) => r.servico === SERVICO_SEM);
    const lin = linhas.filter((r) => r.servico !== SERVICO_SEM);   // já vem em volume desc

    // Mesmos dois filtros que apagam o pedaço âmbar por definição (ver o bloco de Peso).
    const avisos = [];
    if (t.porFechamento) avisos.push("modo <b>Fechamento</b>: os abertos (âmbar) saem do recorte");
    if ((t.statuses || []).length) avisos.push("filtro de <b>Status</b>: a divisão aberto/fechado reflete só o status escolhido");
    if (sub) sub.innerHTML = "Volume por tipo de serviço · vida mediana dos fechados na ponta da barra"
      + (avisos.length ? ` — ${avisos.join(" · ")}` : "");

    if (!lin.length) { vazio("Nenhum ticket com Serviço N2 preenchido no recorte"); return; }

    // Cobertura calculada do próprio dado (a linha '(sem serviço)' é o complemento) — nunca
    // cravada no HTML: o campo é manual e a cobertura muda sozinha.
    if (stats) {
      const comN = lin.reduce((a, r) => a + (Number(r.total) || 0), 0);
      const semN = semServico ? Number(semServico.total) || 0 : 0;
      const tot = comN + semN;
      stats.innerHTML = tot
        ? `Serviço preenchido em <b>${int(comN)}</b> de <b>${int(tot)}</b> tickets do recorte `
          + `(<b>${KPIS.fmtPct(100 * comN / tot, 1)}</b>) · os <b>${int(semN)}</b> sem o campo ficam `
          + `fora do gráfico · campo manual, só nos formulários de N2`
        : "";
    }

    novoChart("chartTktServico", {
      type: "bar",
      data: {
        labels: lin.map((r) => r.servico),   // nome COMPLETO (o tick trunca; o tooltip não)
        datasets: [
          // Abertos ancorado no ZERO: é o pedaço acionável e, no zero, dá p/ comparar linha a
          // linha. A ponta direita sobra p/ os fechados — que é onde entra a vida mediana deles.
          { label: "Abertos", data: lin.map((r) => Number(r.abertos) || 0),
            backgroundColor: COR_TKT_ABERTOS, borderRadius: 4, borderSkipped: "middle", maxBarThickness: 32 },
          { label: "Fechados", data: lin.map((r) => Number(r.fechados) || 0),
            backgroundColor: COR_TKT_FECHADOS, borderRadius: 4, borderSkipped: "middle", maxBarThickness: 32 },
        ],
      },
      options: {
        indexAxis: "y",   // barra HORIZONTAL: nome de serviço não cabe em eixo vertical
        responsive: true, maintainAspectRatio: false,
        // axis:"y" é obrigatório: sem ele o modo index agrupa pelo eixo X e o hover pega errado.
        interaction: { mode: "index", intersect: false, axis: "y" },
        plugins: {
          legend: { display: true, position: "top",
            labels: { boxWidth: 12, usePointStyle: true, pointStyle: "rect", color: CHART_TEXT, font: { size: 11 } } },
          tooltip: {
            callbacks: {
              label: (c) => `${c.dataset.label}: ${KPIS.fmtInt(c.parsed.x || 0)}`,
              afterBody: (items) => {
                const r = lin[items[0].dataIndex];
                const l = [`Total: ${int(r.total)} · ${KPIS.fmtPct(r.taxa_fech_pct, 1)} fechado`];
                l.push(r.vida_med_d == null
                  ? "Vida mediana: — (nenhum fechado no recorte)"
                  : `Vida mediana dos fechados: ${KPIS.fmtDias(r.vida_med_d)} (n=${int(r.vida_n)})`);
                if (r.idade_med_d != null) l.push(`Idade mediana dos abertos: ${KPIS.fmtDias(r.idade_med_d)}`);
                if ((r.vida_n || 0) < SERVICO_N_MIN) l.push("⚠ n pequeno: a mediana pula com 1 ticket");
                return l;
              },
            },
          },
          rotuloBarraH: {
            pontas: lin.map((r) => ({
              texto: r.vida_med_d == null ? "" : KPIS.fmtDias(r.vida_med_d),
              alerta: (r.vida_n || 0) < SERVICO_N_MIN,
              prefixo: int(r.total),   // só aparece se a barra for fina demais p/ número dentro
            })),
          },
        },
        scales: {
          // X = eixo de VALOR. O grace reserva a folga à direita onde o texto da ponta é escrito.
          x: { stacked: true, beginAtZero: true, grace: "12%",
               grid: { color: GRID }, ticks: { precision: 0 } },
          // Y = categorias. autoSkip:false porque a decisão é MOSTRAR TODOS os tipos.
          y: { stacked: true, grid: { display: false },
               ticks: { autoSkip: false, color: CHART_TEXT, font: { size: 11 },
                 callback(v) {
                   const s = String(this.getLabelForValue(v));   // em escala category, v é o índice
                   const lim = this.chart.width < 520 ? 14 : 24;
                   return s.length > lim ? s.slice(0, lim - 1) + "…" : s;
                 } } },
        },
      },
      plugins: [rotuloBarraH],
    });
  }

  // ── Escalado errado (escalonamento indevido do N1 para o N2) ──
  // Checkbox manual do Octadesk (custom_field 'escalado_errado' → agg_tickets_fato). TRÊS
  // estados: Sim, Não e NÃO RESPONDIDO — que hoje é a esmagadora maioria, porque o campo
  // entrou em nov/2026 (59 respondidos em 4.571 tickets na janela, medido 02/12). Daí as
  // duas decisões do card:
  //   • a TAXA é sim / RESPONDIDOS — sobre o total daria sempre ~0 e esconderia o problema;
  //   • a COBERTURA vai escrita embaixo do gráfico, senão a taxa mente por omissão.
  // Barra empilhada = volume respondido (errou / acertou); linha no eixo da DIREITA = a taxa.
  // Bucket com menos de ESCALADO_N_MIN respostas vira TRIÂNGULO na linha: com n=1 a taxa
  // salta de 0 a 100 e não quer dizer nada. O grão (dia/semana/mês) vem do servidor, em
  // cob.grao, e acompanha o tamanho do período.
  const COR_ESC_SIM = "#f87171";    // vermelho — escalou errado
  const COR_ESC_NAO = "#34d399";    // verde — a mesma de "Fechados"
  const COR_ESC_TAXA = "#d97706";   // âmbar ESCURO — a linha da taxa e os rótulos dela.
  // Não é o #fbbf24 dos outros gráficos de propósito: lá o âmbar é PREENCHIMENTO de barra,
  // aqui vira TEXTO fino (o valor da taxa), e o tom claro some no fundo branco do tema claro.
  const ESCALADO_N_MIN = 10;        // mesmo corte de Peso e Serviço N2
  const ESC_GRAO_TXT = { dia: "por dia", semana: "por semana", mes: "por mês" };

  function renderTktEscalado(linhas, cob, t) {
    if (!$("chartTktEscalado")) return;
    const stats = $("statsTktEscalado"), sub = $("subTktEscalado");
    const int = (x) => KPIS.fmtInt(x || 0);
    const vazio = (msg) => {
      novoChart("chartTktEscalado", {
        type: "bar", data: { labels: [], datasets: [] },
        options: { responsive: true, maintainAspectRatio: false,
                   plugins: { legend: { display: false }, tooltip: { enabled: false } },
                   scales: { x: { display: false }, y: { display: false } } },
      });
      if (stats) stats.textContent = msg;
    };

    // undefined (≠ []) = JSON guardado por uma versão ANTERIOR do site: os params da RPC não
    // mudaram, então sem o bump do ?v= o cache serve a resposta velha, sem por_escalado.
    if (linhas === undefined) {
      vazio("Recarregue a página (Ctrl+F5) — resposta em cache de uma versão anterior.");
      return;
    }
    linhas = linhas || [];
    cob = cob || {};
    const grao = cob.grao || "dia";
    // Rótulo do eixo. Na SEMANA vai o intervalo ("02–08/11"), não só o começo: "sem 02/11"
    // deixava o leitor adivinhando onde a semana termina. Dia e mês se explicam sozinhos e
    // ficam curtos no eixo — para os três, o intervalo exato vai no título do tooltip, que
    // é também onde aparece que o primeiro e o último balde costumam ser PARCIAIS.
    // `ini`/`fim` vêm da RPC já cortados pelo período; o || bucket é o resguardo para uma
    // resposta em cache anterior a esta versão.
    const dm = (iso) => KPIS.fmtDiaCurto(iso);              // "2026-11-02" → "02/11"
    const pontas = (r) => [r.ini || r.bucket, r.fim || r.bucket];
    const intervalo = (r) => {
      const [ini, fim] = pontas(r);
      if (ini === fim) return dm(ini);
      // Mesmo mês: escreve o mês uma vez só ("02–08/11"); virada de mês: por extenso.
      return ini.slice(5, 7) === fim.slice(5, 7)
        ? `${ini.slice(8, 10)}–${dm(fim)}`
        : `${dm(ini)}–${dm(fim)}`;
    };
    const rotulo = (r) => (grao === "mes" ? KPIS.fmtMes(r.bucket)
                         : grao === "semana" ? intervalo(r)
                         : dm(r.bucket));

    // Os dois filtros que mexem no recorte de forma não óbvia. O de Fechamento morde fundo
    // aqui: quase todo ticket com o campo respondido está em "Pendente" (aberto).
    const avisos = [];
    if (t.porFechamento) avisos.push("modo <b>Fechamento</b>: quase todo ticket com o campo respondido ainda está ABERTO, então o recorte encolhe muito");
    if ((t.statuses || []).length) avisos.push("filtro de <b>Status</b> ativo");
    if (sub) sub.innerHTML = `Tickets N2 com o campo respondido, ${ESC_GRAO_TXT[grao] || ""} · a linha é a taxa sobre os respondidos`
      + (avisos.length ? ` — ${avisos.join(" · ")}` : "");

    if (!linhas.length) {
      vazio("Nenhum ticket N2 com \"Escalado errado\" respondido no recorte — o campo é opcional e entrou em nov/2026; amplie o período");
      return;
    }

    // Cobertura tirada do próprio dado (nunca cravada no HTML): o campo é manual e a cobertura
    // sobe sozinha conforme o time adota. 'nos_forms' = tickets dos formulários que de fato
    // usam o campo, que é o denominador honesto do preenchimento.
    if (stats) {
      const resp = Number(cob.respondidos) || 0;
      const sim = Number(cob.sim) || 0;
      const nosForms = Number(cob.nos_forms) || 0;
      const forms = Array.isArray(cob.forms) ? cob.forms : [];
      stats.innerHTML = `Escalonamento indevido em <b>${int(sim)}</b> de <b>${int(resp)}</b> respondidos `
        + `(<b>${KPIS.fmtPct(resp ? 100 * sim / resp : 0, 1)}</b>) · campo respondido em <b>${int(resp)}</b> `
        + `de <b>${int(nosForms)}</b> tickets dos formulários que o usam `
        + `(<b>${KPIS.fmtPct(nosForms ? 100 * resp / nosForms : 0, 1)}</b>)`
        + (forms.length ? ` · ${forms.map(esc).join(" · ")}` : "")
        + (resp < ESCALADO_N_MIN ? " · ⚠ amostra pequena no recorte" : "");
    }

    const baixa = (r) => (Number(r.respondidos) || 0) < ESCALADO_N_MIN;
    const maxPct = linhas.reduce((a, r) => Math.max(a, Number(r.pct_sim) || 0), 0);

    novoChart("chartTktEscalado", {
      type: "bar",
      data: {
        labels: linhas.map(rotulo),
        datasets: [
          // 0 → null: barra de altura zero não tem número para mostrar, e o rótulo "0"
          // empilhado em cima do outro segmento só suja a leitura.
          { label: "Escalado errado", data: linhas.map((r) => Number(r.sim) || null),
            backgroundColor: COR_ESC_SIM, borderRadius: 4, maxBarThickness: 46 },
          { label: "Escalado certo", data: linhas.map((r) => Number(r.nao) || null),
            backgroundColor: COR_ESC_NAO, borderRadius: 4, maxBarThickness: 46 },
          // Linha por ÚLTIMO no array: em gráfico misto o último dataset desenha por cima.
          { label: "Taxa", type: "line", yAxisID: "y1",
            data: linhas.map((r) => Number(r.pct_sim) || 0),
            borderColor: COR_ESC_TAXA, backgroundColor: COR_ESC_TAXA,
            borderWidth: 2, tension: 0.3,
            pointStyle: linhas.map((r) => (baixa(r) ? "triangle" : "circle")),
            pointRadius: linhas.map((r) => (baixa(r) ? 6 : 3)) },
        ],
      },
      options: (() => {
        // Eixo da ESQUERDA = contagem (empilhada); da DIREITA = a taxa. O suggestedMax do y1
        // acompanha o pico (não trava em 100), senão com taxa de 11 por cento a linha fica
        // rasteira no fundo e não se lê movimento nenhum.
        const o = opts({
          x: { stacked: true, grid: { color: GRID }, ticks: { color: CHART_TEXT, font: { size: 11 } } },
          y: { stacked: true, beginAtZero: true, grace: "18%", position: "left",
               grid: { color: GRID }, ticks: { precision: 0, color: CHART_TEXT } },
          y1: { position: "right", beginAtZero: true,
                suggestedMax: Math.min(100, Math.max(10, Math.ceil(maxPct * 1.4))),
                grid: { display: false },
                ticks: { color: COR_ESC_TAXA, font: { size: 10 }, callback: (v) => `${v}%` } },
        }, true);
        // Legenda NATIVA (sem generateLabels próprio) — então não precisa de fontColor por
        // item; o `color` de labels basta e acompanha o tema.
        o.plugins.legend = { display: true, position: "top",
          labels: { boxWidth: 12, color: CHART_TEXT, font: { size: 11 } } };
        o.plugins.tooltip = {
          mode: "index", intersect: false,
          callbacks: {
            // Título = o intervalo que a barra realmente cobre. No primeiro e no último
            // balde ele é menor que o grão (o período corta no meio), e é assim que o
            // leitor descobre que "Ago/26" ali são só os últimos dias de agosto.
            title: (items) => {
              const [ini, fim] = pontas(linhas[items[0].dataIndex]);
              return ini === fim ? dm(ini) : `${dm(ini)} a ${dm(fim)}`;
            },
            label: (c) => (c.dataset.yAxisID === "y1"
              ? `Taxa: ${KPIS.fmtPct(c.parsed.y || 0, 1)}`
              : `${c.dataset.label}: ${KPIS.fmtInt(c.parsed.y || 0)}`),
            afterBody: (items) => {
              const r = linhas[items[0].dataIndex];
              const l = [`Respondidos: ${int(r.respondidos)}`];
              if (baixa(r)) l.push(`⚠ amostra pequena (${int(r.respondidos)}): a taxa pula com 1 ticket`);
              return l;
            },
          },
        };
        // Números na tela: contagem dentro de cada segmento da barra, taxa em cima do ponto
        // da linha. maxPontos 20 cobre o pior caso do grão automático (período de 14 dias =
        // 15 barras); acima disso o rótulo da linha se cala sozinho, p/ não virar borrão.
        // Taxa ZERO não ganha rótulo: na maior parte dos intervalos ela é 0 e uma fileira
        // de "0,0%" só suja o gráfico e briga com o número da barra, que ali é o que
        // interessa. String vazia = o plugin não escreve nada (a linha continua inteira).
        o.plugins.rotuloPontos = { maxPontos: 20,
          fmt: (v) => (v > 0 ? KPIS.fmtPct(v, v < 10 ? 1 : 0) : "") };
        return o;
      })(),
      plugins: [rotuloDentroBarra, rotuloPontos],
    });
  }

  // ── Escalado errado por MÊS (histórico completo, fora da janela) ──
  // Mesmo campo do card de cima, outra fonte e outra pergunta. O de cima responde "como está
  // a semana que eu filtrei"; este responde "o que mudou de mês para mês desde que o campo
  // existe" — e para isso não pode depender nem da janela de JANELA_DIAS da tabela-fato (o mês
  // cairia fora dela ao envelhecer, nov/2026 inclusive) nem dos filtros da barra. Por isso lê
  // agg_tickets_escalado_mes, uma tabela própria de ~12 linhas, e é o ÚNICO card da aba que
  // ignora período e filtros — o subtítulo e o tooltip precisam dizer isso, senão o primeiro
  // filtro que não mexer no gráfico vira suspeita de bug.
  //
  // A COBERTURA (respondidos ÷ tickets dos formulários que usam o campo) pesa tanto quanto a
  // taxa: foi de 0,2 por cento em abr/2026 a 97 em dez/2026. Sem ela na tela, abril (0 por
  // cento de erro) vira "antes era melhor", quando antes era só ninguém marcando. Daí o 2º
  // critério de triângulo: out/2026 tem 19 respostas (passa em ESCALADO_N_MIN) e 4 por cento
  // de cobertura (não passa em ESC_COB_MIN) — a taxa dele ainda não vale como retrato do mês.
  const ESC_MES_MAX = 12;   // meses no eixo: a tabela guarda tudo, o eixo é que não cabe
  const ESC_COB_MIN = 20;   // cobertura (%) abaixo da qual a taxa do mês é amostra, não retrato

  function renderTktEscaladoMes(linhas) {
    if (!$("chartTktEscaladoMes")) return;
    const stats = $("statsTktEscaladoMes");
    const int = (x) => KPIS.fmtInt(x || 0);
    const vazio = (msg) => {
      novoChart("chartTktEscaladoMes", {
        type: "bar", data: { labels: [], datasets: [] },
        options: { responsive: true, maintainAspectRatio: false,
                   plugins: { legend: { display: false }, tooltip: { enabled: false } },
                   scales: { x: { display: false }, y: { display: false } } },
      });
      if (stats) stats.textContent = msg;
    };

    // null = a leitura da tabela falhou (rede/RLS). Difere de [] (tabela vazia), que é um
    // estado legítimo — e de undefined, que aqui não acontece: a fonte é uma tabela, não uma
    // chave nova dentro de um JSON em cache.
    if (linhas === null) {
      vazio("Não consegui carregar o histórico mensal — recarregue a página (Ctrl+F5).");
      return;
    }
    const todos = (linhas || []).slice()
      .sort((a, b) => (a.mes < b.mes ? -1 : a.mes > b.mes ? 1 : 0));
    const ms = todos.slice(-ESC_MES_MAX);
    if (!ms.length) {
      vazio("Ainda não há nenhum mês com \"Escalado errado\" respondido — o campo é opcional e começou a ser usado em nov/2026.");
      return;
    }

    const taxa = (r) => {
      const n = Number(r.respondidos) || 0;
      return n ? 100 * (Number(r.sim) || 0) / n : 0;
    };
    const cob = (r) => {
      const n = Number(r.nos_forms) || 0;
      return n ? 100 * (Number(r.respondidos) || 0) / n : 0;
    };
    const baixa = (r) => (Number(r.respondidos) || 0) < ESCALADO_N_MIN || cob(r) < ESC_COB_MIN;
    // Último dia do mês: dia 0 do mês SEGUINTE. Como `m` já vem 1-based do ISO, Date.UTC(a, m, 0)
    // é exatamente isso, e o UTC evita o fuso mexer na virada.
    const fimDoMes = (iso) => {
      const [a, m] = iso.split("-").map(Number);
      return new Date(Date.UTC(a, m, 0)).toISOString().slice(0, 10);
    };
    // `ate` vem da RPC/tabela (o sync carimba o dia que o mês cobre): no mês corrente é o dia
    // do último sync. É o que deixa escrever "parcial" sem adivinhar pela data do navegador.
    const parcial = (r) => !!r.ate && r.ate < fimDoMes(r.mes);
    const titulo = (r) => KPIS.fmtMes(r.mes)
      + (parcial(r) ? ` — parcial, até ${KPIS.fmtDiaCurto(r.ate)}` : "");

    const ult = ms[ms.length - 1];
    const forms = Array.isArray(ult.forms) ? ult.forms : [];
    if (stats) {
      stats.innerHTML = `<b>${KPIS.fmtMes(ult.mes)}</b>`
        + (parcial(ult) ? ` (parcial, até ${KPIS.fmtDiaCurto(ult.ate)})` : "")
        + `: escalonamento indevido em <b>${int(ult.sim)}</b> de <b>${int(ult.respondidos)}</b> `
        + `respondidos (<b>${KPIS.fmtPct(taxa(ult), 1)}</b>) · campo respondido em `
        + `<b>${KPIS.fmtPct(cob(ult), 1)}</b> dos <b>${int(ult.nos_forms)}</b> tickets dos `
        + `formulários que o usam · série de ${ms.length} ${ms.length === 1 ? "mês" : "meses"} `
        + `(${KPIS.fmtMes(ms[0].mes)} → ${KPIS.fmtMes(ult.mes)})`
        + (forms.length ? ` · ${forms.map(esc).join(" · ")}` : "");
    }

    const maxPct = ms.reduce((a, r) => Math.max(a, taxa(r)), 0);

    novoChart("chartTktEscaladoMes", {
      type: "bar",
      data: {
        labels: ms.map((r) => KPIS.fmtMes(r.mes)),
        datasets: [
          // 0 → null: barra de altura zero não tem número para mostrar, e o rótulo "0"
          // empilhado em cima do outro segmento só suja a leitura.
          { label: "Escalado errado", data: ms.map((r) => Number(r.sim) || null),
            backgroundColor: COR_ESC_SIM, borderRadius: 4, maxBarThickness: 46 },
          { label: "Escalado certo", data: ms.map((r) => Number(r.nao) || null),
            backgroundColor: COR_ESC_NAO, borderRadius: 4, maxBarThickness: 46 },
          // Linha por ÚLTIMO no array: em gráfico misto o último dataset desenha por cima.
          { label: "Taxa", type: "line", yAxisID: "y1", data: ms.map(taxa),
            borderColor: COR_ESC_TAXA, backgroundColor: COR_ESC_TAXA,
            borderWidth: 2, tension: 0.3,
            pointStyle: ms.map((r) => (baixa(r) ? "triangle" : "circle")),
            pointRadius: ms.map((r) => (baixa(r) ? 6 : 3)) },
        ],
      },
      options: (() => {
        const o = opts({
          x: { stacked: true, grid: { color: GRID }, ticks: { color: CHART_TEXT, font: { size: 11 } } },
          // grace maior que os 18 por cento do card de cima: aqui a barra é o volume de um MÊS
          // inteiro e encostava no topo.
          y: { stacked: true, beginAtZero: true, grace: "30%", position: "left",
               grid: { color: GRID }, ticks: { precision: 0, color: CHART_TEXT } },
          // Fator 1,15 (o card de cima usa 1,4) para jogar a linha da taxa para a FAIXA ALTA
          // do gráfico, acima do topo das barras. Com folga grande aqui, a linha cruzava por
          // dentro da barra e o rótulo da taxa brigava pixel a pixel com o número do segmento
          // ("6,6%" em cima do "99"). Com 1,15 o mês de taxa máxima encosta no topo e as duas
          // leituras ficam em faixas separadas: barras embaixo, taxa em cima.
          y1: { position: "right", beginAtZero: true,
                suggestedMax: Math.min(100, Math.max(10, Math.ceil(maxPct * 1.15))),
                grid: { display: false },
                ticks: { color: COR_ESC_TAXA, font: { size: 10 }, callback: (v) => `${v}%` } },
        }, true);
        // Legenda NATIVA (sem generateLabels próprio) — então o `color` de labels basta e
        // acompanha o tema; com gerador próprio seria preciso fontColor por item.
        o.plugins.legend = { display: true, position: "top",
          labels: { boxWidth: 12, color: CHART_TEXT, font: { size: 11 } } };
        o.plugins.tooltip = {
          mode: "index", intersect: false,
          callbacks: {
            title: (items) => titulo(ms[items[0].dataIndex]),
            label: (c) => (c.dataset.yAxisID === "y1"
              ? `Taxa: ${KPIS.fmtPct(c.parsed.y || 0, 1)}`
              : `${c.dataset.label}: ${KPIS.fmtInt(c.parsed.y || 0)}`),
            afterBody: (items) => {
              const r = ms[items[0].dataIndex];
              const l = [
                `Respondidos: ${int(r.respondidos)} de ${int(r.nos_forms)} tickets dos formulários que usam o campo`,
                `Cobertura: ${KPIS.fmtPct(cob(r), 1)}`,
              ];
              if ((Number(r.respondidos) || 0) < ESCALADO_N_MIN) {
                l.push(`⚠ amostra pequena (${int(r.respondidos)}): a taxa pula com 1 ticket`);
              }
              if (cob(r) < ESC_COB_MIN) {
                l.push("⚠ cobertura baixa: a taxa mede quem respondeu, não o mês inteiro");
              }
              return l;
            },
          },
        };
        // Taxa ZERO não ganha rótulo (fileira de "0,0%" nos meses antigos só suja e briga com
        // o número da barra, que ali é o que interessa). String vazia = o plugin não escreve.
        // `halo`: aqui a barra é o volume do MÊS e sobe muito, então a linha passa por dentro
        // dela — sem o contorno, o âmbar escuro em cima do verde fica ilegível.
        o.plugins.rotuloPontos = { maxPontos: 20, halo: "rgba(255,255,255,.92)",
          fmt: (v) => (v > 0 ? KPIS.fmtPct(v, v < 10 ? 1 : 0) : "") };
        return o;
      })(),
      plugins: [rotuloDentroBarra, rotuloPontos],
    });
  }

  // Popula os dropdowns de filtro de tickets (formulários/analistas via RPC; status fixo).
  const TKT_STATUS = ["Novo", "Em andamento", "Pendente", "Resolvido", "Cancelado"];
  async function popularTktFiltros() {
    // Só-gestão. Sem esta guarda o analista dispararia tickets_opcoes() em TODO login —
    // era o maior gerador de sort em disco do app (ver o comentário em carregar()).
    if (ehAnalista()) return;
    const painel = $("tktFormMultiPanel");
    if (painel && !painel.querySelector(".multi-opt")) painel.innerHTML = `<div class="multi-nota">Carregando…</div>`;
    let ops;
    try {
      ops = await API.ticketsOpcoes();
    } catch (e) {
      console.error(e);
      if (painel && !painel.querySelector(".multi-opt")) painel.innerHTML = `<div class="multi-nota">Formulários indisponíveis</div>`;
      return;
    }
    const forms = ops.forms || [];
    // Formulário = múltipla escolha (checkboxes); os indicadores somam os selecionados.
    if (painel) painel.innerHTML = forms.length
      ? forms.map((n) => `<label class="multi-opt"><input type="checkbox" value="${esc(n)}"> ${esc(n)}</label>`).join("")
      : `<div class="multi-nota">Sem formulários</div>`;
    const validos = new Set(forms);
    estado.tkt.forms = (estado.tkt.forms || []).filter((f) => validos.has(f));   // descarta os que sumiram
    atualizarTktFormMulti();
    // Status = múltipla escolha (lista fixa TKT_STATUS); os indicadores somam os selecionados.
    $("tktStatusMultiPanel").innerHTML = TKT_STATUS.map((s) =>
      `<label class="multi-opt"><input type="checkbox" value="${esc(s)}"> ${esc(s)}</label>`).join("");
    atualizarTktStatusMulti();
    // Analista = múltipla escolha; value = assigned_id (casa todos os tickets da pessoa, mesmo
    // renomeada no Octadesk), rótulo = nome atual. Os indicadores somam os selecionados.
    const analistas = ops.analistas || [];
    tktAnalistaNomes = new Map(analistas.map((a) => [String(a.id), a.nome]));
    $("tktAnalistaMultiPanel").innerHTML = analistas.length
      ? analistas.map((a) => `<label class="multi-opt"><input type="checkbox" value="${esc(a.id)}"> ${esc(a.nome)}</label>`).join("")
      : `<div class="multi-nota">Sem analistas</div>`;
    const idsValidos = new Set(analistas.map((a) => String(a.id)));
    estado.tkt.analistas = (estado.tkt.analistas || []).filter((id) => idsValidos.has(id));
    atualizarTktAnalistaMulti();
    // Serviço N2 e Peso = campos personalizados do Octadesk (custom_field). A RPC só lista os
    // valores presentes na janela; ticket sem o campo não aparece (NULL não é opção de filtro).
    popularTktLista("tktServicoMultiPanel", ops.servicos_n2 || [], "servicos",
      "Sem serviço N2", atualizarTktServicoMulti);
    popularTktLista("tktPesoMultiPanel", ops.pesos || [], "pesos", "Sem peso", atualizarTktPesoMulti);
  }

  // Preenche um multi de lista simples (value = rótulo) e descarta do estado o que sumiu.
  function popularTktLista(panelId, valores, campo, vazio, atualizar) {
    const painel = $(panelId);
    if (!painel) return;
    painel.innerHTML = valores.length
      ? valores.map((v) => `<label class="multi-opt"><input type="checkbox" value="${esc(v)}"> ${esc(v)}</label>`).join("")
      : `<div class="multi-nota">${esc(vazio)}</div>`;
    const validos = new Set(valores);
    estado.tkt[campo] = (estado.tkt[campo] || []).filter((v) => validos.has(v));
    atualizar();
  }

  // Multi-seletor genérico da aba Tickets (sem exclusividade; vazio = todos). Reflete o array
  // de estado nos checkboxes + rótulo do botão.
  // `rotular(valor)` traduz o valor do checkbox p/ exibição (analista: id → nome).
  function atualizarTktMulti(panelId, labelId, btnId, valores, vazio, plural, rotular = (v) => v) {
    const painel = $(panelId);
    if (!painel) return;
    const sel = new Set(valores || []);
    painel.querySelectorAll("input[type=checkbox]").forEach((b) => { b.checked = sel.has(b.value); });
    const nomes = [...sel].map(rotular);
    const lbl = $(labelId);
    if (lbl) lbl.textContent = nomes.length === 0 ? vazio
      : nomes.length === 1 && nomes[0].length <= 26 ? nomes[0]
      : `${nomes.length} ${plural}`;
    const btn = $(btnId);
    if (btn) btn.title = nomes.length ? nomes.join(" · ") : vazio;
  }
  let tktAnalistaNomes = new Map();   // id (assigned_id) → nome, p/ o rótulo do multi de analista
  const atualizarTktFormMulti = () =>
    atualizarTktMulti("tktFormMultiPanel", "tktFormMultiLabel", "tktFormMultiBtn", estado.tkt.forms, "Todos os formulários", "formulários");
  const atualizarTktStatusMulti = () =>
    atualizarTktMulti("tktStatusMultiPanel", "tktStatusMultiLabel", "tktStatusMultiBtn", estado.tkt.statuses, "Todos os status", "status");
  const atualizarTktAnalistaMulti = () =>
    atualizarTktMulti("tktAnalistaMultiPanel", "tktAnalistaMultiLabel", "tktAnalistaMultiBtn", estado.tkt.analistas,
      "Todos os analistas", "analistas", (id) => tktAnalistaNomes.get(id) || id);
  const atualizarTktServicoMulti = () =>
    atualizarTktMulti("tktServicoMultiPanel", "tktServicoMultiLabel", "tktServicoMultiBtn", estado.tkt.servicos,
      "Todos os serviços N2", "serviços N2");
  const atualizarTktPesoMulti = () =>
    atualizarTktMulti("tktPesoMultiPanel", "tktPesoMultiLabel", "tktPesoMultiBtn", estado.tkt.pesos,
      "Todos os pesos", "pesos");

  function fecharTktMulti(panelId, btnId) {
    const painel = $(panelId);
    if (painel && !painel.hidden) {
      painel.hidden = true;
      const btn = $(btnId);
      if (btn) btn.setAttribute("aria-expanded", "false");
    }
  }
  const fecharTktFormMulti = () => fecharTktMulti("tktFormMultiPanel", "tktFormMultiBtn");
  const fecharTktStatusMulti = () => fecharTktMulti("tktStatusMultiPanel", "tktStatusMultiBtn");
  const fecharTktAnalistaMulti = () => fecharTktMulti("tktAnalistaMultiPanel", "tktAnalistaMultiBtn");

  // Download client-side de CSV (separador ';' + BOM p/ abrir certo no Excel pt-BR).
  function baixarCSV(nomeArq, cabecalho, linhas) {
    const esc = (v) => {
      const s = v == null ? "" : String(v);
      return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const csv = [cabecalho, ...linhas].map((row) => row.map(esc).join(";")).join("\r\n");
    const blob = new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = nomeArq;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  // Gera um Excel (SpreadsheetML 2003 — XML puro, o Excel abre nativo) SEM biblioteca
  // externa/CDN, respeitando a CSP. `abas` = [{nome, linhas}]; cada célula é primitivo
  // (número vira Number) OU {v, s} com s = id de estilo ("t" título, "h" cabeçalho).
  function baixarExcel(nomeArq, abas) {
    const escX = (s) => String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
    const celula = (c) => {
      let v = c, s = null;
      if (c && typeof c === "object" && "v" in c) { v = c.v; s = c.s; }
      const attr = s ? ` ss:StyleID="${s}"` : "";
      if (typeof v === "number" && isFinite(v))
        return `<Cell${attr}><Data ss:Type="Number">${v}</Data></Cell>`;
      return `<Cell${attr}><Data ss:Type="String">${escX(v)}</Data></Cell>`;
    };
    const abaXml = (a) =>
      `<Worksheet ss:Name="${escX(a.nome)}"><Table>` +
      a.linhas.map((row) => `<Row>${(row || []).map(celula).join("")}</Row>`).join("") +
      `</Table></Worksheet>`;
    const xml =
      '<?xml version="1.0" encoding="UTF-8"?>\n<?mso-application progid="Excel.Sheet"?>\n' +
      '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"' +
      ' xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">' +
      '<Styles>' +
      '<Style ss:ID="t"><Font ss:Bold="1" ss:Size="13"/></Style>' +
      '<Style ss:ID="h"><Font ss:Bold="1"/><Interior ss:Color="#E8EAF0" ss:Pattern="Solid"/></Style>' +
      '</Styles>' + abas.map(abaXml).join("") + '</Workbook>';
    const blob = new Blob(["﻿" + xml], { type: "application/vnd.ms-excel;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = nomeArq;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  // Exporta a Distribuição de TMA. Aba "Resumo" = agregado da fila (já em memória, zero
  // banco). Aba "Por analista" = lida sob demanda via RPC tma_dist_analista_periodo (reusa
  // agg_analista_tma_dist_dia, sem espaço novo; escopada por RLS — gestor vê todos).
  async function exportarDistTma() {
    const d = estado.distTmaExport;
    if (!d) return;   // sem dados no período/fila atuais
    const r1 = (x) => (x == null ? "" : Math.round(x * 10) / 10);
    const btn = $("btnExportDistTma");
    if (btn) btn.disabled = true;

    const abas = [{ nome: "Resumo", linhas: [
      [{ v: "Distribuição de TMA — Resumo", s: "t" }],
      [`Período: ${d.ini} a ${d.fim} · Fila: ${d.filaLbl}`],
      [],
      [{ v: "Faixa", s: "h" }, { v: "Qtde. chats", s: "h" }],
      ...d.labels.map((lab, i) => [lab, d.counts[i] || 0]),
      [],
      [{ v: "Estatísticas", s: "h" }, ""],
      ["Média (min)", r1(d.media)],
      ["P50 (min)", r1(d.p50)],
      ["P90 (min)", r1(d.p90)],
      ["P95 (min)", r1(d.p95)],
      ["N (chats)", d.n],
    ] }];

    // Aba por analista (todas as filas — a tabela por-analista não é separada por fila).
    try {
      const rows = await API.tmaDistAnalistaPeriodo(d.ini, d.fim);
      if (rows.length) {
        const nomes = new Map((estado.dados.agentesDia || []).map((r) => [r.agent_id, r.agent_name]));
        if (estado.perfil && estado.perfil.agent_id)
          nomes.set(estado.perfil.agent_id, estado.perfil.agent_name);
        const labels = (rows[0].buckets || []).map((b) => b.label);
        const cab = [{ v: "Analista", s: "h" }, ...labels.map((l) => ({ v: l, s: "h" })),
          { v: "Total", s: "h" }, { v: "Média (min)", s: "h" },
          { v: "P50 (min)", s: "h" }, { v: "P90 (min)", s: "h" }, { v: "P95 (min)", s: "h" }];
        const linhasA = rows.map((a) => {
          const bmap = new Map((a.buckets || []).map((b) => [b.label, b.count || 0]));
          return [nomes.get(a.agent_id) || a.agent_id,
            ...labels.map((l) => bmap.get(l) || 0),
            a.n, r1(a.media_min), r1(a.p50_min), r1(a.p90_min), r1(a.p95_min)];
        });
        abas.push({ nome: "Por analista", linhas: [
          [{ v: "Distribuição de TMA — Por analista (todas as filas)", s: "t" }],
          [`Período: ${d.ini} a ${d.fim}`],
          [],
          cab,
          ...linhasA,
        ] });
      }
    } catch (e) {
      console.error(e);   // sem a aba por-analista, ainda exporta o Resumo
    }

    if (btn) btn.disabled = false;
    baixarExcel(`distribuicao_tma_${d.ini}_${d.fim}.xls`, abas);
  }

  // ══════════════ CATEGORIAS ══════════════

  function renderCategorias() {
    // Toggle Geral ↔ Por fila (só gestão; analista sempre vê o próprio "Geral") — antes do
    // guard de período p/ a troca de visão valer mesmo sem dados carregados.
    const porFila = !ehAnalista() && estado.catView === "fila";
    $("categoriasGeral").hidden = porFila;
    const pf = $("categoriasPorFila");
    if (pf) pf.hidden = !porFila;
    if (!estado.dados) return;   // sem dados ainda: só a troca de visão acima
    const p = periodo();
    if (!p) return;
    if (porFila) {
      preencherCategorias("tabelaCategoriasEC", "subCategoriasEC", 20, FILA_CATEGORIA.est_conv, true);
      preencherCategorias("tabelaCategoriasESP", "subCategoriasESP", 20, FILA_CATEGORIA.especializado, true);
    } else {
      preencherCategorias("tabelaCategorias", "subCategorias", 20, null, true);
    }
  }

  // ══════════════ RANKING ══════════════

  // Suporte Estrutural+Convencional e Suporte Especializado são times distintos, com top
  // performance próprio: o universo do ranking é o TIME, não o Suporte inteiro.
  const TIME_LABEL = {
    est_conv: "Suporte Estrutural + Convencional",
    especializado: "Suporte Especializado",
  };

  // Mediana de uma lista de números (base do piso de volume). Lista vazia → 0 (sem piso).
  function mediana(nums) {
    if (!nums.length) return 0;
    const v = [...nums].sort((a, b) => a - b);
    const m = v.length >> 1;
    return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
  }

  // Modo analista: em vez do ranking de todos (dado da equipe, escondido por RLS),
  // mostra só a POSIÇÃO do próprio analista NO PERÍODO do filtro de data, DENTRO do time
  // dele (via meu_ranking_periodo — ranqueia server-side, devolve só a linha dele).
  async function renderRankingAnalista() {
    $("btnExportRanking").style.display = "none";   // exportar/ordenar é só na visão da gestão
    const p = periodo();
    const sub = $("subRanking");
    const tbody = $("tabelaRanking").querySelector("tbody");
    if (!p) {
      if (sub) sub.textContent = "Sem dados";
      tbody.innerHTML = `<tr><td colspan="8" class="empty-note">Sem dados</td></tr>`;
      return;
    }
    const per = `${KPIS.fmtDiaCurto(p.inicio)} a ${KPIS.fmtDiaCurto(p.fim)}`;
    let r;
    try {
      r = await API.meuRankingPeriodo(p.inicio, p.fim, CONFIG.PESOS, CONFIG.TMA_LIMITE_MIN,
                                      CONFIG.RANKING_PISO_FRAC);
    } catch (e) { console.error(e); return; }
    if (!r) {
      if (sub) sub.textContent = `Sem dados · ${per}`;
      tbody.innerHTML = `<tr><td colspan="8" class="empty-note">Sem dados no período</td></tr>`;
      return;
    }
    // Sem posição = volume abaixo do piso do time. Ele continua vendo as próprias métricas
    // (a RPC devolve a linha), só não recebe um lugar no ranking.
    const time = TIME_LABEL[r.time_slug] || "Suporte";
    const posicionado = r.posicao != null;
    if (sub) sub.textContent = posicionado
      ? `Sua posição: #${r.posicao} de ${r.total} · ${time} · ${per}`
      : `Sem posição no período (volume abaixo do mínimo do time) · ${time} · ${per}`;
    tbody.innerHTML = `
      <tr>
        <td>${posicionado
          ? `<span class="pos-badge ${r.posicao <= 3 ? "top" + r.posicao : ""}">${r.posicao}</span>`
          : "—"}</td>
        <td>${esc(r.agent_name || "Você")}</td>
        <td class="num">${KPIS.fmtInt(r.volume)}</td>
        <td class="num">${KPIS.fmtPct(r.participacao_pct)}</td>
        <td class="num">${KPIS.fmtPct(r.engajamento_pct)}</td>
        <td class="num">${KPIS.fmtPct(r.csat_pct)}</td>
        <td class="num">${KPIS.fmtPct(r.resolvidos_pct)}</td>
        <td class="num">${r.tma_min != null ? KPIS.fmtDuracao(r.tma_min * 60) : "—"}</td>
      </tr>`;
  }

  // Gestão: ranking geral no PERÍODO do filtro de data do topo (Hoje/Ontem/semana/
  // mês + início/fim). Soma os dias de agg_agentes_dia por analista — mesmas colunas e
  // Score de antes, só que agora recortado por data (não mais pelo mês fixo).
  function renderRanking() {
    if (ehAnalista()) return renderRankingAnalista();

    const p = periodo();
    const tbody = $("tabelaRanking").querySelector("tbody");
    const sub = $("subRanking");
    if (!p) {
      if (sub) sub.textContent = "Sem dados";
      tbody.innerHTML = `<tr><td colspan="8" class="empty-note">Sem dados</td></tr>`;
      return;
    }
    if (sub) sub.textContent =
      `Score ponderado · ${KPIS.fmtDiaCurto(p.inicio)} a ${KPIS.fmtDiaCurto(p.fim)}`;

    // Agrega os dias do período por analista (agent_id).
    const porAgente = new Map();
    for (const r of estado.dados.agentesDia) {
      if (!entre(r.dia, p.inicio, p.fim)) continue;
      let a = porAgente.get(r.agent_id);
      if (!a) {
        a = { id: r.agent_id, nome: r.agent_name, volume: 0, tma_soma_seg: 0, tma_n: 0,
              csat_respondidos: 0, csat_satisfeitos: 0, csat_soma_score: 0,
              resolvidos_sim: 0, resolvidos_total: 0 };
        porAgente.set(r.agent_id, a);
      }
      a.volume += r.volume || 0;
      a.tma_soma_seg += r.tma_soma_seg || 0;
      a.tma_n += r.tma_n || 0;
      a.csat_respondidos += r.csat_respondidos || 0;
      a.csat_satisfeitos += r.csat_satisfeitos || 0;
      a.csat_soma_score += r.csat_soma_score || 0;
      a.resolvidos_sim += r.resolvidos_sim || 0;
      a.resolvidos_total += r.resolvidos_total || 0;
    }

    const linhas = [...porAgente.values()];

    // Bucket por categoria de fila: soma o volume por (agent, categoria) no período;
    // o analista entra na categoria de MAIOR volume (foco = % do volume nessa categoria).
    const filaPorAgente = new Map();
    for (const fr of (estado.dados.agentesFilaDia || [])) {
      if (!entre(fr.dia, p.inicio, p.fim)) continue;
      let f = filaPorAgente.get(fr.agent_id);
      if (!f) { f = { est_conv: 0, especializado: 0 }; filaPorAgente.set(fr.agent_id, f); }
      f[fr.categoria_slug] = (f[fr.categoria_slug] || 0) + (fr.volume || 0);
    }

    estado.rankingRows = linhas.map((r) => {
      const tmaMin = r.tma_n ? r.tma_soma_seg / r.tma_n / 60 : null;
      const a = {
        id: r.id,
        nome: r.nome,
        volume: r.volume,
        engajamentoPct: r.volume > 0 ? 100 * r.csat_respondidos / r.volume : null,
        csatPct: r.csat_respondidos > 0 ? (r.csat_soma_score / r.csat_respondidos) / 5 * 100 : null,
        resolvidosPct: r.resolvidos_total > 0 ? 100 * r.resolvidos_sim / r.resolvidos_total : null,
        tmaMin,
      };
      const f = filaPorAgente.get(r.id) || { est_conv: 0, especializado: 0 };
      const totalCat = f.est_conv + f.especializado;
      a.categoria = totalCat === 0 ? "outros"
        : (f.est_conv >= f.especializado ? "est_conv" : "especializado");
      a.focoPct = totalCat ? 100 * Math.max(f.est_conv, f.especializado) / totalCat : null;
      return a;
    });
    // Segundo passo: piso de volume por time + participação/score (por time e no Geral).
    aplicarMetricasRanking(estado.rankingRows);
    $("btnExportRanking").style.display = "";   // gestão pode exportar a lista
    pintarRanking();
  }

  // Espelha, no cliente, o que a RPC meu_ranking_periodo faz server-side: cada analista é
  // medido contra o PRÓPRIO time (categoria de fila dominante; "outros" conta como Est+Conv,
  // a mesma tabela em que ele é pintado), e quem não atinge o piso de volume do time
  // (RANKING_PISO_FRAC × mediana) sai do ranking — sem o piso, quem atendeu 1-9 chats com
  // CSAT perfeito ocupa o topo, porque CSAT+Resolvidos valem 5 dos 11 pontos de peso.
  // O piso vale também para a tabela "Geral": ela ranqueia os dois times juntos, mas um
  // analista de 1 chat no topo dela seria o mesmo defeito com outro rótulo.
  function aplicarMetricasRanking(rows) {
    const porTime = new Map();
    for (const a of rows) {
      a.time = a.categoria === "especializado" ? "especializado" : "est_conv";
      if (!porTime.has(a.time)) porTime.set(a.time, []);
      porTime.get(a.time).push(a);
    }
    for (const membros of porTime.values()) {
      const piso = mediana(membros.map((a) => a.volume)) * (CONFIG.RANKING_PISO_FRAC || 0);
      // Denominador da participação = volume do time, só de quem passou do piso.
      const totalTime = membros.reduce((s, a) => s + (a.volume >= piso ? a.volume : 0), 0) || 1;
      for (const a of membros) {
        a.elegivel = a.volume >= piso;
        a.participacaoPctTime = a.elegivel ? 100 * a.volume / totalTime : null;
        a.scoreTime = KPIS.scoreRanking({ ...a, participacaoPct: a.participacaoPctTime },
                                        CONFIG.PESOS, CONFIG.TMA_LIMITE_MIN);
      }
    }
    // Geral = todo o Suporte: mesma fórmula, mas participação contra os dois times somados.
    const totalGeral = rows.reduce((s, a) => s + (a.elegivel ? a.volume : 0), 0) || 1;
    for (const a of rows) {
      a.participacaoPctGeral = a.elegivel ? 100 * a.volume / totalGeral : null;
      a.scoreGeral = KPIS.scoreRanking({ ...a, participacaoPct: a.participacaoPctGeral },
                                       CONFIG.PESOS, CONFIG.TMA_LIMITE_MIN);
    }
  }

  // Colunas ordenáveis: data-col do <th> → valor + tipo (nulos vão sempre p/ o fim).
  // `campos` diz de onde saem score/participação: a tabela Geral usa os números do Suporte
  // inteiro; as tabelas por time usam os recalculados dentro do time.
  const CAMPOS_GERAL = { score: "scoreGeral", part: "participacaoPctGeral" };
  const CAMPOS_TIME  = { score: "scoreTime",  part: "participacaoPctTime" };
  const RANKING_COLS = {
    nome:         { get: (a) => a.nome,            tipo: "txt" },
    score:        { get: (a, c) => a[c.score],     tipo: "num" },
    volume:       { get: (a) => a.volume,          tipo: "num" },
    participacao: { get: (a, c) => a[c.part],      tipo: "num" },
    engajamento:  { get: (a) => a.engajamentoPct,  tipo: "num" },
    csat:         { get: (a) => a.csatPct,         tipo: "num" },
    resolvidos:   { get: (a) => a.resolvidosPct,   tipo: "num" },
    tma:          { get: (a) => a.tmaMin,          tipo: "num" },
  };

  function ordenarRanking(rows, campos) {
    const { col, dir } = estado.rankingSort;
    const def = RANKING_COLS[col] || RANKING_COLS.score;
    const mul = dir === "asc" ? 1 : -1;
    return [...rows].sort((a, b) => {
      const va = def.get(a, campos), vb = def.get(b, campos);
      if (va == null && vb == null) return 0;
      if (va == null) return 1;      // nulo sempre por último, independente da direção
      if (vb == null) return -1;
      if (def.tipo === "txt") return mul * String(va).localeCompare(String(vb), "pt-BR");
      return mul * (va - vb);
    });
  }

  // Badge "% foco na fila" (quanto do volume do analista está na categoria dominante).
  function focoBadge(pct) {
    if (pct == null) return "";
    const cls = pct >= 90 ? "foco-alto" : pct >= 70 ? "foco-medio" : "foco-baixo";
    return ` <span class="foco-badge ${cls}" title="Foco na fila: ${KPIS.fmtPct(pct)} do volume do analista nesta categoria">${KPIS.fmtPct(pct, 0)}</span>`;
  }

  // (Re)desenha o ranking da gestão: "Geral" (todo o Suporte) + um ranking por time.
  function pintarRanking() {
    const geral = ordenarRanking(estado.rankingRows.filter((a) => a.elegivel), CAMPOS_GERAL);
    estado.rankingSorted = geral;   // ordem exibida → a exportação bate com a tela
    // Geral = todo o Suporte (todas as filas), sem badge de foco.
    pintarGrupoRanking("tabelaRankingGeral", "subRankingGeral", geral, false, CAMPOS_GERAL,
                       estado.rankingRows.length - geral.length);
    // Por time: ranking próprio de cada um, só com quem passou do piso de volume.
    // "outros" (analista sem volume nas 2 categorias — raríssimo) conta como Est+Conv.
    estado.rankingPorTime = {};
    for (const [time, tabelaId, subId] of [
      ["est_conv", "tabelaRankingA", "subRankingA"],
      ["especializado", "tabelaRankingB", "subRankingB"],
    ]) {
      const membros = estado.rankingRows.filter((a) => a.time === time);
      const rows = ordenarRanking(membros.filter((a) => a.elegivel), CAMPOS_TIME);
      estado.rankingPorTime[time] = rows;
      pintarGrupoRanking(tabelaId, subId, rows, true, CAMPOS_TIME, membros.length - rows.length);
    }

    document.querySelectorAll("#sec-ranking .ranking-tabela thead th[data-col]").forEach((th) => {
      const ativa = th.dataset.col === estado.rankingSort.col;
      th.classList.toggle("sort-asc", ativa && estado.rankingSort.dir === "asc");
      th.classList.toggle("sort-desc", ativa && estado.rankingSort.dir === "desc");
    });
  }

  function pintarGrupoRanking(tabelaId, subId, rows, comFoco, campos, fora) {
    const ehRankScore = estado.rankingSort.col === "score" && estado.rankingSort.dir === "desc";
    $(tabelaId).querySelector("tbody").innerHTML = rows.map((a, i) => `
      <tr>
        <td><span class="pos-badge ${ehRankScore && i < 3 ? "top" + (i + 1) : ""}">${i + 1}</span></td>
        <td>${esc(a.nome)}${comFoco ? focoBadge(a.focoPct) : ""}</td>
        <td class="num">${KPIS.fmtInt(a.volume)}</td>
        <td class="num">${KPIS.fmtPct(a[campos.part])}</td>
        <td class="num">${KPIS.fmtPct(a.engajamentoPct)}</td>
        <td class="num">${KPIS.fmtPct(a.csatPct)}</td>
        <td class="num">${KPIS.fmtPct(a.resolvidosPct)}</td>
        <td class="num">${a.tmaMin !== null ? KPIS.fmtDuracao(a.tmaMin * 60) : "—"}</td>
      </tr>`).join("") || `<tr><td colspan="8" class="empty-note">Sem analistas nesta fila no período</td></tr>`;
    const sub = $(subId);
    if (sub) {
      const vol = rows.reduce((s, a) => s + (a.volume || 0), 0);
      // O corte pelo piso é dito em voz alta: sumir com analista sem explicação vira pergunta.
      sub.textContent = `${rows.length} analista${rows.length === 1 ? "" : "s"} · ${KPIS.fmtInt(vol)} atend.`
        + (fora ? ` · ${fora} fora do ranking (volume abaixo do mínimo)` : "");
    }
  }

  // ══════════════ REINCIDÊNCIA ══════════════
  // Reincidência = mesmo cliente + MESMO TEMA (tabulação do chat) dentro da janela: mede
  // "voltou porque não resolveram", não "voltou". O KPI âmbar guarda a definição AMPLA
  // (qualquer motivo) só como contraste — ~26-28% da reincidência ampla é o mesmo tema.

  // A janela vem do DADO (coluna janela_dias), nunca de texto fixo na tela: trocar
  // REINC_JANELA_DIAS no .env + rodar o sync reajusta os 3 textos sozinho.
  const janelaTxt = (j) => `${j} ${j === 1 ? "dia" : "dias"}`;
  const janelaReincDias = () => {
    const l = (estado.dados && estado.dados.reincMes) || [];
    return l.length ? l[l.length - 1].janela_dias : null;
  };

  const ROTULO_PERIODO_REINC = {
    hoje: "Hoje", ontem: "Ontem", semana: "Essa semana",
    "semana-passada": "Semana passada", mes: "Esse mês", "mes-passado": "Mês passado",
  };

  // Período e filas aplicados nesta seção. O GRÁFICO continua sendo a série mensal global.
  // Contato distinto não é aditivo, então não dá para montar um período arbitrário somando
  // linhas no cliente — por isso só existem os 6 períodos canônicos dos pills, calculados
  // inteiros no sync. Range personalizado não tem linha: cai em "Esse mês".
  const periodoReinc = () => (estado.range ? "mes" : estado.preset);

  // Filas aplicadas → fila_slug de agg_reincidencia_*. O sync publica já AGRUPADO (base +
  // plantão), com o mesmo slug que o dropdown usa, então é correspondência direta — sem
  // membrosDaFila. Seleção de tag/origem não existe nesta seção: cai em "todas".
  function filasReinc() {
    if (dimSel() !== "fila") return ["todas"];
    const arr = Array.isArray(estado.filaAplicada) ? estado.filaAplicada : [estado.filaAplicada];
    const filas = arr.filter((s) => s && s !== "todas");
    return filas.length ? filas : ["todas"];
  }

  // Soma as linhas das filas marcadas. Acionamentos, pares e horas são ADITIVOS (o par é
  // atribuído à fila do chat1, então cada par cai em exatamente uma fila — conferido: a soma
  // das 6 filas bate com a linha "todas" nos 6 períodos). Já contatos_reinc/total_contatos
  // são DISTINCT e NÃO somam, por isso `exato` só é true quando há UMA linha: aí a tela
  // mostra o número de clientes; com 2+ filas marcadas, omite em vez de mentir.
  function linhaPeriodoReinc() {
    const rows = (estado.dados && estado.dados.reincPeriodo) || [];
    let slug = periodoReinc();
    let sel = rows.filter((r) => r.periodo === slug && filasReinc().includes(r.fila_slug));
    if (!sel.length) {                                  // período sem linha → cai no mês
      slug = "mes";
      sel = rows.filter((r) => r.periodo === slug && filasReinc().includes(r.fila_slug));
    }
    if (!sel.length) return null;
    const a = { periodo: slug, inicio: sel[0].inicio, fim: sel[0].fim,
                janela_dias: sel[0].janela_dias, aberto: sel[0].aberto,
                exato: sel.length === 1,
                total_acionamentos: 0, total_contatos: 0, total_pares: 0,
                contatos_reinc: 0, horas_soma: 0, horas_n: 0, pares_amplo: 0 };
    for (const r of sel) {
      a.total_acionamentos += r.total_acionamentos || 0;
      a.total_contatos += r.total_contatos || 0;
      a.total_pares += r.total_pares || 0;
      a.contatos_reinc += r.contatos_reinc || 0;
      a.horas_soma += r.horas_soma || 0;
      a.horas_n += r.horas_n || 0;
      a.pares_amplo += r.pares_amplo || 0;
    }
    return a;
  }

  // Colunas ordenáveis do top de assuntos. `get` recebe [nome, acumulado].
  const TEMA_COLS = {
    assunto: { get: ([n]) => n, tipo: "txt", rotulo: "assunto" },
    acion:   { get: ([, c]) => c.acion, rotulo: "atendimentos" },
    pares:   { get: ([, c]) => c.pares, rotulo: "retornos" },
    tk:      { get: ([, c]) => c.tk, rotulo: "tickets" },
    pct:     { get: ([, c]) => (c.acion ? c.pares / c.acion : null), rotulo: "% que voltou" },
    horas:   { get: ([, c]) => (c.hn ? c.hs / c.hn : null), rotulo: "tempo médio" },
  };

  // Mesma mecânica do ranking (ordenarRanking): nulo sempre por último, texto por localeCompare.
  function ordenarTema(entradas) {
    const { col, dir } = estado.temaSort;
    const def = TEMA_COLS[col] || TEMA_COLS.pares;
    const mul = dir === "asc" ? 1 : -1;
    return entradas.sort((a, b) => {
      const va = def.get(a), vb = def.get(b);
      if (va == null && vb == null) return 0;
      if (va == null) return 1;
      if (vb == null) return -1;
      if (def.tipo === "txt") return mul * String(va).localeCompare(String(vb), "pt-BR");
      return mul * (va - vb);
    });
  }

  // Top 10 assuntos: soma as filas marcadas por categoria e ordena pela coluna escolhida.
  // Guardar TODOS os assuntos com retorno (em vez de um top-N por fila) é o que permite
  // somar filas sem quebrar o ranking.
  function renderReincTema(p) {
    const corpo = $("tabelaReincTema");
    if (!corpo) return;
    const sub = $("subReincTema");
    const filas = filasReinc();
    const rows = ((estado.dados && estado.dados.reincTema) || [])
      .filter((r) => r.periodo === (p ? p.periodo : periodoReinc()) && filas.includes(r.fila_slug));
    const porCat = new Map();
    for (const r of rows) {
      const k = r.categoria_nome;
      const c = porCat.get(k) || { pares: 0, acion: 0, hs: 0, hn: 0, tk: 0 };
      c.pares += r.pares || 0; c.acion += r.acionamentos || 0;
      c.hs += r.horas_soma || 0; c.hn += r.horas_n || 0;
      c.tk += r.pares_ticket || 0;
      porCat.set(k, c);
    }
    // Ordena ANTES de cortar em 10: trocar a coluna troca QUAIS assuntos aparecem, não só a
    // ordem deles. É o que dá sentido ao clique — por retornos o topo é TEF/Pinpad; por
    // "Virou ticket" é Smart POS, que nem estaria na lista.
    const top = ordenarTema([...porCat.entries()]).slice(0, 10);
    const totalTk = [...porCat.values()].reduce((a, c) => a + c.tk, 0);
    if (sub) {
      const d = TEMA_COLS[estado.temaSort.col] || TEMA_COLS.pares;
      const criterio = d.tipo === "txt"
        ? "os 10 primeiros por assunto"
        : `os 10 com ${estado.temaSort.dir === "desc" ? "mais" : "menos"} ${d.rotulo}`;
      sub.textContent = top.length
        ? `${porCat.size} assunto${porCat.size === 1 ? "" : "s"} com retorno no período — ${criterio}`
          + (totalTk ? ` · ${KPIS.fmtInt(totalTk)} retorno${totalTk === 1 ? "" : "s"} viraram ticket` : "")
        : "Assuntos que mais trouxeram o cliente de volta";
    }
    document.querySelectorAll("#tabelaReincTemaTbl thead th[data-col]").forEach((th) => {
      const ativa = th.dataset.col === estado.temaSort.col;
      th.classList.toggle("sort-asc", ativa && estado.temaSort.dir === "asc");
      th.classList.toggle("sort-desc", ativa && estado.temaSort.dir === "desc");
    });
    // esc() obrigatório: categoria_nome vem do Octadesk (texto de fora). O \s+ normaliza as
    // TABULAÇÕES que algumas tabulações trazem no meio do nome ("NF-e (Produto)	Rejeição").
    corpo.innerHTML = top.map(([nome, c], i) => `
      <tr>
        <td><span class="pos-badge ${i < 3 ? "top" + (i + 1) : ""}">${i + 1}</span></td>
        <td>${esc(String(nome).replace(/\s+/g, " "))}</td>
        <td class="num">${KPIS.fmtInt(c.acion)}</td>
        <td class="num">${KPIS.fmtInt(c.pares)}</td>
        <td class="num">${KPIS.fmtInt(c.tk)}</td>
        <td class="num">${c.acion ? KPIS.fmtPct(100 * c.pares / c.acion) : "—"}</td>
        <td class="num">${c.hn ? KPIS.fmtHoras(c.hs / c.hn) : "—"}</td>
      </tr>`).join("")
      || `<tr><td colspan="7" class="empty-note">Nenhum retorno pelo mesmo assunto no período.</td></tr>`;
  }

  function renderReincidencia() {
    const linhas = estado.dados.reincMes || [];
    const p = linhaPeriodoReinc();
    const vazio = (id) => { const el = $(id); if (el) el.textContent = "—"; };

    if (!p) {
      ["kpiReincTaxa", "kpiReincRetornos", "kpiReincTempo", "kpiReincAmplo"].forEach(vazio);
      $("subReincTaxa").textContent = "";
      $("subReincRetornos").textContent = "";
      $("subReincAmplo").textContent = "";
    } else {
      // Indicador POR ACIONAMENTO: de cada 100 atendimentos, quantos tiveram retorno pelo
      // mesmo tema. O denominador é o mesmo volume_atendido da Performance (conferido: bate
      // nos 6 períodos). Cliente distinto vira leitura secundária, no rodapé do 2º card.
      const taxa = p.total_acionamentos > 0 ? 100 * p.total_pares / p.total_acionamentos : null;
      // Média em HORAS (não dias): o retorno pelo mesmo tema vem em ~12h (mediana 3,8h),
      // e "dias" com 1 decimal mostraria "0,5 dias".
      const horasMedia = p.horas_n > 0 ? p.horas_soma / p.horas_n : null;
      const taxaAmpla = p.total_acionamentos > 0 ? 100 * p.pares_amplo / p.total_acionamentos : null;
      const rotulo = ROTULO_PERIODO_REINC[p.periodo] || p.periodo;
      const dias = p.inicio === p.fim
        ? KPIS.fmtDiaCurto(p.inicio)
        : `${KPIS.fmtDiaCurto(p.inicio)}–${KPIS.fmtDiaCurto(p.fim)}`;

      $("kpiReincTaxa").textContent = KPIS.fmtPct(taxa);
      $("kpiReincRetornos").textContent = KPIS.fmtInt(p.total_pares);
      // Denominador explícito no card (a tela já confundiu duas vezes sem ele) + quantos
      // CLIENTES distintos estão por trás dos retornos: se os retornos forem muitos e os
      // clientes poucos, são as mesmas pessoas voltando várias vezes.
      // Clientes só quando a seleção é UMA linha ("todas" ou uma fila): distinct não soma.
      $("subReincRetornos").textContent = p.total_acionamentos > 0
        ? `de ${KPIS.fmtInt(p.total_acionamentos)} atendimentos`
          + (p.exato && p.contatos_reinc ? ` · ${KPIS.fmtInt(p.contatos_reinc)} clientes` : "")
        : "";
      $("kpiReincTempo").textContent = KPIS.fmtHoras(horasMedia);
      $("kpiReincAmplo").textContent = KPIS.fmtPct(taxaAmpla);
      // "desses" = dos que voltaram (não dos atendidos): os dois percentuais do card têm
      // denominadores diferentes, e escrever "da reincidência" deixava isso ambíguo.
      $("subReincAmplo").textContent = p.pares_amplo > 0
        ? `desses retornos, ${KPIS.fmtInt(p.total_pares)} (${KPIS.fmtPct(100 * p.total_pares / p.pares_amplo)}) foram pelo mesmo assunto`
        : "";

      // Avisos honestos: sem dado ainda (o banco de origem é alimentado de madrugada, então
      // "Hoje" costuma vir vazio) e janela ainda correndo na cauda do período (o número sobe).
      let nota = "";
      if (p.total_contatos === 0) nota = " · sem atendimento no período ainda";
      else if (p.aberto) nota = ` · ⏳ janela de ${janelaTxt(p.janela_dias)} ainda aberta — o número ainda sobe`;
      const filas = filasReinc();
      const filaTxt = filas.includes("todas") ? "" : ` · ${filaLabel(filas)}`;
      $("subReincTaxa").textContent =
        `${rotulo} (${dias})${filaTxt} — mesmo tema, janela de ${janelaTxt(p.janela_dias)}${nota}`;

      if (estado.range) {
        $("subReincTaxa").textContent +=
          " · período personalizado não se aplica aqui, mostrando o mês";
      }
    }

    renderReincTema(p);

    const subG = $("subReincChart");
    if (subG) {
      const j = janelaReincDias();
      subG.textContent = "Atendimentos seguidos de retorno pelo mesmo tema"
        + (j ? ` em até ${janelaTxt(j)}` : "") + " (% dos atendimentos do mês)";
    }
    if (!linhas.length) return;

    novoChart("chartReincMes", {
      type: "bar",
      data: {
        labels: linhas.map((r) => KPIS.fmtMes(r.mes)),
        datasets: [
          { type: "bar", label: "Atendimentos com retorno", data: linhas.map((r) => r.total_pares),
            backgroundColor: "rgba(248,113,113,0.7)", borderRadius: 7, borderSkipped: false, yAxisID: "y1" },
          { type: "line", label: "Taxa %", yAxisID: "y2",
            data: linhas.map((r) => r.total_acionamentos > 0 ? 100 * r.total_pares / r.total_acionamentos : null),
            borderColor: "#fbbf24", tension: 0.4, pointRadius: 3 },
        ],
      },
      options: opts({
        y1: { position: "left", grid: { color: GRID }, beginAtZero: true },
        y2: { position: "right", grid: { drawOnChartArea: false }, beginAtZero: true,
              ticks: { callback: (v) => v + "%" } },
      }, true),
    });
  }

  // ══════════════ Infra ══════════════

  function opts(scalesY = {}, multiEixo = false) {
    const scales = { x: { grid: { color: GRID } } };
    if (multiEixo) Object.assign(scales, scalesY);
    else scales.y = Object.assign({ grid: { color: GRID } }, scalesY.y || {});
    return {
      responsive: true, maintainAspectRatio: false,
      plugins: { legend: { display: false }, tooltip: { mode: "index", intersect: false } },
      scales,
    };
  }

  function filaLabel(sel) {
    if (Array.isArray(sel)) {
      const filas = sel.filter((s) => s !== "todas");
      return filas.length ? filas.map(filaLabel).join(" + ") : "Todas as filas";
    }
    const g = (estado.gruposFila || []).find((x) => x.slug === sel);
    if (g) {
      const sufixo = g.dim === "tag" ? " (tag)" : g.dim === "origem" ? " (origem)" : "";
      return g.label + sufixo;
    }
    const r = estado.dados.chatsDia.find((x) => x.fila_slug === sel);
    return r ? r.fila_label : sel;
  }

  // ── Bot (fase pré-humana): contenção/resolução do bot antes de cair na fila. ──
  // Lê agg_bot_dia (dia×canal) e agg_bot_hora (dia×hora), soma o período no cliente.
  function renderBot() {
    const p = periodo();
    if (!p) return;
    const setar = (id, v) => { const el = $(id); if (el) el.textContent = v; };
    const setarH = (id, h) => { const el = $(id); if (el) el.innerHTML = h; };
    const pct = (a, b) => (b ? 100 * a / b : null);
    const int = (x) => KPIS.fmtInt(x || 0);
    const pctTxt = (x) => (x == null ? "—" : KPIS.fmtPct(x));

    const somar = (rows) => {
      const t = { volume: 0, bot_only: 0, resolvido_bot: 0, transferido: 0, woz: 0, woz_resolvido: 0, tempo_soma: 0, tempo_n: 0 };
      for (const r of rows) {
        t.volume += r.volume || 0; t.bot_only += r.bot_only || 0;
        t.resolvido_bot += r.resolvido_bot || 0; t.transferido += r.transferido || 0;
        t.woz += r.woz || 0; t.woz_resolvido += r.woz_resolvido || 0;
        t.tempo_soma += r.tempo_bot_soma_seg || 0; t.tempo_n += r.tempo_bot_n || 0;
      }
      return t;
    };
    const rows = (estado.dados.botDia || []).filter((r) => entre(r.dia, p.inicio, p.fim));
    const k = somar(rows);
    const pAnt = periodoAnterior(p);
    const kAnt = pAnt ? somar((estado.dados.botDia || []).filter((r) => entre(r.dia, pAnt.inicio, pAnt.fim))) : {};

    const contencao = pct(k.bot_only, k.volume), contencaoAnt = pct(kAnt.bot_only, kAnt.volume);
    const resolucao = pct(k.resolvido_bot, k.volume), resolucaoAnt = pct(kAnt.resolvido_bot, kAnt.volume);
    const transfer = pct(k.transferido, k.volume), transferAnt = pct(kAnt.transferido, kAnt.volume);
    const tempoMin = k.tempo_n ? k.tempo_soma / k.tempo_n / 60 : null;

    setar("kpiBotVolume", int(k.volume));
    setarH("kpiBotVolumeDelta", KPIS.deltaPctHtml(k.volume, kAnt.volume));
    setar("kpiBotVolumeAnt", int(kAnt.volume));
    setar("kpiBotVolumeFoot", `${int(k.bot_only)} contidas · ${int(k.transferido)} transferidas`);
    setar("kpiBotContencao", pctTxt(contencao));
    setarH("kpiBotContencaoDelta", KPIS.deltaPctHtml(contencao, contencaoAnt));
    setar("kpiBotContencaoAnt", pctTxt(contencaoAnt));
    setar("kpiBotContencaoFoot", `${int(k.bot_only)} de ${int(k.volume)} conversas`);
    setar("kpiBotResolucao", pctTxt(resolucao));
    setarH("kpiBotResolucaoDelta", KPIS.deltaPctHtml(resolucao, resolucaoAnt));
    setar("kpiBotResolucaoAnt", pctTxt(resolucaoAnt));
    setar("kpiBotResolucaoFoot", `${int(k.resolvido_bot)} resolvidas pelo bot`);
    setar("kpiBotTransfer", pctTxt(transfer));
    setarH("kpiBotTransferDelta", KPIS.deltaPctHtml(transfer, transferAnt, true));
    setar("kpiBotTransferAnt", pctTxt(transferAnt));
    setar("kpiBotTransferFoot", `${int(k.transferido)} caíram na fila humana`);
    setar("kpiBotTempo", tempoMin == null ? "—" : KPIS.fmtDuracao(tempoMin * 60));
    setar("kpiBotTempoFoot", `média de ${int(k.tempo_n)} contidas fechadas`);
    setar("kpiBotWoz", pctTxt(pct(k.woz, k.volume)));
    setar("kpiBotWozFoot", k.woz ? `${int(k.woz)} conversas · ${pctTxt(pct(k.woz_resolvido, k.woz))} resolvidas` : "sem uso no período");

    // Evolução diária: volume (barras) + contenção % (linha, eixo direito)
    const porDia = new Map();
    for (const r of rows) {
      let d = porDia.get(r.dia); if (!d) { d = { volume: 0, bot_only: 0 }; porDia.set(r.dia, d); }
      d.volume += r.volume || 0; d.bot_only += r.bot_only || 0;
    }
    const dias = [...porDia.keys()].sort();
    novoChart("chartBotDia", {
      type: "bar",
      data: {
        labels: dias.map((x) => KPIS.fmtDiaCurto(x)),
        datasets: [
          { label: "Volume", data: dias.map((x) => porDia.get(x).volume), yAxisID: "yVol",
            backgroundColor: "rgba(79,124,247,0.55)", borderColor: "#4f7cf7", borderWidth: 1, borderRadius: 4 },
          { type: "line", label: "Contenção %", data: dias.map((x) => pct(porDia.get(x).bot_only, porDia.get(x).volume)),
            yAxisID: "yPct", borderColor: "#34d399", backgroundColor: "rgba(52,211,153,0.08)", tension: 0.4, pointRadius: 2, fill: true },
        ],
      },
      options: {
        responsive: true, maintainAspectRatio: false, interaction: { mode: "index", intersect: false },
        plugins: { legend: { display: false }, tooltip: { mode: "index", intersect: false, callbacks: {
          label: (ctx) => ctx.dataset.label === "Contenção %"
            ? `Contenção: ${ctx.parsed.y == null ? "—" : KPIS.fmtPct(ctx.parsed.y)}`
            : `Volume: ${KPIS.fmtInt(ctx.parsed.y)}` } } },
        scales: {
          x: { grid: { color: GRID } },
          yVol: { position: "left", beginAtZero: true, grid: { color: GRID } },
          yPct: { position: "right", beginAtZero: true, max: 100, grid: { drawOnChartArea: false }, ticks: { callback: (v) => v + "%" } },
        },
      },
    });

    // Por canal (tabela)
    const porCanal = new Map();
    for (const r of rows) {
      let c = porCanal.get(r.canal); if (!c) { c = { volume: 0, bot_only: 0, resolvido_bot: 0 }; porCanal.set(r.canal, c); }
      c.volume += r.volume || 0; c.bot_only += r.bot_only || 0; c.resolvido_bot += r.resolvido_bot || 0;
    }
    const tb = $("tabelaBotCanal");
    if (tb) tb.querySelector("tbody").innerHTML =
      [...porCanal.entries()].sort((a, b) => b[1].volume - a[1].volume).map(([canal, c]) => `
        <tr>
          <td>${esc(canal)}</td>
          <td class="num">${int(c.volume)}</td>
          <td class="num">${int(c.bot_only)}</td>
          <td class="num">${pctTxt(pct(c.bot_only, c.volume))}</td>
          <td class="num">${pctTxt(pct(c.resolvido_bot, c.volume))}</td>
        </tr>`).join("") || `<tr><td colspan="5" class="empty-note">Sem dados no período</td></tr>`;

    // Por hora do dia (barras agrupadas: volume × contidas)
    const volH = Array(24).fill(0), boH = Array(24).fill(0);
    for (const r of (estado.dados.botHora || [])) {
      if (!entre(r.dia, p.inicio, p.fim)) continue;
      volH[r.hora] += r.volume || 0; boH[r.hora] += r.bot_only || 0;
    }
    const hs = Array.from({ length: 24 }, (_, h) => h);
    novoChart("chartBotHora", {
      type: "bar",
      data: {
        labels: hs.map((h) => `${h}h`),
        datasets: [
          { label: "Volume", data: hs.map((h) => volH[h]), backgroundColor: "rgba(79,124,247,0.55)", borderColor: "#4f7cf7", borderWidth: 1, borderRadius: 4 },
          { label: "Contidas", data: hs.map((h) => boH[h]), backgroundColor: "rgba(52,211,153,0.6)", borderColor: "#34d399", borderWidth: 1, borderRadius: 4 },
        ],
      },
      options: opts({ y: { beginAtZero: true, grace: "10%" } }),
    });
  }

  // ── Auditoria QA (só-gestão) ── leitura dos resultados já auditados no octa-api.
  // Agrupa por analista, calcula score médio e critério mais fraco; o drill-down (clique
  // na linha) abre o relatório 1:1. Nada de LLM aqui — a análise roda no octa-api.
  function renderQa() {
    const p = periodo();
    if (!p) return;
    const int = (x) => KPIS.fmtInt(x || 0);
    const setar = (id, v) => { const el = $(id); if (el) el.textContent = v; };
    const rows = (estado.dados.qaResultados || []).filter((r) => entre(r.dia, p.inicio, p.fim));

    // KPIs de topo
    const comScore = rows.filter((r) => r.score != null);
    const scoreMedio = comScore.length
      ? comScore.reduce((s, r) => s + Number(r.score), 0) / comScore.length : null;
    const comCsat = rows.filter((r) => r.csat_score != null);
    const neg = rows.filter((r) => r.csat_score != null && r.csat_score <= 2).length;
    const analistas = new Set(rows.map((r) => r.analista_id)).size;
    setar("kpiQaTotal", int(rows.length));
    setar("kpiQaTotalFoot", rows.length ? `${int(comCsat.length)} com CSAT respondido` : "sem auditorias no período");
    setar("kpiQaScore", scoreMedio == null ? "—" : scoreMedio.toFixed(1));
    setar("kpiQaScoreFoot", "nota da IA (0–10)");
    setar("kpiQaAnalistas", int(analistas));
    setar("kpiQaAnalistasFoot", analistas ? "com auditoria no período" : "");
    setar("kpiQaNeg", int(neg));
    setar("kpiQaNegFoot", rows.length ? `${KPIS.fmtPct(100 * neg / rows.length)} das auditorias` : "");

    // Agrega por analista (score médio, negativos, média por critério)
    const porAnalista = new Map();
    for (const r of rows) {
      let a = porAnalista.get(r.analista_id);
      if (!a) { a = { id: r.analista_id, nome: r.analista_nome, itens: [], somaScore: 0, nScore: 0, neg: 0, crit: new Map() }; porAnalista.set(r.analista_id, a); }
      a.nome = r.analista_nome || a.nome;
      a.itens.push(r);
      if (r.score != null) { a.somaScore += Number(r.score); a.nScore++; }
      if (r.csat_score != null && r.csat_score <= 2) a.neg++;
      for (const c of (r.criterios || [])) {
        if (c && c.nome != null && c.nota != null) {
          const key = qaNormCrit(c.nome);           // a IA varia caixa/acentos do mesmo critério
          if (!key) continue;
          let g = a.crit.get(key);
          if (!g) { g = { soma: 0, n: 0, label: String(c.nome).trim() }; a.crit.set(key, g); }
          g.soma += Number(c.nota); g.n++;
          const nova = String(c.nome).trim();        // prefere o rótulo com minúsculas/acentos
          if (/[a-zà-ÿ]/.test(nova) && !/[a-zà-ÿ]/.test(g.label)) g.label = nova;
        }
      }
    }
    estado.qaPorAnalista = porAnalista;   // fonte do drill-down (modal)

    const lista = [...porAnalista.values()].sort((x, y) => y.itens.length - x.itens.length);
    const tb = $("tabelaQaAnalistas");
    if (tb) tb.querySelector("tbody").innerHTML = lista.map((a) => {
      const media = a.nScore ? a.somaScore / a.nScore : null;
      const pior = qaCriterioMaisFraco(a);
      const ultima = a.itens.reduce((m, r) => (r.dia > m ? r.dia : m), a.itens[0].dia);
      return `<tr data-analista="${esc(String(a.id))}" data-nome="${esc(a.nome)}" tabindex="0">
        <td>${esc(a.nome)}</td>
        <td class="num">${int(a.itens.length)}</td>
        <td class="num">${media == null ? "—" : media.toFixed(1)}</td>
        <td class="num">${int(a.neg)}</td>
        <td>${esc(KPIS.fmtDiaCurto(ultima))}</td>
        <td>${pior ? esc(pior.nome) + " (" + pior.media.toFixed(1) + ")" : "—"}</td>
      </tr>`;
    }).join("") || `<tr><td colspan="6" class="empty-note">Sem auditorias no período</td></tr>`;

    // Autocomplete (datalist) + reaplica a busca ativa após o re-render.
    const dl = $("qaAnalistasList");
    if (dl) dl.innerHTML = lista.map((a) => `<option value="${esc(a.nome)}"></option>`).join("");
    filtrarQaTabela();
  }

  // Normaliza o nome do critério (sem acento, maiúsculo, espaços colapsados) para agrupar
  // variações que a IA devolve com grafias diferentes ("Conferência..." vs "CONFERENCIA...").
  function qaNormCrit(s) {
    return [...String(s).normalize("NFD")].filter((ch) => {
      const cc = ch.charCodeAt(0); return cc < 0x300 || cc > 0x36f;   // remove diacríticos
    }).join("").toUpperCase().replace(/\s+/g, " ").trim();
  }

  // Filtra as linhas da tabela QA pelo texto da busca (case-insensitive, ao vivo).
  function filtrarQaTabela() {
    const campo = $("qaBusca");
    const q = ((campo && campo.value) || "").trim().toLowerCase();
    const tb = $("tabelaQaAnalistas");
    if (!tb) return;
    let visiveis = 0;
    tb.querySelectorAll("tbody tr[data-analista]").forEach((tr) => {
      const ok = !q || (tr.getAttribute("data-nome") || "").toLowerCase().includes(q);
      tr.style.display = ok ? "" : "none";
      if (ok) visiveis++;
    });
    const vazio = tb.querySelector("tbody tr.qa-busca-vazia");
    if (q && visiveis === 0 && !vazio) {
      tb.querySelector("tbody").insertAdjacentHTML("beforeend",
        `<tr class="qa-busca-vazia"><td colspan="6" class="empty-note">Nenhum analista encontrado</td></tr>`);
    } else if ((!q || visiveis > 0) && vazio) { vazio.remove(); }
  }

  // Critérios ordenados por média de nota (asc) — o 1º é o mais fraco.
  function qaCriteriosOrdenados(a) {
    return [...a.crit.values()]
      .map((g) => ({ nome: g.label, media: g.soma / g.n }))
      .sort((x, y) => x.media - y.media);
  }
  function qaCriterioMaisFraco(a) {
    const cs = qaCriteriosOrdenados(a);
    return cs.length ? cs[0] : null;
  }

  // HTML do relatório 1:1 (cabeçalho + considerações determinísticas + 1 cartão por auditoria).
  // A síntese por IA ("líder preparando 1:1") NÃO é reproduzida — fica no octa-api.
  function qaRelatorioHtml(a, p) {
    const media = a.nScore ? a.somaScore / a.nScore : null;
    const crits = qaCriteriosOrdenados(a);
    const csatPill = (s) => s == null
      ? '<span class="qa-pill nr">CSAT n/r</span>'
      : `<span class="qa-pill ${s <= 2 ? "ruim" : s >= 4 ? "bom" : "neutro"}">CSAT ${s}/5</span>`;
    const lista = (arr) => (arr && arr.length)
      ? `<ul class="qa-lista">${arr.map((x) => `<li>${esc(String(x))}</li>`).join("")}</ul>` : "";
    const dias = a.itens.map((r) => r.dia).filter(Boolean).sort();
    const span = dias.length
      ? `Auditadas entre ${esc(KPIS.fmtDiaCurto(dias[0]))} e ${esc(KPIS.fmtDiaCurto(dias[dias.length - 1]))}`
      : `Período ${esc(KPIS.fmtDiaCurto(p.inicio))}–${esc(KPIS.fmtDiaCurto(p.fim))}`;
    const cabec = `
      <div class="qa-rel-cabec">
        <h2>${esc(a.nome)}</h2>
        <div class="qa-rel-meta">${span} · ${a.itens.length} auditoria(s) · Score médio ${media == null ? "—" : media.toFixed(1)}</div>
      </div>`;
    const consid = crits.length ? `
      <div class="qa-rel-consid">
        <h3>Critérios mais fracos (média das notas)</h3>
        <ol>${crits.slice(0, 5).map((c) => `<li>${esc(c.nome)} <b>${c.media.toFixed(1)}</b></li>`).join("")}</ol>
      </div>` : "";
    const cartoes = a.itens.map((r) => {
      const crit = (r.criterios || []).map((c) =>
        `<li><b>${esc(String(c.nome ?? ""))}</b> — ${c.nota == null ? "—" : esc(String(c.nota))}${c.comentario ? ": " + esc(String(c.comentario)) : ""}</li>`).join("");
      const bloco = (titulo, html) => html ? `<div class="qa-sub">${titulo}</div>${html}` : "";
      return `
        <div class="qa-cartao">
          <div class="qa-cartao-topo">
            <span class="qa-chat">Atendimento #${esc(String(r.chat_number ?? "—"))}</span>
            <span class="qa-data">${esc(KPIS.fmtDiaCurto(r.dia))}</span>
            ${csatPill(r.csat_score)}
            <span class="qa-score">Score ${r.score == null ? "—" : Number(r.score).toFixed(1)}</span>
          </div>
          ${r.assunto ? `<div class="qa-assunto">${esc(r.assunto)}</div>` : ""}
          ${bloco("Critérios", crit ? `<ul class="qa-criterios">${crit}</ul>` : "")}
          ${bloco("Pontos positivos", lista(r.pontos_positivos))}
          ${bloco("Pontos negativos", lista(r.pontos_negativos))}
          ${bloco("Insight", r.insight ? `<p class="qa-insight">${esc(r.insight)}</p>` : "")}
        </div>`;
    }).join("");
    return cabec + consid + `<div class="qa-cartoes">${cartoes}</div>`;
  }

  function abrirQaAnalista(id) {
    const a = estado.qaPorAnalista && estado.qaPorAnalista.get(id);
    if (!a) return;
    $("qaModalTitulo").textContent = `Relatório 1:1 — ${a.nome}`;
    $("qaModalBody").innerHTML = qaRelatorioHtml(a, periodo());
    $("qaModal").hidden = false;
    document.body.classList.add("qa-modal-aberto");
  }
  function fecharQaModal() {
    $("qaModal").hidden = true;
    document.body.classList.remove("qa-modal-aberto");
  }

  // ── Modal: tickets com SLA estourado de UM formulário (clique no badge da tabela) ──
  async function abrirTktModal(formName) {
    const f = estado.tktFiltro;
    if (!f) return;
    $("tktModalTitulo").textContent = `SLA estourado — ${formName}`;
    $("tktModalBody").innerHTML = `<div class="tkt-modal-empty">Carregando…</div>`;
    $("tktModal").hidden = false;
    let rows;
    try {
      rows = await API.ticketsSlaEstourado(f, formName);
    } catch (e) {
      console.error(e);
      $("tktModalBody").innerHTML = `<div class="tkt-modal-empty">Erro ao carregar os tickets.</div>`;
      return;
    }
    const horasH = (h) => (h == null ? "—" : KPIS.fmtHoras(h));
    const dia = (d) => (d ? KPIS.fmtDiaCurto(d) : "—");
    const hoje = new Date();
    // Atraso (arredondado em dias): fechado usa TMA; aberto usa idade até hoje. Ambos − alvo.
    const atraso = (r) => {
      if (r.alvo_horas == null) return "—";
      let excedenteH;
      if (r.fechado && r.tma_seg != null) excedenteH = r.tma_seg / 3600 - r.alvo_horas;
      else if (!r.fechado && r.created_dia)
        excedenteH = Math.floor((hoje - new Date(r.created_dia + "T00:00:00")) / 86400000) * 24 - r.alvo_horas;
      else return "—";
      return `<span class="tkt-modal-atraso">+${Math.max(0, Math.round(excedenteH / 24))}d</span>`;
    };
    const sub = `${rows.length} ticket(s) estourado(s) · ${dia(f.ini)} a ${dia(f.fim)}`
      + ` · ${f.porFechamento ? "por fechamento" : "por abertura"}`;
    const linhas = rows.map((r) => `
      <tr>
        <td>${r.ticket_number != null
          ? `<a class="tkt-link" href="https://app.octadesk.com/ticket/edit/${r.ticket_number}" target="_blank" rel="noopener noreferrer" title="Abrir no Octadesk">#${r.ticket_number}</a>`
          : "—"}</td>
        <td>${esc(r.status_name || "—")}</td>
        <td>${esc(r.assigned_name || "—")}</td>
        <td>${dia(r.created_dia)}</td>
        <td>${dia(r.closed_dia)}</td>
        <td class="num">${r.tma_seg != null ? horasH(r.tma_seg / 3600) : "—"}</td>
        <td class="num">${horasH(r.alvo_horas)}</td>
        <td class="num">${atraso(r)}</td>
      </tr>`).join("");
    $("tktModalBody").innerHTML = `
      <p class="tkt-modal-sub">${esc(sub)}</p>
      <div class="table-wrap"><table class="data">
        <thead><tr>
          <th>Ticket</th><th>Status</th><th>Analista</th><th>Aberto</th><th>Fechado</th>
          <th class="num">TMA</th><th class="num">Alvo</th><th class="num">Atraso</th>
        </tr></thead>
        <tbody>${linhas || `<tr><td colspan="8" class="tkt-modal-empty">Nenhum ticket estourado no período.</td></tr>`}</tbody>
      </table></div>`;
  }
  // Modal da coluna "Passaram de 30d": quais tickets daquele peso levaram +30 dias.
  // Reusa a mesma #tktModal do SLA estourado (título/corpo trocados).
  async function abrirTktVidaModal(peso) {
    const f = estado.tktFiltro;
    if (!f) return;
    $("tktModalTitulo").textContent = `Passaram de 30 dias — ${peso}`;
    $("tktModalBody").innerHTML = `<div class="tkt-modal-empty">Carregando…</div>`;
    $("tktModal").hidden = false;
    let rows;
    try {
      rows = await API.ticketsVidaLonga(f, peso);
    } catch (e) {
      console.error(e);
      $("tktModalBody").innerHTML = `<div class="tkt-modal-empty">Erro ao carregar os tickets.</div>`;
      return;
    }
    const dia = (d) => (d ? KPIS.fmtDiaCurto(d) : "—");
    // A vida vem do tma_seg (última atualização), que é a regra de TMA de toda a aba. Em ~7%
    // dos tickets longos o ticket foi RESOLVIDO antes e só foi tocado depois — aí a data de
    // fechamento ao lado "não fecha" com a vida. Marca esses com * em vez de esconder.
    const vidaCel = (r) => {
      if (r.tma_seg == null) return "—";
      const vidaD = r.tma_seg / 86400;
      const porData = (r.created_dia && r.closed_dia)
        ? (new Date(r.closed_dia + "T00:00:00") - new Date(r.created_dia + "T00:00:00")) / 86400000
        : null;
      const txt = KPIS.fmtDias(vidaD);
      return (porData != null && vidaD - porData > 1)
        ? `${txt}<span class="vida-nota" title="Resolvido em ${dia(r.closed_dia)}, mas atualizado depois. A vida é medida até a última atualização — mesma regra do TMA da aba.">*</span>`
        : txt;
    };
    const sub = `${rows.length} ticket(s) · ${dia(f.ini)} a ${dia(f.fim)}`
      + ` · ${f.porFechamento ? "por fechamento" : "por abertura"}`;
    // Nome fantasia do cliente (agg_tickets_fato.cliente). Nome longo é cortado com reticência
    // via CSS e o nome inteiro fica no title — a modal não pode crescer na horizontal.
    const cliente = (c) => (c
      ? `<span class="tkt-cliente" title="${esc(c)}">${esc(c)}</span>`
      : `<span class="tkt-sem-cliente" title="Este formulário não pede o nome fantasia">—</span>`);
    const linhas = rows.map((r) => `
      <tr>
        <td>${r.ticket_number != null
          ? `<a class="tkt-link" href="https://app.octadesk.com/ticket/edit/${r.ticket_number}" target="_blank" rel="noopener noreferrer" title="Abrir no Octadesk">#${r.ticket_number}</a>`
          : "—"}</td>
        <td>${cliente(r.cliente)}</td>
        <td>${esc(r.status_name || "—")}</td>
        <td>${esc(r.assigned_name || "—")}</td>
        <td>${dia(r.created_dia)}</td>
        <td>${dia(r.closed_dia)}</td>
        <td class="num">${vidaCel(r)}</td>
      </tr>`).join("");
    $("tktModalBody").innerHTML = `
      <p class="tkt-modal-sub">${esc(sub)}</p>
      <div class="table-wrap"><table class="data">
        <thead><tr>
          <th>Ticket</th><th>Cliente</th><th>Status</th><th>Analista</th><th>Aberto</th><th>Fechado</th>
          <th class="num">Vida</th>
        </tr></thead>
        <tbody>${linhas || `<tr><td colspan="7" class="tkt-modal-empty">Nenhum ticket passou de 30 dias no período.</td></tr>`}</tbody>
      </table></div>`;
  }
  function fecharTktModal() { $("tktModal").hidden = true; }

  const RENDERS = {
    performance: () => { renderPerformance(); renderDiaHora(); renderDistTma(); renderCategoriasPerf(); },
    bot: renderBot,
    tickets: renderTickets,
    categorias: renderCategorias,
    ranking: renderRanking,
    reincidencia: renderReincidencia,
    qa: renderQa,
  };

  const TITULOS = {
    performance: ["Performance de Atendimento", "KPIs de chats — volume, tempos, qualidade"],
    bot: ["Bot", "Contenção e resolução do bot — conversas antes de cair na fila humana"],
    tickets: ["Tickets", "Fluxo, formulários e status"],
    categorias: ["Por Categoria", "Volume, TMA e CSAT por categoria de atendimento"],
    ranking: ["Ranking de Analistas", "Score ponderado — filtre por data"],
    // Subtítulo sem número: render() sobrescreve com a janela que vier do dado.
    reincidencia: ["Reincidência", "Clientes que voltaram pelo mesmo tema sem terem sido resolvidos"],
    qa: ["Auditoria de Qualidade", "Avaliação por IA dos atendimentos — visível só para a gestão"],
  };

  function render() {
    if (!estado.dados) return;
    garantirChavesSecao();   // rede de segurança: seção sem lazy-load ainda → [] em vez de quebrar
    aplicarTemaCharts();   // GRID/texto dos gráficos acompanham o tema atual (claro/escuro)
    let [t, s] = TITULOS[estado.secao];
    // Reincidência: a janela vem do dado, não de texto fixo (ver janelaReincDias).
    if (estado.secao === "reincidencia") {
      const j = janelaReincDias();
      if (j) s = `Clientes que voltaram pelo mesmo tema em até ${janelaTxt(j)}`;
    }
    $("pageTitle").textContent = t;
    // Analista: personaliza o subtítulo com o nome (mesmos gráficos, dados só dele).
    const nome = estado.perfil && estado.perfil.agent_name;
    $("pageSubtitle").textContent = ehAnalista() ? `Meus indicadores${nome ? " — " + nome : ""}` : s;
    // Filtros de fila/tag/origem: só na Performance E só para a gestão (o analista vê o
    // total dele em todas as filas — não escolhe segmento).
    // Reincidência também recorta por FILA (agg_reincidencia_periodo/_tema têm fila_slug),
    // mas NÃO por tag/origem — esses segmentos não são publicados para esta seção.
    { const gestao = !ehAnalista();
      const perf = gestao && estado.secao === "performance";
      const reinc = gestao && estado.secao === "reincidencia";
      const visFila = (perf || reinc) ? "visible" : "hidden";
      const visOutros = perf ? "visible" : "hidden";
      $("filaMulti").style.visibility = visFila;
      $("tagMulti").style.visibility = visOutros;
      $("origemMulti").style.visibility = visOutros;
      $("segAplicar").style.visibility = visFila;   // "Aplicar" e "Limpar" acompanham os seletores
      $("segLimpar").style.visibility = visFila;
      if (visFila === "hidden") fecharMulti(MULTI_DIMS[0]);
      if (visOutros === "hidden") MULTI_DIMS.slice(1).forEach(fecharMulti); }
    // Reincidência: os PILLS funcionam (há uma linha pronta por período canônico), mas o range
    // personalizado não tem linha — contato distinto não é aditivo, então não dá para montar
    // um intervalo arbitrário no cliente. As caixas de data somem para não prometer o que a
    // seção não entrega. Ver agg_reincidencia_periodo.
    $("dateRange").style.visibility = (estado.secao === "reincidencia") ? "hidden" : "visible";
    atualizarControlesData();
    RENDERS[estado.secao]();
    renderStatus();
  }

  // O toggle de tema (script inline no index.html) chama isto após trocar data-theme:
  // re-renderiza a seção ativa para os gráficos pegarem as novas cores (GRID/texto).
  window.onThemeChange = render;

  // Sincroniza os campos de data: define limites [minDia, maxDia] e, em modo
  // preset, espelha o período calculado (ponto de partida para editar).
  function atualizarControlesData() {
    const dias = estado.dados.chatsDia.map((r) => r.dia).sort();
    if (!dias.length) return;
    const minDia = dias[0], maxDia = dias[dias.length - 1];
    const di = $("dataInicio"), df = $("dataFim");
    di.min = df.min = minDia;
    di.max = df.max = maxDia;
    const custom = !!estado.range;
    const p = periodo();
    if (!custom && p) { di.value = p.inicio; df.value = p.fim; }
    $("dateRange").classList.toggle("active", custom);
    $("dateClear").classList.toggle("hidden", !custom);
  }

  function renderStatus() {
    const si = estado.dados.syncInfo;
    const box = $("syncStatus");
    const fmtDt = (iso) => (iso
      ? new Date(iso).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" })
      : "—");
    const stale12 = (iso) => iso && (Date.now() - new Date(iso).getTime()) / 3600000 > 12;

    if (!si) {
      if (box) box.textContent = "Sem info de sync";
      $("footerAtualizado").textContent = "";
      return;
    }

    const fmt = fmtDt(si.executado_em);           // banco local → Supabase (nosso sync)
    const fmtOrigem = fmtDt(si.origem_sync_em);   // API Octadesk → banco local (sync do octa-api)
    $("footerAtualizado").textContent =
      `Dados atualizados em ${fmt} · janela de ${si.janela_dias} dias`;
    if (box) {
      const linha = (lbl, valor, iso) =>
        `<div class="sync-line"><span class="sync-head">` +
        `<span class="status-dot${stale12(iso) ? " stale" : ""}"></span> ${lbl}</span>` +
        `<b>${valor}</b></div>`;
      const linhaDot = (lbl, valor, cls) =>
        `<div class="sync-line"><span class="sync-head">` +
        `<span class="status-dot${cls ? " " + cls : ""}"></span> ${lbl}</span>` +
        `<b>${valor}</b></div>`;
      const fmtBytes = (b) => {
        if (b == null) return "—";
        if (b < 1024) return `${b} B`;
        if (b < 1048576) return `${Math.round(b / 1024)} KB`;
        if (b < 1073741824) return `${(b / 1048576).toFixed(1)} MB`;
        return `${(b / 1073741824).toFixed(2)} GB`;
      };
      let html =
        linha("Banco Oficial:", fmtOrigem, si.origem_sync_em) +
        linha("Banco Supabase:", fmt, si.executado_em);

      // Tamanho do banco (limite do plano free = 500 MB) — ponto verde/amarelo/vermelho por faixa.
      // Infra: só para a gestão (o analista não precisa/deve ver o status do banco).
      const LIMITE_MB = 500;
      if (!ehAnalista() && si.db_size_bytes != null) {
        const mb = si.db_size_bytes / 1048576;
        const pct = (mb / LIMITE_MB) * 100;
        const cls = pct >= 90 ? "crit" : pct >= 70 ? "stale" : "";
        html += linhaDot("Tamanho:", `${mb.toFixed(0)} / ${LIMITE_MB} MB (${pct.toFixed(0)}%)`, cls);
      }
      // Saúde de IO: cache hit % (100% = servido da RAM) + temp gerado desde o último sync
      // (sinal dos sorts em disco — o que disparou o alerta de Disk IO antes).
      if (!ehAnalista() && si.db_cache_hit_pct != null) {
        const cache = Number(si.db_cache_hit_pct);
        const delta = si.db_temp_bytes_delta;
        const tempAlto = delta != null && delta > 209715200; // > 200 MB desde o último sync
        const cls = cache < 95 || tempAlto ? "crit" : cache < 99 ? "stale" : "";
        const tempTxt = delta != null ? ` · temp ${fmtBytes(delta)}` : "";
        html += linhaDot("IO / cache:", `${cache.toFixed(2)}%${tempTxt}`, cls);
      }
      box.innerHTML = html;
    }
  }

  function popularFilas() {
    estado.gruposFila = construirGruposFila();
    const g = estado.gruposFila;
    // Filas, Tags e Origem = três dropdowns de múltipla escolha (checkboxes), mutuamente
    // exclusivos. Os indicadores somam os itens marcados da dimensão ativa.
    const painelDe = (dim) => g.filter((x) => x.dim === dim).map((x) =>
      `<label class="multi-opt"><input type="checkbox" value="${esc(x.slug)}"> ${esc(x.label)}</label>`).join("");
    $("filaMultiPanel").innerHTML = painelDe("fila");
    $("tagMultiPanel").innerHTML = painelDe("tag") || `<div class="multi-nota">Sem tags</div>`;
    $("origemMultiPanel").innerHTML = painelDe("origem") || `<div class="multi-nota">Sem origens</div>`;
    // Preserva a seleção anterior se os slugs ainda existirem; senão, volta para "todas".
    const existe = (s) => g.some((x) => x.slug === s);
    if (Array.isArray(estado.fila)) {
      const validos = estado.fila.filter(existe);
      estado.fila = validos.length ? validos : ["todas"];
    } else if (!existe(estado.fila)) {
      estado.fila = ["todas"];
    }
    // A poda acima é saneamento, não escolha do usuário: espelha na seleção aplicada para
    // o botão não nascer "pendente" e os renders lerem os mesmos slugs.
    estado.filaAplicada = Array.isArray(estado.fila) ? [...estado.fila] : estado.fila;
    atualizarSeletores();
    marcarSegPendente();
  }

  // Fila, tag e origem: cada um é MÚLTIPLA ESCOLHA e mutuamente exclusivos entre si. estado.fila
  // é um ARRAY de slugs de UMA dimensão (filas OU tags OU origens); escolher noutra dimensão zera
  // as anteriores. "todas"/vazio = todas as filas (default). O backend soma via membrosDaFila.
  const MULTI_DIMS = [
    { dim: "fila",   btnId: "filaMultiBtn",   panelId: "filaMultiPanel",   labelId: "filaMultiLabel",   vazio: "Todas as filas", plural: "filas" },
    { dim: "tag",    btnId: "tagMultiBtn",    panelId: "tagMultiPanel",    labelId: "tagMultiLabel",    vazio: "Tags…",          plural: "tags" },
    { dim: "origem", btnId: "origemMultiBtn", panelId: "origemMultiPanel", labelId: "origemMultiLabel", vazio: "Origem…",        plural: "origens" },
  ];

  // Dimensão da seleção atual (pelo prefixo tag:/orig: dos slugs). "todas"/sem prefixo = fila.
  function dimSel() {
    const arr = Array.isArray(estado.fila) ? estado.fila : [estado.fila];
    const s = arr.find((x) => x && x !== "todas") || "";
    return s.startsWith("tag:") ? "tag" : s.startsWith("orig:") ? "origem" : "fila";
  }
  // Rótulo curto de um slug (sem o sufixo " (tag)/(origem)" que filaLabel acrescenta).
  function labelSlug(slug) {
    const g = (estado.gruposFila || []).find((x) => x.slug === slug);
    return g ? g.label : slug;
  }

  // Espelha estado.fila nos TRÊS dropdowns: marca a dimensão ativa, zera as outras, ajusta rótulos.
  function atualizarSeletores() {
    const dimAtiva = dimSel();
    const marcados = new Set(Array.isArray(estado.fila) ? estado.fila : []);
    for (const d of MULTI_DIMS) {
      const painel = $(d.panelId);
      if (!painel) continue;
      const ativo = d.dim === dimAtiva;
      painel.querySelectorAll("input[type=checkbox]").forEach((b) => { b.checked = ativo && marcados.has(b.value); });
      const especificas = ativo ? [...marcados].filter((s) => s !== "todas") : [];
      const full = especificas.map(labelSlug).join(" + ");
      const lbl = $(d.labelId);
      if (lbl) lbl.textContent = !especificas.length ? d.vazio
        : (full.length <= 30 ? full : `${especificas.length} ${d.plural}`);
      const btn = $(d.btnId);
      if (btn) btn.title = especificas.length ? full : d.vazio;
    }
  }

  function fecharMulti(d) {
    const painel = $(d.panelId);
    if (painel && !painel.hidden) {
      painel.hidden = true;
      const btn = $(d.btnId);
      if (btn) btn.setAttribute("aria-expanded", "false");
    }
  }

  // Marca/desmarca um item. Trocar de dimensão zera a seleção anterior. "todas" (só na fila) é
  // exclusiva; marcar específico destrava de "todas"; nada marcado → volta para ["todas"].
  function aoMarcarMulti(dim, cb) {
    const mesmaDim = dim === dimSel();
    const set = new Set(mesmaDim && Array.isArray(estado.fila) ? estado.fila : []);
    if (cb.checked) {
      if (cb.value === "todas") { set.clear(); set.add("todas"); }
      else { set.delete("todas"); set.add(cb.value); }
    } else {
      set.delete(cb.value);
    }
    let sel = [...set];
    if (!sel.length) sel = ["todas"];
    estado.fila = sel;
    atualizarSeletores();
    marcarSegPendente();   // espera o botão "Aplicar" p/ re-renderizar (evita 1 render por clique)
  }

  // ── Botão "Aplicar" da barra (fila/tags/origem) ──
  // Espelha o padrão dos filtros de Tickets: marcar itens só altera a seleção PENDENTE
  // (estado.fila); o botão copia pendente → aplicada e re-renderiza UMA vez. Sem isso,
  // escolher 4 tags custava 4 renders — e nas seções que usam RPC (dist. de TMA, categorias,
  // chats/hora) 4 idas ao Supabase.
  const mesmaSel = (a, b) => {
    const A = Array.isArray(a) ? a : [a], B = Array.isArray(b) ? b : [b];
    return A.length === B.length && [...A].sort().join(" ") === [...B].sort().join(" ");
  };
  function marcarSegPendente() {
    const btn = $("segAplicar");
    if (!btn) return;
    btn.classList.toggle("pendente", !mesmaSel(estado.fila, estado.filaAplicada));
  }
  function aplicarSeg() {
    if (!estado.dados) return;
    estado.filaAplicada = Array.isArray(estado.fila) ? [...estado.fila] : estado.fila;
    render();
    marcarSegPendente();
  }
  // Volta tudo ao estado inicial: segmento = todas as filas, período = "Hoje" e datas
  // personalizadas limpas. Aplica na hora (é um reset — não faz sentido ficar pendente).
  // Período padrão (PRESET_PADRAO) sem datas personalizadas, com a aba certa marcada.
  function voltarPeriodoPadrao() {
    estado.range = null;
    estado.preset = PRESET_PADRAO;
    document.querySelectorAll("#periodoTabs .tab").forEach((x) =>
      x.classList.toggle("active", x.dataset.preset === PRESET_PADRAO));
  }
  function limparSeg() {
    if (!estado.dados) return;
    estado.fila = ["todas"];
    estado.filaAplicada = ["todas"];
    voltarPeriodoPadrao();
    MULTI_DIMS.forEach(fecharMulti);
    atualizarSeletores();
    marcarSegPendente();
    renderOuAdiar();                 // em Tickets só atualiza os campos + marca pendente
  }

  // ── Cache local (degradação graciosa) ──
  // Guarda o último carregamento OK no navegador. Se o Supabase estiver lento/fora, o
  // painel mostra os últimos dados salvos (com aviso) em vez de tela em branco. Só reutiliza
  // o cache do MESMO usuário; é limpo no logout (não vaza dado entre logins no mesmo PC).
  const CACHE_KEY = "cplug-cache-dados";
  function salvarCache() {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify({
        ts: Date.now(), email: estado.perfil && estado.perfil.email, dados: estado.dados,
      }));
    } catch (e) { /* cota/serialização: cache é best-effort */ }
  }
  function lerCache() {
    try {
      const c = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
      if (!c || !c.dados || !estado.perfil || c.email !== estado.perfil.email) return null;
      return c;
    } catch (e) { return null; }
  }
  // Reconstrói os grupos de fila/segmento a partir de estado.dados (sem rede) — usado no
  // load normal e no fallback do cache.
  function reconstruirSegmentos() {
    if (ehAnalista()) {
      estado.gruposFila = [{ slug: "eu", label: "Meus indicadores", membros: ["eu"], dim: "fila" }];
      estado.fila = estado.filaAplicada = "eu";   // analista não escolhe segmento: pendente = aplicada
    } else {
      popularFilas();
    }
  }

  let ultimaCarga = 0;   // timestamp da última carga OK — evita refetch a cada troca de aba
  // Tabelas que cada seção precisa ALÉM do core (chatsDia/syncInfo). Carregadas
  // SOB DEMANDA quando a seção é aberta (lazy-load) → menos IO por acesso no free-tier.
  // Performance/Tickets/Categorias não entram aqui (usam core + RPCs on-demand).
  const SECAO_TABELAS = {
    ranking:      [{ key: "agentesDia", nome: "agg_agentes_dia", ordem: "dia,agent_id" },
                   { key: "agentesFilaDia", nome: "agg_agentes_fila_dia", ordem: "dia,agent_id,categoria_slug", fallback: true }],
    reincidencia: [{ key: "reincMes", nome: "agg_reincidencia_mes", ordem: "mes" },
                   { key: "reincPeriodo", nome: "agg_reincidencia_periodo", fallback: true },
                   { key: "reincTema", nome: "agg_reincidencia_tema", fallback: true }],
    bot:          [{ key: "botDia", nome: "agg_bot_dia", ordem: "dia,canal" },
                   { key: "botHora", nome: "agg_bot_hora", ordem: "dia,hora" }],
    qa:           [{ key: "qaResultados", nome: "agg_qa_resultados", ordem: "result_id", fallback: true }],
  };
  const secaoEmVoo = {};   // evita buscar a mesma seção 2×

  // Garante que as tabelas da seção estejam carregadas (busca as que faltam). Só gestão —
  // o modo analista carrega o próprio conjunto em carregarTudoAnalista.
  async function garantirSecao(secao) {
    if (ehAnalista() || !estado.dados) return;
    const specs = (SECAO_TABELAS[secao] || []).filter((s) => estado.dados[s.key] === undefined);
    if (!specs.length) return;
    if (!secaoEmVoo[secao]) {
      secaoEmVoo[secao] = API.carregarTabelas(specs)
        .then((extra) => { Object.assign(estado.dados, extra); })
        .catch((e) => { console.error(e); specs.forEach((s) => { estado.dados[s.key] = []; }); })
        .finally(() => { delete secaoEmVoo[secao]; });
    }
    return secaoEmVoo[secao];
  }

  // Rede de segurança síncrona: se um render rodar antes do lazy-load, usa [] em vez de quebrar.
  function garantirChavesSecao() {
    if (!estado.dados) return;
    (SECAO_TABELAS[estado.secao] || []).forEach((s) => {
      if (estado.dados[s.key] === undefined) estado.dados[s.key] = [];
    });
  }

  async function carregar() {
    const loading = loadingSeDemorar("Carregando os dados…", "Buscando os indicadores no servidor");
    try {
      if (ehAnalista()) {
        estado.dados = await API.carregarTudoAnalista();   // RLS escopa ao próprio analista
        reconstruirSegmentos();
        // Analista NÃO chama popularTktFiltros: Tickets é só-gestão. Isto valia IO de verdade —
        // tickets_opcoes() ordena a fato inteira e, com 43 analistas para 5 gestores, ~90% das
        // chamadas vinham de quem nunca abre a aba.
      } else {
        estado.dados = await API.carregarCore();   // só o essencial da Performance; resto sob demanda
        reconstruirSegmentos();
        popularTktFiltros();   // dropdowns de tickets (formulários/analistas via RPC)
      }
      await garantirSecao(estado.secao);   // garante a seção atual (F5/refresh numa seção não-padrão)
      $("errorBanner").classList.add("hidden");
      $("errorBanner").classList.remove("offline");
      render();
      ultimaCarga = Date.now();
      salvarCache();                       // guarda p/ degradação graciosa
    } catch (e) {
      console.error(e);
      const cache = lerCache();
      if (cache) {
        // Supabase lento/fora → exibe o último dado salvo em vez de tela em branco.
        estado.dados = cache.dados;
        reconstruirSegmentos();
        popularTktFiltros();   // filtros de ticket no fallback (best-effort; no-op p/ analista)
        render();
        const quando = new Date(cache.ts).toLocaleString("pt-BR",
          { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
        const b = $("errorBanner");
        b.textContent = `⚠ Sem conexão com o servidor agora — exibindo os últimos dados salvos (${quando}). Atualize (F5) quando o servidor voltar.`;
        b.classList.add("offline");
        b.classList.remove("hidden");
      } else {
        const b = $("errorBanner");
        b.classList.remove("offline");
        b.textContent = "Não foi possível carregar os dados. Tente novamente em instantes. (" + e.message + ")";
        b.classList.remove("hidden");
        $("syncStatus").textContent = "Erro ao carregar";
      }
    } finally {
      loading.parar();   // sai SEMPRE — inclusive no fallback de cache e no erro
    }
  }

  // ── Tooltip dos ícones "i" dos KPIs (hoje só na seção Bot) ──
  // A caixa é anexada ao <body> porque o card tem overflow:hidden (cortaria um ::after).
  // Delegação no document: funciona p/ qualquer .kpi-info[data-tip], em hover, foco e toque.
  (function initKpiTips() {
    let tip = null;
    const mostrar = (el) => {
      if (!tip) { tip = document.createElement("div"); tip.className = "kpi-tip"; document.body.appendChild(tip); }
      // {janela} no data-tip vira a janela de reincidência que veio do DADO — mesmo motivo
      // dos textos da seção: a janela é configurável (REINC_JANELA_DIAS), então número
      // cravado na explicação mentiria no primeiro ajuste. Nos outros tips é no-op.
      const j = janelaReincDias();
      tip.innerHTML = (el.dataset.tip || "").replace(/\{janela\}/g, j ? janelaTxt(j) : "alguns dias");
      tip.classList.add("show");
      const r = el.getBoundingClientRect(), t = tip.getBoundingClientRect();
      let left = r.left + r.width / 2 - t.width / 2;
      left = Math.max(8, Math.min(left, window.innerWidth - t.width - 8));
      let top = r.top - t.height - 8;
      if (top < 8) top = r.bottom + 8;                 // sem espaço acima → mostra abaixo
      tip.style.left = `${left}px`; tip.style.top = `${top}px`;
    };
    const esconder = () => { if (tip) tip.classList.remove("show"); };
    document.addEventListener("mouseover", (e) => { const el = e.target.closest(".kpi-info"); if (el) mostrar(el); });
    document.addEventListener("mouseout", (e) => { if (e.target.closest(".kpi-info")) esconder(); });
    document.addEventListener("focusin", (e) => { const el = e.target.closest(".kpi-info"); if (el) mostrar(el); });
    document.addEventListener("focusout", (e) => { if (e.target.closest(".kpi-info")) esconder(); });
    document.addEventListener("click", (e) => {       // toque no mobile: abre; toque fora: fecha
      const el = e.target.closest(".kpi-info");
      if (el) { e.stopPropagation(); mostrar(el); } else esconder();
    });
    window.addEventListener("scroll", esconder, true);
  })();

  // ── Eventos ──
  $("nav").addEventListener("click", async (e) => {
    const item = e.target.closest(".nav-item");
    if (!item) return;
    document.querySelectorAll(".nav-item").forEach((x) => x.classList.remove("active"));
    item.classList.add("active");
    estado.secao = item.dataset.section;
    document.querySelectorAll(".section").forEach((s) => s.classList.remove("active"));
    $("sec-" + estado.secao).classList.add("active");
    if (window.innerWidth <= 768) fecharSidebar();
    // Loading só quando a seção REALMENTE vai à rede (1º acesso a ela). Seção já em memória
    // troca na hora — mostrar o overlay ali só causaria um flash inútil.
    const precisaBuscar = !ehAnalista() && estado.dados
      && (SECAO_TABELAS[estado.secao] || []).some((s) => estado.dados[s.key] === undefined);
    const loading = precisaBuscar ? loadingSeDemorar("Carregando a seção…", item.textContent.trim()) : null;
    try {
      await garantirSecao(estado.secao);   // lazy-load: busca as tabelas da seção sob demanda (gestão)
    } finally {
      if (loading) loading.parar();
    }
    if (estado.secao === "tickets") {    // entrar em Tickets aplica a seleção+período atuais (nada pendente)
      estado.tktAplicado = clonarFiltro(estado.tkt);
      estado.tktPeriodoAplicado = periodo();
    }
    render();
    if (estado.secao === "tickets") marcarTktPendente();
  });

  // ── Busca por analista (autocomplete via datalist) ──
  $("qaBusca").addEventListener("input", filtrarQaTabela);

  // ── Modal do relatório 1:1 de Auditoria QA ──
  $("tabelaQaAnalistas").addEventListener("click", (e) => {
    const tr = e.target.closest("tr[data-analista]");
    if (tr) abrirQaAnalista(tr.dataset.analista);
  });
  $("tabelaQaAnalistas").addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const tr = e.target.closest("tr[data-analista]");
    if (tr) { e.preventDefault(); abrirQaAnalista(tr.dataset.analista); }
  });
  $("qaModalFechar").addEventListener("click", fecharQaModal);
  $("qaModalPdf").addEventListener("click", () => window.print());
  $("qaModal").addEventListener("click", (e) => { if (e.target === $("qaModal")) fecharQaModal(); });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("qaModal").hidden) fecharQaModal();
  });

  // Modal de SLA estourado: clique no badge da tabela abre; ✕/overlay/Esc fecham.
  $("tabelaTktForm").addEventListener("click", (e) => {
    const b = e.target.closest(".sla-badge");
    if (b) abrirTktModal(b.dataset.form);
  });
  // Mesma modal, na coluna "Passaram de 30d" do bloco de Peso.
  $("tabelaTktPeso").addEventListener("click", (e) => {
    const b = e.target.closest(".vida-badge");
    if (b) abrirTktVidaModal(b.dataset.peso);
  });
  $("tktModalFechar").addEventListener("click", fecharTktModal);
  $("tktModal").addEventListener("click", (e) => { if (e.target === $("tktModal")) fecharTktModal(); });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("tktModal").hidden) fecharTktModal();
  });

  $("periodoTabs").addEventListener("click", (e) => {
    const tab = e.target.closest(".tab");
    if (!tab) return;
    document.querySelectorAll("#periodoTabs .tab").forEach((x) => x.classList.remove("active"));
    tab.classList.add("active");
    estado.preset = tab.dataset.preset;
    estado.range = null;            // sai do modo personalizado
    renderOuAdiar();
  });

  // ── Período personalizado (data inicial/final) ──
  function aplicarDatas() {
    const a = $("dataInicio").value, b = $("dataFim").value;
    if (!a || !b) return;                       // precisa das duas datas
    estado.range = a <= b ? { inicio: a, fim: b } : { inicio: b, fim: a };
    document.querySelectorAll("#periodoTabs .tab").forEach((x) => x.classList.remove("active"));
    renderOuAdiar();
  }
  $("dataInicio").addEventListener("change", aplicarDatas);
  $("dataFim").addEventListener("change", aplicarDatas);
  $("dateClear").addEventListener("click", () => {
    estado.range = null;
    const tab = document.querySelector(`#periodoTabs .tab[data-preset="${estado.preset}"]`);
    if (tab) tab.classList.add("active");
    renderOuAdiar();
  });

  // Fila, tags e origem: cada um é múltipla escolha; abrir um fecha os outros; marcar item
  // soma nos indicadores (escolher noutra dimensão zera as anteriores — ver aoMarcarMulti).
  for (const d of MULTI_DIMS) {
    const btn = $(d.btnId), painel = $(d.panelId);
    if (!btn || !painel) continue;
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      MULTI_DIMS.forEach((o) => { if (o !== d) fecharMulti(o); });   // só um painel aberto por vez
      const abrir = painel.hidden;
      painel.hidden = !abrir;
      btn.setAttribute("aria-expanded", String(abrir));
    });
    painel.addEventListener("change", (e) => {
      const cb = e.target.closest("input[type=checkbox]");
      if (cb) aoMarcarMulti(d.dim, cb);
    });
  }
  // Clique fora de qualquer seletor multi da barra fecha os três.
  document.addEventListener("click", (e) => {
    if (!e.target.closest("#filaMulti,#tagMulti,#origemMulti")) MULTI_DIMS.forEach(fecharMulti);
  });
  // Abas de indicador do card "Indicadores por dia": redesenha só este gráfico, com o dado
  // que já está na memória (nada de render() inteiro, que dispararia as RPCs da seção).
  $("metricaDiaTabs").addEventListener("click", (e) => {
    const b = e.target.closest(".tab");
    if (!b) return;
    document.querySelectorAll("#metricaDiaTabs .tab").forEach((x) => x.classList.remove("active"));
    b.classList.add("active");
    estado.metricaDia = b.dataset.metrica;
    if (dadosVolumeDia) renderVolumeDia(dadosVolumeDia.linhas, dadosVolumeDia.p);
  });
  $("segAplicar").addEventListener("click", aplicarSeg);
  $("segLimpar").addEventListener("click", limparSeg);

  // ── Filtros de Tickets (formulário/status/analista/serviço N2/peso + toggle abertura/fechamento) ──
  // Todos os cinco = múltipla escolha (sem exclusividade): abre/fecha, marca/desmarca (soma).
  const TKT_MULTI = [
    { id: "tktFormMulti",     btn: "tktFormMultiBtn",     panel: "tktFormMultiPanel",     campo: "forms",     atualizar: atualizarTktFormMulti },
    { id: "tktStatusMulti",   btn: "tktStatusMultiBtn",   panel: "tktStatusMultiPanel",   campo: "statuses",  atualizar: atualizarTktStatusMulti },
    { id: "tktAnalistaMulti", btn: "tktAnalistaMultiBtn", panel: "tktAnalistaMultiPanel", campo: "analistas", atualizar: atualizarTktAnalistaMulti },
    { id: "tktServicoMulti",  btn: "tktServicoMultiBtn",  panel: "tktServicoMultiPanel",  campo: "servicos",  atualizar: atualizarTktServicoMulti },
    { id: "tktPesoMulti",     btn: "tktPesoMultiBtn",     panel: "tktPesoMultiPanel",     campo: "pesos",     atualizar: atualizarTktPesoMulti },
  ];
  for (const m of TKT_MULTI) {
    const btn = $(m.btn), painel = $(m.panel);
    if (!btn || !painel) continue;
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      TKT_MULTI.forEach((o) => { if (o !== m) fecharTktMulti(o.panel, o.btn); });   // só um aberto por vez
      const abrir = painel.hidden;
      painel.hidden = !abrir;
      btn.setAttribute("aria-expanded", String(abrir));
    });
    painel.addEventListener("change", (e) => {
      const cb = e.target.closest("input[type=checkbox]");
      if (!cb) return;
      const set = new Set(estado.tkt[m.campo] || []);
      if (cb.checked) set.add(cb.value); else set.delete(cb.value);
      estado.tkt[m.campo] = [...set];
      m.atualizar();
      marcarTktPendente();   // espera o botão "Aplicar" p/ consultar
    });
  }
  document.addEventListener("click", (e) => {
    if (!e.target.closest("#tktFormMulti,#tktStatusMulti,#tktAnalistaMulti,#tktServicoMulti,#tktPesoMulti"))
      TKT_MULTI.forEach((m) => fecharTktMulti(m.panel, m.btn));
  });
  $("tktIssue").addEventListener("change", (e) => { estado.tkt.issue = e.target.value; marcarTktPendente(); });
  $("tktModoTabs").addEventListener("click", (e) => {
    const btn = e.target.closest(".tab");
    if (!btn) return;
    document.querySelectorAll("#tktModoTabs .tab").forEach((x) => x.classList.remove("active"));
    btn.classList.add("active");
    estado.tkt.porFechamento = btn.dataset.fech === "1";
    marcarTktPendente();   // espera o botão "Aplicar"
  });
  $("tktAplicar").addEventListener("click", aplicarTkt);
  $("btnExportDistTma").addEventListener("click", exportarDistTma);
  $("btnExportTktForm").addEventListener("click", () => {
    baixarCSV("tickets_por_formulario.csv",
      ["Formulário", "Total", "Em aberto", "Fechados", "TMA (h)", "SLA alvo (h)", "% no SLA", "SLA estourado"],
      (estado.tktExport.forms || []).map((r) => [
        r.form_name, r.total, r.em_aberto, r.fechados,
        r.tma_mediana_h != null ? r.tma_mediana_h.toFixed(1) : "",
        r.alvo_horas != null ? r.alvo_horas : "",
        r.pct_dentro_sla != null ? r.pct_dentro_sla.toFixed(2) : "",
        r.alvo_horas != null ? (r.sla_estourado || 0) : "",
      ]));
  });
  $("btnExportTktPeso").addEventListener("click", () => {
    const n2 = (v) => (v == null ? "" : Number(v).toFixed(2).replace(".", ","));
    baixarCSV("tickets_vida_por_peso.csv",
      // Mesma ordem da tabela na tela (o P90 fica só aqui, p/ quem for analisar fora).
      ["Peso", "Tickets", "Abertos", "Fechados", "% fechado", "Vida mediana (d)", "Vida P90 (d)",
       "n fechados c/ vida", "Idade mediana (d)", "Mais antigo (d)",
       ...FAIXAS_VIDA.map((f) => `Fechados ${f}`), ...FAIXAS_VIDA.map((f) => `Abertos ${f}`)],
      (estado.tktExport.peso || []).map((r) => [
        r.peso, r.total, r.abertos, r.fechados, n2(r.taxa_fech_pct), n2(r.vida_med_d), n2(r.vida_p90_d),
        r.vida_n, n2(r.idade_med_d), r.idade_max_d != null ? r.idade_max_d : "",
        ...(r.buckets_fechados || []), ...(r.buckets_abertos || []),
      ]));
  });
  $("btnExportTktRanking").addEventListener("click", () => {
    baixarCSV("ranking_analistas.csv",
      ["#", "Analista", "Produtividade", "Qualidade (%)", "SLA (%)", "Média final"],
      (estado.tktExport.ranking || []).map((r) => [
        r.posicao, r.assigned_name, r.produtividade,
        (100 * (r.qualidade_frac || 0)).toFixed(2),
        r.sla_pct != null ? r.sla_pct.toFixed(2) : "",
        (r.media_final != null ? r.media_final.toFixed(2) : ""),
      ]));
  });

  // ── Por Categoria: ordenar por clique no cabeçalho (vale pras 3 tabelas da seção) ──
  // Coluna nova começa DESCENDENTE; só "Categoria" (texto) começa A→Z.
  $("sec-categorias").addEventListener("click", (e) => {
    const th = e.target.closest("th[data-col]");
    if (!th || !th.closest("table.sortable")) return;
    const col = th.dataset.col;
    if (estado.catSort.col === col) {
      estado.catSort.dir = estado.catSort.dir === "asc" ? "desc" : "asc";
    } else {
      estado.catSort = { col, dir: (CAT_COLS[col] || {}).tipo === "txt" ? "asc" : "desc" };
    }
    renderCategorias();
  });

  // ── Top de assuntos reincidentes: ordenar por clique no cabeçalho ──
  // Coluna nova começa DESCENDENTE (maior primeiro) — é o que se espera de um "top";
  // só "Assunto" começa A→Z. Clicar de novo inverte.
  $("tabelaReincTemaTbl").addEventListener("click", (e) => {
    const th = e.target.closest("th[data-col]");
    if (!th) return;
    const col = th.dataset.col;
    if (estado.temaSort.col === col) {
      estado.temaSort.dir = estado.temaSort.dir === "asc" ? "desc" : "asc";
    } else {
      estado.temaSort = { col, dir: (TEMA_COLS[col] || {}).tipo === "txt" ? "asc" : "desc" };
    }
    renderReincTema(linhaPeriodoReinc());
  });

  // ── Ranking (gestão): ordenar por clique no cabeçalho (vale pras 2 categorias) + Excel ──
  $("rankingGestao").addEventListener("click", (e) => {
    const th = e.target.closest("th[data-col]");
    if (!th || ehAnalista()) return;
    const col = th.dataset.col;
    if (estado.rankingSort.col === col) {
      estado.rankingSort.dir = estado.rankingSort.dir === "asc" ? "desc" : "asc";
    } else {
      estado.rankingSort = { col, dir: "asc" };   // nova coluna começa crescente
    }
    pintarRanking();
  });
  $("btnExportRanking").addEventListener("click", () => {
    const p = periodo();
    const per = p ? `${p.inicio}_a_${p.fim}` : "periodo";
    const num1 = (v) => (v == null ? "" : v.toFixed(1).replace(".", ","));   // minutos (TMA)
    const num2 = (v) => (v == null ? "" : v.toFixed(2).replace(".", ","));   // percentuais (2 casas)
    const sorted = estado.rankingSorted || [];
    const catLabel = { est_conv: "Est+Conv", especializado: "Especializado", outros: "—" };
    const linhas = [];
    if (estado.rankingView === "geral") {
      // Geral: lista corrida de todo o Suporte (a categoria vai só como referência).
      sorted.forEach((a, i) => linhas.push([
        catLabel[a.categoria] || "—", i + 1, a.nome, num2(a.focoPct), a.volume,
        num2(a.participacaoPctGeral), num2(a.engajamentoPct),
        num2(a.csatPct), num2(a.resolvidosPct), num1(a.tmaMin),
      ]));
    } else {
      // Por time: os mesmos conjuntos já ordenados pela tela (sem quem ficou fora do piso).
      const porTime = estado.rankingPorTime || {};
      [["Fila estendido + convencional", porTime.est_conv || []],
       ["Fila Especializado", porTime.especializado || []],
      ].forEach(([cat, grupo]) => grupo.forEach((a, i) => linhas.push([
        cat, i + 1, a.nome, num2(a.focoPct), a.volume,
        num2(a.participacaoPctTime), num2(a.engajamentoPct),
        num2(a.csatPct), num2(a.resolvidosPct), num1(a.tmaMin),
      ])));
    }
    baixarCSV(`ranking_analistas_${per}.csv`,
      ["Categoria", "#", "Analista", "Foco na fila (%)", "Volume", "Participação (%)",
       "Engajamento (%)", "CSAT (%)", "Resolvidos (%)", "TMA (min)"],
      linhas);
  });
  // Checkbox "mostrar encerramentos": existe em dois lugares (card da Performance e seção
  // Categorias) porque vale para as duas telas — quem está numa não precisa ir na outra pra
  // mexer. Mesma preferência, então os dois ficam em sincronia.
  const CHECKS_ENC = ["mostrarEncerramentosP", "mostrarEncerramentos"];

  function aplicarPrefEnc(valor) {
    estado.mostrarEncerramentos = valor;
    salvarPrefEnc(valor);
    CHECKS_ENC.forEach((id) => { const el = $(id); if (el) el.checked = valor; });
    // Redesenha só o que está na tela: as duas seções usam a mesma preferência.
    if (estado.dados) {
      renderCategoriasPerf();
      renderCategorias();
    }
  }

  CHECKS_ENC.forEach((id) => {
    const el = $(id);
    if (el) el.addEventListener("change", (e) => aplicarPrefEnc(e.target.checked));
  });

  // Estado inicial, antes de qualquer render (aplicarPrefEnc redesenharia à toa no boot).
  estado.mostrarEncerramentos = lerPrefEnc();
  CHECKS_ENC.forEach((id) => { const el = $(id); if (el) el.checked = estado.mostrarEncerramentos; });

  // Alterna a visão do ranking (gestão): "Por fila" (2 categorias) ↔ "Geral" (todo o Suporte).
  $("rankingViewTabs").addEventListener("click", (e) => {
    const btn = e.target.closest(".tab");
    if (!btn) return;
    estado.rankingView = btn.dataset.view;
    document.querySelectorAll("#rankingViewTabs .tab").forEach((t) => t.classList.toggle("active", t === btn));
    $("rankingPorFila").hidden = estado.rankingView !== "fila";
    $("rankingGeral").hidden = estado.rankingView !== "geral";
  });

  // Alterna a visão de Por Categoria (gestão): "Geral" (todas as filas) ↔ "Por fila" (Est+Conv / Especializado).
  $("catViewTabs").addEventListener("click", (e) => {
    const btn = e.target.closest(".tab");
    if (!btn) return;
    estado.catView = btn.dataset.view;
    document.querySelectorAll("#catViewTabs .tab").forEach((t) => t.classList.toggle("active", t === btn));
    renderCategorias();
  });

  // ── Sidebar mobile ──
  const sidebar = $("sidebar"), overlay = $("overlay");
  function fecharSidebar() { sidebar.classList.remove("open"); overlay.classList.remove("open"); }
  $("hamburger").addEventListener("click", () => {
    sidebar.classList.toggle("open");
    overlay.classList.toggle("open");
  });
  overlay.addEventListener("click", fecharSidebar);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") fecharSidebar(); });

  // ── Autenticação (Supabase Auth) + boot ──
  // A dashboard só carrega dados com sessão válida. Isto NÃO é só visual: o RLS
  // do Supabase bloqueia qualquer leitura sem usuário autenticado (o papel anon
  // não tem SELECT nas tabelas). A tela de login começa visível no HTML.
  const cliente = API.cliente;
  let logado = false;

  // Espera o load completo (CSS aplicado) antes do 1º render — sem isso o
  // Chart.js pode medir os containers com largura 0 e travar os gráficos.
  const documentoPronto = (async () => {
    if (document.readyState !== "complete") {
      await new Promise((res) => window.addEventListener("load", res, { once: true }));
    }
    await new Promise((res) => setTimeout(res, 0));
  })();

  function mostrarLogin(mostrar) {
    $("loginScreen").classList.toggle("hidden", !mostrar);
    if (mostrar) mostrarLoading(false);   // login e loading nunca coexistem
  }

  // Tela de carregamento PROGRESSIVA. Fica ABAIXO do login no z-index (150 vs 200), então
  // nunca o cobre; e mostrarLogin() a esconde por garantia.
  //
  // Por que progressiva: no free-tier o Supabase satura em rajadas (ver [[gotcha-disk-io-temp-sorts]])
  // e a carga que levaria ~1s passa de 20s. Um spinner mudo faz o usuário achar que TRAVOU e dar
  // F5 — e cada refresh soma carga a um banco já saturado. Trocando o texto conforme o tempo, ele
  // entende que é lentidão passageira e espera. No dia normal nada disso aparece (sai antes dos 4s).
  const LOADING_LENTO_MS = 4000;    // "está lento" + contador de tempo
  const LOADING_CARGA_MS = 12000;   // "carga alta, tentando de novo" (casa com o comRetry do api.js)
  let loadingTimers = [];
  let loadingTick = null;

  function limparLoadingTimers() {
    loadingTimers.forEach(clearTimeout);
    loadingTimers = [];
    if (loadingTick) { clearInterval(loadingTick); loadingTick = null; }
  }

  function mostrarLoading(mostrar, texto, sub) {
    const el = $("loadingScreen");
    if (!el) return;
    limparLoadingTimers();                    // sempre zera: evita timer órfão de uma carga anterior
    el.classList.remove("lento", "carga");
    const elTempo = $("loadingTempo");
    if (elTempo) elTempo.textContent = "";

    if (mostrar) {
      $("loadingText").textContent = texto || "Carregando os dados…";
      $("loadingSub").textContent = sub !== undefined ? sub : "Buscando os indicadores no servidor";
      const t0 = Date.now();
      // 4s: assume lentidão — mostra aviso + há quanto tempo espera.
      loadingTimers.push(setTimeout(() => {
        el.classList.add("lento");
        $("loadingText").textContent = "Ainda carregando…";
        $("loadingSub").textContent = "O servidor está mais lento que o normal";
        $("loadingBadgeTxt").textContent = "Servidor lento";
        const atualiza = () => {
          if (elTempo) elTempo.textContent = `Aguardando há ${Math.round((Date.now() - t0) / 1000)}s`;
        };
        atualiza();
        loadingTick = setInterval(atualiza, 1000);
      }, LOADING_LENTO_MS));
      // 12s: cenário de estouro de IO — promete o desfecho p/ o usuário não recarregar.
      loadingTimers.push(setTimeout(() => {
        el.classList.remove("lento");
        el.classList.add("carga");
        $("loadingText").textContent = "Servidor sob carga alta";
        $("loadingSub").textContent = "Estamos tentando novamente — seus dados vão aparecer";
        $("loadingBadgeTxt").textContent = "Tentando novamente";
      }, LOADING_CARGA_MS));
    }
    el.classList.toggle("hidden", !mostrar);
    el.setAttribute("aria-busy", String(!!mostrar));
  }

  // Com o cache, a maioria das cargas termina em poucos milissegundos. Mostrar o loading na
  // hora faria a tela piscar; então ele só aparece se a carga passar de LOADING_ATRASO_MS.
  const LOADING_ATRASO_MS = 250;
  function loadingSeDemorar(texto, sub) {
    let mostrado = false;
    const t = setTimeout(() => { mostrado = true; mostrarLoading(true, texto, sub); }, LOADING_ATRASO_MS);
    return { parar() { clearTimeout(t); if (mostrado) mostrarLoading(false); } };
  }

  async function iniciarSessao() {
    mostrarLogin(false);
    await documentoPronto;
    // Busca o perfil ANTES de carregar: decide o modo (gestão vs analista) e a fonte
    // de dados. Se falhar/for nulo, cai no modo gestão (a RLS ainda barra o que não pode).
    try { estado.perfil = await API.meuPerfil(); }
    catch (e) { console.error(e); estado.perfil = null; }
    aplicarModoPapel();
    await carregar();
  }

  // Seções que o analista não acessa. Bot e Auditoria somem pela classe .analista-hide no
  // HTML; Reincidência (não se aplica a ele) e Tickets (só-gestão) somem aqui.
  const SECOES_SO_GESTAO = ["reincidencia", "tickets", "bot", "qa"];

  // Ajusta a navegação/UI conforme o papel: esconde as seções só-gestão e liga a classe
  // body.modo-analista (esconde dropdown de analista e colunas de equipe).
  function aplicarModoPapel() {
    const analista = ehAnalista();
    document.body.classList.toggle("modo-analista", analista);
    ["reincidencia", "tickets"].forEach((sec) => {
      const nav = document.querySelector(`.nav-item[data-section="${sec}"]`);
      if (nav) nav.style.display = analista ? "none" : "";
    });
    // Rede de segurança: se a seção ativa for só-gestão (F5 numa seção salva, link antigo),
    // devolve o analista para a Performance antes de qualquer render/consulta.
    if (analista && SECOES_SO_GESTAO.includes(estado.secao)) {
      estado.secao = "performance";
      document.querySelectorAll(".nav-item").forEach((x) =>
        x.classList.toggle("active", x.dataset.section === "performance"));
      document.querySelectorAll(".section").forEach((s) =>
        s.classList.toggle("active", s.id === "sec-performance"));
    }
  }

  function encerrarSessao() {
    estado.dados = null;
    estado.perfil = null;
    try { localStorage.removeItem(CACHE_KEY); } catch (e) {}   // não vaza dado entre logins no mesmo PC
    API.limparCache();       // idem para as respostas guardadas no IndexedDB (js/cache.js)
    voltarPeriodoPadrao();   // próximo login abre em "Ontem", não no período deixado por quem saiu
    mostrarLogin(true);
  }

  $("loginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const email = $("loginEmail").value.trim();
    const senha = $("loginPassword").value;
    const btn = $("loginBtn"), erro = $("loginError");
    erro.classList.add("hidden");
    btn.disabled = true; btn.textContent = "Entrando…";
    const { error } = await cliente.auth.signInWithPassword({ email, password: senha });
    btn.disabled = false; btn.textContent = "Entrar";
    if (error) {
      erro.textContent = "E-mail ou senha inválidos.";
      erro.classList.remove("hidden");
    } else {
      $("loginPassword").value = "";
    }
    // Sucesso é tratado por onAuthStateChange.
  });

  $("btnSair").addEventListener("click", () => cliente.auth.signOut());

  // Dispara no boot (sessão inicial), no login e no logout. Não chamar métodos
  // supabase com await direto aqui (risco de deadlock) — o setTimeout defere.
  cliente.auth.onAuthStateChange((_evento, sessao) => {
    const agora = !!sessao;
    if (agora === logado) return;
    logado = agora;
    setTimeout(() => { if (agora) iniciarSessao(); else encerrarSessao(); }, 0);
  });

  // Sem polling periódico e SEM refetch a cada troca de aba: os dados só mudam no sync
  // (~1x/dia). Ao voltar pra aba, só recarrega se a última carga está VELHA (> 30 min) —
  // evita rebater a cada alt-tab (economia de IO no Supabase). F5 sempre reconfere a versão da
  // publicação no banco: se o sync publicou algo, busca de novo; senão, usa o cache.
  const REFRESH_VELHO_MS = 30 * 60 * 1000;
  document.addEventListener("visibilitychange", () => {
    if (logado && document.visibilityState === "visible"
        && Date.now() - ultimaCarga > REFRESH_VELHO_MS) carregar();
  });
})();
