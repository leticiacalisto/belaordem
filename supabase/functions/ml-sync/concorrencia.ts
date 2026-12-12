// Concorrência no ML: para cada anúncio ativo, quem disputa o mesmo produto, por quanto, com que frete,
// se a Bela Ordem está ganhando o catálogo, quanto falta para ganhar e a nota de qualidade do anúncio.
// Fontes que o ML libera para este app: referência de preços (/suggestions: preços, títulos e vendidos dos concorrentes),
// disputa do catálogo (price_to_win), ranking de mais vendidos (/highlights) e buscas em alta (/trends).
// Fechadas (403): busca de anúncios, vendedores do catálogo e anúncio de outro vendedor.
// deno-lint-ignore-file no-explicit-any
import { db, getAccess } from "../_shared/ml.ts";

const API = "https://api.mercadolibre.com";
const espera = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

async function pega(path: string, token: string): Promise<{ ok: boolean; status: number; j: any }> {
  let r: Response | null = null;
  for (let t = 0; t < 3; t++) {
    r = await fetch(API + path, { headers: { Authorization: `Bearer ${token}` } });
    if (r.ok || (r.status !== 429 && r.status < 500)) break;
    await espera(1500 * (t + 1));   // o ML às vezes recusa por alguns segundos
  }
  const j = await r!.json().catch(() => ({}));
  return { ok: r!.ok, status: r!.status, j };
}

// palavras do título que importam para a busca (sem acento, sem palavras vazias)
// o ML manda "boosts" ora como lista [{id, status}], ora como objeto {id: status}
const lista = (b: any): any[] => Array.isArray(b) ? b : b && typeof b === "object" ? Object.entries(b).map(([id, v]: [string, any]) => (typeof v === "object" ? { id, ...v } : { id, status: v })) : [];
const VAZIAS = new Set("de da do das dos e em com para por a o as os um uma sem no na nos nas ao kit un und unid".split(" "));
export function palavras(t: string): string[] {
  return [...new Set(String(t || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
    .split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !VAZIAS.has(w) && !/^\d+$/.test(w))
    .map((w) => w.length > 4 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w))];   // "capsulas" = "capsula"; número solto não é palavra-chave
}

// resumo da nota de qualidade (o ML devolve em grupos com o que falta fazer)
function resumoQualidade(p: any) {
  if (!p || p.score == null) return null;
  const falta: string[] = [];
  for (const b of p.buckets ?? []) for (const v of b.variables ?? []) {
    if (v.status === "COMPLETED") continue;
    for (const r of v.rules ?? []) if (r.status !== "COMPLETED") falta.push(r.wordings?.title ?? v.title ?? v.key);
  }
  return { nota: p.score, nivel: p.level_wording ?? p.level ?? null, falta: [...new Set(falta)].slice(0, 12) };
}

function fichaItem(b: any, descricao: number | null) {
  const fotos = b.pictures ?? [];
  const maior = fotos.map((f: any) => String(f.max_size ?? f.size ?? "").split("x").map(Number)).filter((a: number[]) => a[0] > 0)
    .reduce((m: number, a: number[]) => Math.max(m, Math.min(a[0], a[1] || a[0])), 0);
  return {
    id: b.id, titulo: b.title, preco: b.price, preco_original: b.original_price ?? null, seller_id: b.seller_id,
    tipo: b.listing_type_id, frete_gratis: !!b.shipping?.free_shipping, full: b.shipping?.logistic_type === "fulfillment",
    fotos: fotos.length, foto_px: maior || null, descricao, atributos: (b.attributes ?? []).filter((a: any) => a.value_name).length,
    vendidos: b.sold_quantity ?? null, catalogo: b.catalog_product_id ?? null, link: b.permalink ?? null,
  };
}

// retrato de um anúncio
export async function retrato(a: any, token: string, userId: number) {
  const out: any = { item_id: a.item_id, titulo: a.titulo, catalogo: a.catalogo, meu_preco: Number(a.preco_promo ?? a.preco) };
  // o meu anúncio por inteiro (fotos, atributos) e a descrição
  const eu = await pega(`/items/${a.item_id}?attributes=id,title,price,original_price,seller_id,listing_type_id,shipping,pictures,attributes,sold_quantity,catalog_product_id,permalink,catalog_listing,category_id`, token);
  const desc = await pega(`/items/${a.item_id}/description`, token);
  if (eu.ok) { out.meu = fichaItem(eu.j, desc.ok ? String(desc.j.plain_text ?? "").length : null); out.meu_preco = eu.j.price; }
  const perf = await pega(`/item/${a.item_id}/performance`, token);
  out.qualidade = perf.ok ? resumoQualidade(perf.j) : null;

  const diag: Record<string, number> = {};
  out.diag = diag;
  out.no_catalogo = eu.ok ? !!eu.j.catalog_listing : null;   // false = ligado ao produto, mas fora da disputa do catálogo
  const cat = eu.ok ? eu.j.category_id : null;

  // 1) Referência de preços do ML: preço sugerido, menor preço, preço fora do ML e a lista de preços dos concorrentes (título e vendidos)
  const rf = await pega(`/suggestions/items/${a.item_id}/details`, token);
  diag.referencia = rf.status;
  if (rf.ok) {
    const j = rf.j, v = (x: any) => x?.amount ?? null;
    out.referencia = { status: j.status ?? null, sugerido: v(j.suggested_price), menor: v(j.lowest_price), no_ml: v(j.internal_price), fora_ml: v(j.external_price),
      tarifa: j.costs?.selling_fees ?? null, frete: j.costs?.shipping_fees ?? null, diferenca_pct: j.percent_difference ?? null, aplicavel: !!j.applicable_suggestion };
    out.concorrentes = (j.metadata?.graph ?? []).map((g: any) => ({ preco: v(g.price), titulo: g.info?.title ?? null, vendidos: g.info?.sold_quantity ?? null }))
      .filter((g: any) => g.preco > 0).sort((p: any, q: any) => p.preco - q.preco);
  }

  // 2) Disputa do catálogo
  if (a.catalogo) {
    const pw = await pega(`/items/${a.item_id}/price_to_win?siblings=true`, token);
    diag.preco_ganhar = pw.status;
    if (pw.ok) {
      const j = pw.j;
      out.catalogo_status = j.status ?? null;                  // winning, competing, sharing_first_place, listed, not_listed
      out.preco_ganhar = j.price_to_win ?? null;
      out.visitas = j.visit_share ?? null;                     // quanto das visitas do catálogo vem para mim
      out.empatados = j.competitors_sharing_first_place ?? null;
      out.motivos = j.reason ?? [];
      out.meus_extras = lista(j.boosts).map((b: any) => ({ id: b.id, status: b.status, texto: b.description ?? null }));
      if (j.winner && j.winner.item_id !== a.item_id) out.vencedor = { item_id: j.winner.item_id, preco: j.winner.price,
        extras: lista(j.winner.boosts).filter((b: any) => b.status === "boosted").map((b: any) => b.id) };
    } else out.catalogo_erro = `preço para ganhar: ${pw.status}`;
    // ranking do produto entre os mais vendidos da categoria
    const rk = await pega(`/highlights/MLB/product/${a.catalogo}`, token);
    diag.ranking = rk.status;
    if (rk.ok && rk.j.position) out.ranking = { posicao: rk.j.position, categoria: rk.j.label ?? null };
  }

  // (o anúncio de outro vendedor, com fotos e descrição, o ML não libera para este app: 403)

  // 4) palavras: as que os concorrentes usam no título e o meu não tem; e as buscas em alta na categoria
  const meus = new Set(palavras(a.titulo)), cont = new Map<string, number>();
  const titulos = [...new Set((out.concorrentes ?? []).map((c: any) => c.titulo).concat(out.vencedor?.titulo ?? []).filter(Boolean))] as string[];
  for (const t of titulos) for (const w of palavras(t)) if (!meus.has(w)) cont.set(w, (cont.get(w) ?? 0) + 1);
  const min = Math.max(2, Math.ceil(titulos.length / 3));
  out.palavras_faltando = [...cont].filter(([, n]) => n >= min).sort((x, y) => y[1] - x[1]).slice(0, 10).map(([w, n]) => ({ palavra: w, em: n }));
  if (cat) {
    const tr = await pega(`/trends/MLB/${cat}`, token);
    diag.tendencias = tr.status;
    if (tr.ok && Array.isArray(tr.j)) out.em_alta = tr.j.slice(0, 15).map((t: any) => t.keyword).filter(Boolean);
  }

  const precos = (out.concorrentes ?? []).map((x: any) => Number(x.preco)).filter((n: number) => n > 0);
  out.menor_preco = precos.length ? Math.min(...precos) : null;
  return out;
}

// 6h de hoje em Brasília (UTC-3)
function seisHoras() {
  const agora = new Date(), d = new Date(agora.getTime() - 3 * 3_600_000);
  let base = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 9);   // 6h BRT = 9h UTC
  if (agora.getTime() < base) base -= 86_400_000;
  return new Date(base);
}

async function gravar(r: any) {
  const agora = new Date().toISOString();
  await db.from("ml_concorrencia").upsert({ item_id: r.item_id, checado: agora, dados: r });
  const dia = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);
  await db.from("ml_concorrencia_hist").upsert({ item_id: r.item_id, dia, status: r.catalogo_status ?? null, meu_preco: r.meu_preco ?? null,
    preco_ganhar: r.preco_ganhar ?? null, vencedor_preco: r.vencedor?.preco ?? null, menor_preco: r.menor_preco ?? null,
    concorrentes: (r.concorrentes ?? []).length, qualidade: r.qualidade?.nota ?? null });
}

// lote do agendado: os anúncios ativos ainda não vistos desde as 6h de hoje, dentro de um limite de tempo
export async function concorrenciaLote(maxItens = 8, msLimite = 55_000) {
  const ini = Date.now();
  const { data: ativos } = await db.from("ml_anuncios").select("item_id, titulo, catalogo, preco, preco_promo, vendidos").eq("status", "active");
  const { data: vistos } = await db.from("ml_concorrencia").select("item_id, checado");
  const corte = seisHoras().getTime();
  const quando = new Map((vistos ?? []).map((v: any) => [v.item_id, Date.parse(v.checado)]));
  const fila = (ativos ?? []).filter((a: any) => !(Number(quando.get(a.item_id)) >= corte))
    .sort((a: any, b: any) => (Number(quando.get(a.item_id)) || 0) - (Number(quando.get(b.item_id)) || 0) || (b.vendidos ?? 0) - (a.vendidos ?? 0));
  if (!fila.length) return "em dia";
  const { token, userId } = await getAccess();
  let feitos = 0; const erros: string[] = [];
  for (const a of fila.slice(0, maxItens)) {
    if (Date.now() - ini > msLimite) break;
    try { await gravar(await retrato(a, token, Number(userId))); feitos++; }
    catch (e) { erros.push(`${a.item_id}: ${String((e as Error).message ?? e).slice(0, 80)}`); }
  }
  return { feitos, restantes: fila.length - feitos, ...(erros.length ? { erros: erros.slice(0, 3) } : {}) };
}

// um anúncio na hora (botão "atualizar" do site)
export async function concorrenciaItem(itemId: string) {
  const { data: a } = await db.from("ml_anuncios").select("item_id, titulo, catalogo, preco, preco_promo").eq("item_id", itemId).maybeSingle();
  if (!a) throw new Error("anúncio não encontrado");
  const { token, userId } = await getAccess();
  const r = await retrato(a, token, Number(userId));
  await gravar(r);
  return r;
}

// leitura para o site: retrato atual de todos e o histórico dos últimos dias
export async function concorrenciaLista(dias = 60) {
  const { data: atual, error } = await db.from("ml_concorrencia").select("*");
  if (error) throw error;
  const desde = new Date(Date.now() - dias * 86_400_000).toISOString().slice(0, 10);
  const { data: hist } = await db.from("ml_concorrencia_hist").select("*").gte("dia", desde).order("dia");
  return { atual, hist };
}
