import { autenticar, comprimir, cors, db, freteDe, getAccess, linhaPedido, urlConectar } from "../_shared/ml.ts";
import { concorrenciaItem, concorrenciaLista, concorrenciaLote } from "./concorrencia.ts";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "content-type": "application/json" },
  });

// Busca pedidos entre "from" e "to" (ISO). Pedidos com mais de ~1 ano ficam em /orders/search/archived.
// campo "date_last_updated": pedidos que MUDARAM no período (cancelamento, reembolso, mediação), não só os criados nele.
async function sync(from: string, to: string, arquivados = false, campo: "date_created" | "date_last_updated" = "date_created") {
  const { token, userId } = await getAccess();
  let offset = 0, total = 0;
  while (true) {
    const u = new URL(`https://api.mercadolibre.com/orders/search${arquivados ? "/archived" : ""}`);
    u.searchParams.set("seller", String(userId));
    u.searchParams.set(`order.${campo}.from`, from);
    u.searchParams.set(`order.${campo}.to`, to);
    u.searchParams.set("sort", "date_desc");
    u.searchParams.set("limit", "50");
    u.searchParams.set("offset", String(offset));
    const r = await fetch(u, { headers: { Authorization: `Bearer ${token}` } });
    const j = await r.json();
    if (!r.ok) throw new Error(`ML orders: ${r.status} ${j.message ?? ""}`);
    const rows = (j.results ?? []).map(linhaPedido);
    if (rows.length) {
      const { error } = await db.from("ml_orders").upsert(rows);
      if (error) throw error;
    }
    total += rows.length;
    offset += 50;
    if (offset >= (j.paging?.total ?? 0) || !rows.length) break;
  }
  return total;
}

// Custo de frete que o VENDEDOR paga por envio e o status/tipo do envio.
// Em lotes pequenos para caber no tempo da função; o site chama de novo até não restar nada.
async function fretes(limite: number) {
  const { token } = await getAccess();
  const { data: pend, error } = await db.from("ml_orders").select("id, shipping_id")
    .is("frete_em", null).not("shipping_id", "is", null)
    .order("date_created", { ascending: false }).limit(limite);
  if (error) throw error;
  let feitos = 0;
  const erros: string[] = [];
  for (let i = 0; i < (pend ?? []).length; i += 5) {
    await Promise.all((pend ?? []).slice(i, i + 5).map(async (o: any) => {
      try {
        const { error: err } = await db.from("ml_orders").update(await freteDe(token, o.shipping_id)).eq("id", o.id);
        if (err) throw err;
        feitos++;
      } catch (ex) { erros.push(`${o.id}: ${(ex as Error).message}`); }
    }));
  }
  const { count } = await db.from("ml_orders").select("id", { count: "exact", head: true })
    .is("frete_em", null).not("shipping_id", "is", null);
  return { feitos, restantes: count ?? 0, erros: erros.slice(0, 3) };
}

// ---- Teste de publicidade (Product Ads) e faturamento: guarda as respostas reais do ML em ml_ads_raw para ajustarmos o painel
async function adsTeste() {
  const { token } = await getAccess();
  const passos: string[] = [];
  const reg = async (tipo: string, url: string, h: Record<string, string>) => {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}`, ...h } });
    const t = await r.text();
    let j: any = null;
    try { j = JSON.parse(t); } catch { /* não é JSON */ }
    await db.from("ml_ads_raw").insert({ tipo, url: url.replace(/access_token=[^&]+/, ""), status: r.status, corpo: j ?? { texto: t.slice(0, 2000) } });
    passos.push(`${tipo}: HTTP ${r.status}`);
    return { r, j };
  };
  const hoje = new Date(), ini = new Date(Date.now() - 14 * 86_400_000);
  const d2 = hoje.toISOString().slice(0, 10), d1 = ini.toISOString().slice(0, 10);

  // 1) anunciantes (precisa de Product Ads ativo na conta)
  const a = await reg("anunciantes", "https://api.mercadolibre.com/advertising/advertisers?product_id=PADS", { "Api-Version": "1" });
  const lista = a.j?.advertisers ?? a.j?.results ?? (Array.isArray(a.j) ? a.j : []);
  const adv = lista[0];
  const id = adv?.advertiser_id ?? adv?.id, site = adv?.site_id ?? "MLB";
  if (id) {
    const q = (m: string) => `date_from=${d1}&date_to=${d2}&metrics=${m}&aggregation_type=DAILY&limit=10`;
    for (const m of ["clicks,prints,cost,cpc,acos,total_amount,units_quantity", "clicks,prints,cost"]) {
      const u1 = await reg("campanhas_search", `https://api.mercadolibre.com/advertising/${site}/advertisers/${id}/product_ads/campaigns/search?${q(m)}`, { "api-version": "2" });
      if (u1.r.ok) break;
      const u2 = await reg("campanhas", `https://api.mercadolibre.com/advertising/advertisers/${id}/product_ads/campaigns?${q(m)}`, { "api-version": "2" });
      if (u2.r.ok) break;
    }
  }
  // 2) faturamento mensal (cobranças e créditos do ML), para achar a linha de publicidade
  const per = await reg("faturamento_periodos", "https://api.mercadolibre.com/billing/integration/monthly/periods?group=ML&document_type=BILL&limit=6", {});
  const chave = per.j?.results?.[0]?.key ?? per.j?.periods?.[0]?.key ?? per.j?.[0]?.key;
  if (chave) await reg("faturamento_detalhes", `https://api.mercadolibre.com/billing/integration/periods/key/${chave}/group/ML/details?document_type=BILL&limit=150`, {});
  return { passos, anunciantes: lista.length, advertiser: id ?? null };
}

// ---- Publicidade (Product Ads): custo, cliques, impressões e vendas atribuídas, por dia
async function adsSync(desde: string, ate: string) {
  const { token } = await getAccess();
  const a = await fetch("https://api.mercadolibre.com/advertising/advertisers?product_id=PADS", { headers: { Authorization: `Bearer ${token}`, "Api-Version": "1" } });
  const aj = await a.json().catch(() => ({}));
  const adv = aj?.advertisers?.[0];
  if (!a.ok || !adv) throw new Error(`Product Ads: ${a.status} ${aj?.message ?? "conta sem anunciante"}`);
  let total = 0;
  const fimTotal = new Date(ate + "T00:00:00Z").getTime(), limite90 = Date.now() - 88 * 86_400_000;   // o ML só devolve os últimos 90 dias
  for (let ini = Math.max(new Date(desde + "T00:00:00Z").getTime(), new Date(new Date(limite90).toISOString().slice(0, 10) + "T00:00:00Z").getTime()); ini <= fimTotal;) {
    const fim = Math.min(ini + 59 * 86_400_000, fimTotal);
    const d1 = new Date(ini).toISOString().slice(0, 10), d2 = new Date(fim).toISOString().slice(0, 10);
    const u = `https://api.mercadolibre.com/advertising/${adv.site_id}/advertisers/${adv.advertiser_id}/product_ads/campaigns/search?date_from=${d1}&date_to=${d2}&metrics=clicks,prints,cost,cpc,acos,total_amount,units_quantity,direct_amount,indirect_amount&aggregation_type=DAILY`;
    const r = await fetch(u, { headers: { Authorization: `Bearer ${token}`, "api-version": "2" } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Product Ads ${d1}: ${r.status} ${j?.message ?? ""}`);
    const rows = (j.results ?? []).filter((x: any) => x.date).map((x: any) => ({
      dia: x.date, custo: x.cost ?? 0, cliques: x.clicks ?? 0, impressoes: x.prints ?? 0, vendas: x.total_amount ?? 0,
      unidades: x.units_quantity ?? 0, direto: x.direct_amount ?? 0, indireto: x.indirect_amount ?? 0,
    }));
    if (rows.length) { const { error } = await db.from("ml_ads_dia").upsert(rows); if (error) throw error; }
    total += rows.length;
    ini = fim + 86_400_000;
  }
  await adsItens(token, adv);
  return total;
}
// Publicidade por anúncio e por campanha, mês a mês (só a parte dentro dos últimos 90 dias)
// deno-lint-ignore no-explicit-any
async function adsItens(token: string, adv: any) {
  const h = { Authorization: `Bearer ${token}`, "api-version": "2" };
  const hoje = new Date(), lim = new Date(Date.now() - 88 * 86_400_000);
  const base = `https://api.mercadolibre.com/advertising/${adv.site_id}/advertisers/${adv.advertiser_id}/product_ads`;
  const m = "clicks,prints,cost,total_amount,units_quantity";
  for (let k = 0; k < 4; k++) {
    const ini = new Date(Date.UTC(hoje.getUTCFullYear(), hoje.getUTCMonth() - k, 1)), fimM = new Date(Date.UTC(hoje.getUTCFullYear(), hoje.getUTCMonth() - k + 1, 0));
    if (fimM < lim) break;
    const d1 = (ini < lim ? lim : ini).toISOString().slice(0, 10), d2 = (fimM > hoje ? hoje : fimM).toISOString().slice(0, 10), mes = ini.toISOString().slice(0, 7);
    // deno-lint-ignore no-explicit-any
    const itens: any[] = [];
    for (let off = 0; off < 2000; off += 50) {
      const r = await fetch(`${base}/ads/search?date_from=${d1}&date_to=${d2}&metrics=${m}&limit=50&offset=${off}`, { headers: h });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(`Product Ads anúncios ${mes}: ${r.status} ${j?.cause?.[0]?.description ?? j?.message ?? ""}`);
      for (const x of j.results ?? []) {
        const mt = x.metrics ?? {};
        if (!(mt.cost > 0 || mt.total_amount > 0 || mt.clicks > 0)) continue;
        itens.push({ mes, item_id: x.item_id, campanha: x.campaign_id ?? null, titulo: x.title ?? null, custo: mt.cost ?? 0, cliques: mt.clicks ?? 0, impressoes: mt.prints ?? 0, vendas: mt.total_amount ?? 0, unidades: mt.units_quantity ?? 0, desde: d1, ate: d2, atualizado: new Date().toISOString() });
      }
      if ((j.results ?? []).length < 50) break;
    }
    await db.from("ml_ads_item").delete().eq("mes", mes);
    if (itens.length) { const { error } = await db.from("ml_ads_item").upsert(itens); if (error) throw error; }
    const rc = await fetch(`${base}/campaigns/search?date_from=${d1}&date_to=${d2}&metrics=${m}&limit=50`, { headers: h });
    const jc = await rc.json().catch(() => ({}));
    if (rc.ok) {
      // deno-lint-ignore no-explicit-any
      const camp = (jc.results ?? []).map((x: any) => ({ mes, campanha: x.id, nome: x.name ?? null, status: x.status ?? null, custo: x.metrics?.cost ?? 0, cliques: x.metrics?.clicks ?? 0, impressoes: x.metrics?.prints ?? 0, vendas: x.metrics?.total_amount ?? 0, unidades: x.metrics?.units_quantity ?? 0, atualizado: new Date().toISOString() }));
      await db.from("ml_ads_campanha").delete().eq("mes", mes);
      if (camp.length) await db.from("ml_ads_campanha").upsert(camp);
    }
  }
}

// ---- Cobranças do ML (faturamento): tarifa de venda, envio, parcelamento, Mercado Pago, Product Ads, Minha página, devoluções...
async function cobrancaPeriodos() {
  const { token } = await getAccess();
  const r = await fetch("https://api.mercadolibre.com/billing/integration/monthly/periods?group=ML&document_type=BILL&limit=12", { headers: { Authorization: `Bearer ${token}` } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Faturamento: ${r.status} ${j?.message ?? ""}`);
  return (j.results ?? []).map((x: any) => ({ key: x.key, de: x.period?.date_from, ate: x.period?.date_to, valor: x.amount, status: x.period_status }));
}
async function cobrancas(key: string, offset: number, paginas: number) {
  const { token } = await getAccess();
  let gravados = 0, total = 0, off = offset;
  for (let i = 0; i < paginas; i++) {
    const r = await fetch(`https://api.mercadolibre.com/billing/integration/periods/key/${key}/group/ML/details?document_type=BILL&limit=150&offset=${off}`, { headers: { Authorization: `Bearer ${token}` } });
    if (r.status === 429) return { proximo: off, total, gravados, espera: true };
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Faturamento ${key}: ${r.status} ${j?.message ?? ""}`);
    total = j.total ?? total;
    const rows = (j.results ?? []).map((x: any) => {
      const c = x.charge_info ?? {};
      return {
        detail_id: c.detail_id, periodo: key, criado: c.creation_date_time ?? null, tipo: c.detail_type ?? null, subtipo: c.detail_sub_type ?? null,
        descricao: c.transaction_detail ?? null, marketplace: x.marketplace_info?.marketplace ?? null, valor: c.detail_amount ?? 0,
        bruto: x.discount_info?.charge_amount_without_discount ?? null,
        order_id: x.sales_info?.[0]?.order_id ?? x.items_info?.[0]?.order_id ?? null, item_id: x.items_info?.[0]?.item_id ?? null,
        debitado: c.debited_from_operation ?? null, doc_status: c.legal_document_status ?? null,
      };
    }).filter((x: any) => x.detail_id);
    if (rows.length) { const { error } = await db.from("ml_cobrancas").upsert(rows); if (error) throw error; }
    gravados += rows.length;
    off += 150;
    if (off >= total || !(j.results ?? []).length) {
      const { data: n } = await db.rpc("bo_aplicar_custos");
      return { proximo: null, total, gravados, pedidos_atualizados: n ?? 0 };
    }
    await new Promise((res) => setTimeout(res, 250));
  }
  return { proximo: off, total, gravados };
}

// ---- Pagamentos do Mercado Pago (só leitura): de onde veio uma liberação que não liga a nenhum pedido do ML
async function pagamentosMP(ids: string[]) {
  const { token } = await getAccess();
  const out: Record<string, unknown>[] = [];
  for (const id of ids.filter((x) => /^\d{6,}$/.test(x)).slice(0, 30)) {
    const r = await fetch(`https://api.mercadopago.com/v1/payments/${id}`, { headers: { Authorization: `Bearer ${token}` } });
    const j: any = await r.json().catch(() => null);
    if (!r.ok || !j) { out.push({ id, erro: r.status, msg: j?.message ?? null }); }
    else {
      out.push({
        id, status: j.status, detalhe: j.status_detail, aprovado: j.date_approved, valor: j.transaction_amount,
        liquido: j.transaction_details?.net_received_amount ?? null, descricao: j.description ?? null,
        tipo: j.payment_type_id, metodo: j.payment_method_id, operacao: j.operation_type,
        pedido: j.order?.id ?? null, tipo_pedido: j.order?.type ?? null, ref: j.external_reference ?? null,
        origem: j.point_of_interaction?.type ?? null, campanha: j.campaign_id ?? null,
      });
    }
    await new Promise((res) => setTimeout(res, 150));
  }
  return { pagamentos: out };
}

// ---- Reclamações / devoluções do ML (só leitura): guarda as respostas cruas em ml_ads_raw (tipo recl_*) para analisarmos
async function reclamacoesTeste(_pedidos: number[]) {
  const { token } = await getAccess();
  const passos: Record<string, number> = {};
  const base = "https://api.mercadolibre.com/post-purchase";
  const esperar = (ms: number) => new Promise((res) => setTimeout(res, ms));
  const reg = async (tipo: string, url: string) => {
    let r: Response | null = null, t = "";
    for (let k = 0; k < 4; k++) {                       // o ML limita a taxa: espera e tenta de novo
      r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
      t = await r.text();
      if (r.status !== 429) break;
      await esperar(1200 * (k + 1));
    }
    let j: any = null;
    try { j = JSON.parse(t); } catch { /* não é JSON */ }
    await db.from("ml_ads_raw").insert({ tipo, url, status: r!.status, corpo: j ?? { texto: t.slice(0, 2000) } });
    passos[`${tipo} ${r!.status}`] = (passos[`${tipo} ${r!.status}`] ?? 0) + 1;
    return { r: r!, j };
  };
  const claims = new Map<number, any>();
  for (const st of ["closed", "opened"]) {
    for (let off = 0, p = 0; p < 12; p++, off += 50) {
      const { j } = await reg("recl_lista", `${base}/v1/claims/search?status=${st}&limit=50&offset=${off}`);
      const d: any[] = j?.data ?? [];
      d.forEach((c) => c?.id && claims.set(Number(c.id), c));
      if (d.length < 50) break;
    }
  }
  // significado dos motivos
  const motivos = new Set<string>();
  claims.forEach((c) => c.reason_id && motivos.add(String(c.reason_id)));
  for (const m of motivos) await reg("recl_motivo", `${base}/v1/claims/reasons/${m}`);
  // devoluções físicas: só onde o ML diz que houve devolução do item
  const devs = [...claims.values()].filter((c) => (c.resolution?.reason ?? "") === "item_returned").map((c) => Number(c.id));
  for (const id of devs.slice(0, 60)) {
    await reg("recl_devolucao", `${base}/v2/claims/${id}/returns`);
    await esperar(350);
  }
  return { passos, reclamacoes: claims.size };
}

// ---- Devolução de pedidos cancelados ou reembolsados depois de despachados: reclamação do ML e se o produto voltou.
// Guarda em ml_orders.devolucao; "final" = não muda mais (aí não consulta de novo).
async function devolucoes(limite: number) {
  const { token } = await getAccess();
  const h = { Authorization: `Bearer ${token}` };
  const base = "https://api.mercadolibre.com/post-purchase";
  const desde = new Date(Date.now() - 150 * 86_400_000).toISOString();
  const { data: pend, error } = await db.from("ml_orders").select("id, devolucao, envio_status, date_created")
    .in("status", ["cancelled", "partially_refunded"]).gte("date_created", desde)
    .or("envio_status.is.null,envio_status.in.(shipped,delivered,not_delivered)")
    .order("date_created", { ascending: false }).limit(300);
  if (error) throw error;
  // deno-lint-ignore no-explicit-any
  const fila = (pend ?? []).filter((o: any) => !o.devolucao?.final)
    // deno-lint-ignore no-explicit-any
    .sort((a: any, b: any) => String(a.devolucao?.consultado ?? "").localeCompare(String(b.devolucao?.consultado ?? ""))).slice(0, limite);
  const pegar = async (url: string) => {
    for (let k = 0; k < 3; k++) {
      const r = await fetch(url, { headers: h });
      if (r.status === 429) { await new Promise((ok) => setTimeout(ok, 1200 * (k + 1))); continue; }
      return { r, j: await r.json().catch(() => null) };
    }
    return { r: null, j: null };
  };
  let feitos = 0;
  const erros: string[] = [];
  for (const o of fila) {
    try {
      const { r, j } = await pegar(`${base}/v1/claims/search?resource=order&resource_id=${o.id}&limit=10`);
      if (!r || !r.ok) { erros.push(`${o.id}: reclamações ${r?.status ?? 429}`); continue; }
      // deno-lint-ignore no-explicit-any
      const claims: any[] = j?.data ?? [];
      // deno-lint-ignore no-explicit-any
      const c: any = claims.sort((a, b) => String(b.date_created ?? "").localeCompare(String(a.date_created ?? "")))[0];
      // deno-lint-ignore no-explicit-any
      let ret: any = null;
      if (c?.id) {
        const x = await pegar(`${base}/v2/claims/${c.id}/returns`);
        if (x.r?.ok) ret = x.j;
      }
      const retorno = ret?.status ?? null;
      // deno-lint-ignore no-explicit-any
      const envRet = (ret?.shipments ?? [])[0];
      const dev = {
        claim_id: c?.id ?? null, claim_status: c?.status ?? null, motivo: c?.reason_id ?? null,
        resolucao: c?.resolution?.reason ?? null, beneficiado: c?.resolution?.benefited ?? null,
        retorno, retorno_envio: envRet?.status ?? null, retorno_destino: envRet?.destination?.name ?? null,
        // fim: reclamação fechada e (sem devolução física ou devolução já entregue/fechada)
        // sem reclamação: encerra se o pedido nunca teve envio ou já passou de 30 dias
        final: c ? c.status === "closed" && (!ret || ["delivered", "closed", "not_delivered", "expired", "cancelled"].includes(String(retorno)))
          : !o.envio_status || Date.now() - Date.parse(o.date_created) > 30 * 86_400_000,
        sem_reclamacao: !c, consultado: new Date().toISOString(),
      };
      const { error: e2 } = await db.from("ml_orders").update({ devolucao: dev, synced_at: new Date().toISOString() }).eq("id", o.id);
      if (e2) throw e2;
      feitos++;
    } catch (e) { erros.push(`${o.id}: ${(e as Error).message}`); }
    await new Promise((ok) => setTimeout(ok, 250));
  }
  return { fila: fila.length, feitos, erros: erros.slice(0, 3) };
}

// ---- Fatura do ML em dia sozinha: os 2 períodos mais recentes, um pedaço por rodada (continua de onde parou)
async function cobrancasAgendado() {
  const { data } = await db.from("bo_kv").select("valor").eq("chave", "cobr_sync").maybeSingle();
  let st = data?.valor ? JSON.parse(data.valor) : null;
  if (!st || (st.fim && Date.now() - Date.parse(st.fim) > 3 * 3_600_000)) {
    const per = await cobrancaPeriodos();
    st = { fila: per.slice(0, 2).map((p: { key: string }) => p.key), offset: 0, fim: null };
  }
  if (st.fim) return "em dia";
  const key = st.fila[0];
  const r = await cobrancas(key, st.offset, 6);
  await db.rpc("bo_aplicar_custos");   // a cada pedaço, não só no fim: o pedido fica confirmado assim que a cobrança chega
  if (r.proximo == null) { st.fila.shift(); st.offset = 0; if (!st.fila.length) st.fim = new Date().toISOString(); }
  else st.offset = r.proximo;
  await db.from("bo_kv").upsert({ chave: "cobr_sync", valor: JSON.stringify(st) });
  return { periodo: key, gravados: r.gravados, restam: st.fila.length };
}

// Status do envio dos pedidos que ainda não saíram (para o estoque "separado"): atualiza em lotes pequenos
async function envios(limite: number, soAbertos = false) {
  const { token } = await getAccess();
  const desde = new Date(Date.now() - 60 * 86_400_000).toISOString();
  const { data: pend, error } = await db.from("ml_orders").select("id, shipping_id")
    .not("shipping_id", "is", null).gte("date_created", desde)
    .or(soAbertos ? "envio_status.is.null,envio_status.in.(pending,handling,ready_to_ship)" : "envio_status.is.null,envio_status.in.(pending,handling,ready_to_ship,shipped)")
    .order("date_created", { ascending: false }).limit(limite);
  if (error) throw error;
  let feitos = 0;
  const erros: string[] = [];
  for (let i = 0; i < (pend ?? []).length; i += 5) {
    await Promise.all((pend ?? []).slice(i, i + 5).map(async (o: any) => {
      try {
        const { error: err } = await db.from("ml_orders").update(await freteDe(token, o.shipping_id)).eq("id", o.id);
        if (err) throw err;
        feitos++;
      } catch (ex) { erros.push(`${o.id}: ${(ex as Error).message}`); }
    }));
  }
  return { abertos: (pend ?? []).length, feitos, erros: erros.slice(0, 3) };
}

// ---- Anúncios do ML: preço, tipo de anúncio, taxa vigente e quantidade (para manter o site igual ao ML)
async function anuncios() {
  const { token, userId } = await getAccess();
  const h = { Authorization: `Bearer ${token}` };
  const ids: string[] = [];
  for (const st of ["active", "paused"]) {
    for (let off = 0; off < 1500; off += 100) {
      const r = await fetch(`https://api.mercadolibre.com/users/${userId}/items/search?status=${st}&limit=100&offset=${off}`, { headers: h });
      const j = await r.json();
      if (!r.ok) throw new Error(`ML anúncios: ${r.status} ${j.message ?? ""}`);
      ids.push(...(j.results ?? []));
      if ((j.results ?? []).length < 100) break;
    }
  }
  // deno-lint-ignore no-explicit-any
  const itens: any[] = [];
  for (let i = 0; i < ids.length; i += 20) {
    const url = `https://api.mercadolibre.com/items?ids=${ids.slice(i, i + 20).join(",")}&attributes=id,title,price,available_quantity,sold_quantity,listing_type_id,category_id,status,seller_custom_field,attributes,shipping,variations,catalog_product_id`;
    let r = await fetch(url, { headers: h });
    for (let t = 0; !r.ok && t < 3; t++) { await new Promise((ok) => setTimeout(ok, 2000 * (t + 1))); r = await fetch(url, { headers: h }); }   // o ML às vezes recusa (403/429) por alguns segundos
    const j = await r.json();
    if (!r.ok) throw new Error(`ML itens: ${r.status}`);
    for (const x of j) if (x.code === 200 && x.body) itens.push(x.body);
  }
  // taxa vigente de cada anúncio (depende do preço, do tipo de anúncio e da categoria)
  // deno-lint-ignore no-explicit-any
  const linhas: any[] = [];
  for (let i = 0; i < itens.length; i += 5) {
    await Promise.all(itens.slice(i, i + 5).map(async (it) => {
      let taxaValor: number | null = null, promo: number | null = null, promoFim: string | null = null;
      try {   // preço de promoção vigente (o que o comprador paga agora)
        const r = await fetch(`https://api.mercadolibre.com/items/${it.id}/sale_price?context=channel_marketplace`, { headers: h });
        if (r.ok) {
          const j = await r.json();
          if (j?.amount && Number(j.amount) < Number(it.price) - 0.004) {
            promo = Number(j.amount);
            const pr = await fetch(`https://api.mercadolibre.com/items/${it.id}/prices`, { headers: h }).then((x) => x.ok ? x.json() : null).catch(() => null);
            promoFim = (pr?.prices ?? []).find((x: { id: string }) => String(x.id) === String(j.price_id))?.conditions?.end_time ?? null;
          }
        }
      } catch (_) { /* sem promoção */ }
      const precoVale = promo ?? it.price;
      try {
        const r = await fetch(`https://api.mercadolibre.com/sites/MLB/listing_prices?price=${precoVale}&listing_type_id=${it.listing_type_id}&category_id=${it.category_id}`, { headers: h });
        if (r.ok) { const j = await r.json(); taxaValor = Number((Array.isArray(j) ? j[0] : j)?.sale_fee_amount ?? NaN); if (Number.isNaN(taxaValor)) taxaValor = null; }
      } catch (_) { /* segue sem taxa */ }
      let freteCusto: number | null = null;
      try {
        const r = await fetch(`https://api.mercadolibre.com/users/${userId}/shipping_options/free?item_id=${it.id}`, { headers: h });
        if (r.ok) { const j = await r.json(); const v = Number(j?.coverage?.all_country?.list_cost ?? NaN); if (!Number.isNaN(v)) freteCusto = v; }
      } catch (_) { /* segue sem frete */ }
      const sku = it.seller_custom_field ?? (it.attributes ?? []).find((a: { id: string }) => a.id === "SELLER_SKU")?.value_name ?? null;
      linhas.push({
        item_id: it.id, titulo: it.title, sku, preco: it.price, tipo: it.listing_type_id, categoria: it.category_id,
        taxa_valor: taxaValor, taxa_pct: taxaValor != null && precoVale ? taxaValor / precoVale : null, preco_promo: promo, promo_fim: promoFim,
        gtin: (it.attributes ?? []).find((a: { id: string }) => a.id === "GTIN")?.value_name ?? null, catalogo: it.catalog_product_id ?? null,
        frete_custo: freteCusto, frete_gratis: it.shipping?.free_shipping ?? null, logistica: it.shipping?.logistic_type ?? null,
        qtd: it.available_quantity ?? null, vendidos: it.sold_quantity ?? null, status: it.status,
        tem_variacoes: (it.variations ?? []).length > 0, atualizado: new Date().toISOString(),
      });
    }));
  }
  // código de barras do produto de catálogo (anúncio de catálogo quase nunca traz o GTIN no próprio anúncio)
  const cats = [...new Set(linhas.filter((l) => !l.gtin && l.catalogo).map((l) => l.catalogo))], gtinCat: Record<string, string> = {};
  for (let i = 0; i < cats.length; i += 5) {
    await Promise.all(cats.slice(i, i + 5).map(async (c) => {
      try {
        const r = await fetch(`https://api.mercadolibre.com/products/${c}`, { headers: h });
        if (!r.ok) return;
        const j = await r.json();
        const g = (j.attributes ?? []).find((a: { id: string }) => a.id === "GTIN")?.values?.[0]?.name ?? (j.attributes ?? []).find((a: { id: string }) => a.id === "GTIN")?.value_name;
        if (g) gtinCat[c] = String(g).split(",")[0].trim();
      } catch (_) { /* sem GTIN */ }
    }));
  }
  for (const l of linhas) if (!l.gtin && l.catalogo && gtinCat[l.catalogo]) l.gtin = gtinCat[l.catalogo];
  for (let i = 0; i < linhas.length; i += 100) {
    const { error } = await db.from("ml_anuncios").upsert(linhas.slice(i, i + 100));
    if (error) throw error;
  }
  return { total: linhas.length, ativos: linhas.filter((x) => x.status === "active").length };
}

// Envia a quantidade em estoque para o ML (só o que o site mandar; cada anúncio individualmente)
async function estoqueMl(itens: { item_id: string; qtd: number }[]) {
  const { token } = await getAccess();
  const res: { item_id: string; ok: boolean; msg?: string }[] = [];
  for (const x of itens.slice(0, 60)) {
    const q = Math.max(0, Math.floor(Number(x.qtd)));
    if (!/^MLB\d+$/.test(String(x.item_id)) || !Number.isFinite(q)) { res.push({ item_id: String(x.item_id), ok: false, msg: "dados inválidos" }); continue; }
    const r = await fetch(`https://api.mercadolibre.com/items/${x.item_id}`, {
      method: "PUT", headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ available_quantity: q }),
    });
    if (r.ok) { res.push({ item_id: x.item_id, ok: true }); await db.from("ml_anuncios").update({ qtd: q, atualizado: new Date().toISOString() }).eq("item_id", x.item_id); }
    else { const j = await r.json().catch(() => ({})); res.push({ item_id: x.item_id, ok: false, msg: `${r.status} ${j.message ?? j.error ?? ""}`.slice(0, 160) }); }
    await new Promise((ok) => setTimeout(ok, 150));
  }
  return { resultados: res };
}

// Ativa ou pausa um anúncio no ML
async function statusAnuncio(itemId: string, status: string) {
  const { token } = await getAccess();
  if (!/^MLB\d+$/.test(itemId) || !["active", "paused"].includes(status)) throw new Error("dados inválidos");
  const r = await fetch(`https://api.mercadolibre.com/items/${itemId}`, {
    method: "PUT", headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ status }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`ML ${r.status}: ${j.message ?? j.error ?? ""} ${JSON.stringify(j.cause ?? "").slice(0, 160)}`);
  await db.from("ml_anuncios").update({ status: j.status ?? status, atualizado: new Date().toISOString() }).eq("item_id", itemId);
  return { item_id: itemId, status: j.status ?? status };
}

// Muda o preço de um anúncio no ML e guarda o preço e a taxa novos
async function precoMl(itemId: string, preco: number) {
  const { token } = await getAccess();
  if (!/^MLB\d+$/.test(itemId) || !(preco > 0) || preco > 100000) throw new Error("dados inválidos");
  const { data: row } = await db.from("ml_anuncios").select("*").eq("item_id", itemId).maybeSingle();
  const r = await fetch(`https://api.mercadolibre.com/items/${itemId}`, {
    method: "PUT", headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ price: Math.round(preco * 100) / 100 }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`ML ${r.status}: ${j.message ?? j.error ?? ""} ${JSON.stringify(j.cause ?? "").slice(0, 200)}`);
  const novo = Number(j.price ?? preco);
  let taxaValor: number | null = row?.taxa_valor ?? null;
  try {
    const f = await fetch(`https://api.mercadolibre.com/sites/MLB/listing_prices?price=${novo}&listing_type_id=${row?.tipo ?? j.listing_type_id}&category_id=${row?.categoria ?? j.category_id}`, { headers: { Authorization: `Bearer ${token}` } });
    if (f.ok) { const fj = await f.json(); const v = Number((Array.isArray(fj) ? fj[0] : fj)?.sale_fee_amount ?? NaN); if (!Number.isNaN(v)) taxaValor = v; }
  } catch (_) { /* mantém a taxa anterior */ }
  let freteCusto: number | null = row?.frete_custo ?? null;
  try {
    const { userId } = await getAccess();
    await new Promise((ok) => setTimeout(ok, 1500));   // o ML leva um instante para refletir o preço novo no frete
    const f2 = await fetch(`https://api.mercadolibre.com/users/${userId}/shipping_options/free?item_id=${itemId}`, { headers: { Authorization: `Bearer ${token}` } });
    if (f2.ok) { const v = Number((await f2.json())?.coverage?.all_country?.list_cost ?? NaN); if (!Number.isNaN(v)) freteCusto = v; }
  } catch (_) { /* mantém o frete anterior */ }
  const upd = { preco: novo, taxa_valor: taxaValor, taxa_pct: taxaValor != null && novo ? taxaValor / novo : null, frete_custo: freteCusto, atualizado: new Date().toISOString() };
  await db.from("ml_anuncios").update(upd).eq("item_id", itemId);
  return { item_id: itemId, ...upd };
}

// ---------- Criar anúncio pelo catálogo do ML (a partir do EAN do produto) ----------
async function mlGet(url: string, token: string, extra: Record<string, string> = {}) {
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}`, ...extra } });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, j };
}
// Procura o produto no catálogo pelo EAN (e, se não achar, pelo nome); devolve os candidatos com foto, categoria e taxas
async function catalogoBuscar(ean: string, nome: string) {
  const { token } = await getAccess();
  const base = "https://api.mercadolibre.com/products/search?status=active&site_id=MLB";
  let por = "ean", res: any[] = [];
  const eans = String(ean || "").split(/[^0-9]+/).filter((x) => x.length >= 8);
  for (const e of eans) { const x = await mlGet(`${base}&product_identifier=${e}`, token); if (x.ok && x.j.results?.length) { res = x.j.results; break; } }
  if (!res.length && nome) { por = "nome"; const x = await mlGet(`${base}&q=${encodeURIComponent(nome)}&limit=8`, token); if (x.ok) res = x.j.results ?? []; }
  const out = [];
  for (const pr of res.slice(0, 6)) {
    let categoria: string | null = null, categoriaNome: string | null = null;
    const d = await mlGet(`https://api.mercadolibre.com/sites/MLB/domain_discovery/search?limit=1&q=${encodeURIComponent(pr.name ?? nome)}`, token);
    if (d.ok && d.j?.[0]) { categoria = d.j[0].category_id; categoriaNome = d.j[0].category_name; }
    const attr = (id: string) => (pr.attributes ?? []).find((a: any) => a.id === id)?.value_name ?? null;
    out.push({ id: pr.id, nome: pr.name, foto: pr.pictures?.[0]?.url ?? null, marca: attr("BRAND"), gtin: attr("GTIN"), dominio: pr.domain_id, categoria, categoriaNome });
  }
  return { por, produtos: out };
}
// Taxa do ML para um preço, nos dois tipos (Clássico e Premium)
async function anuncioTaxas(categoria: string, preco: number) {
  const { token } = await getAccess();
  if (!/^MLB[0-9]+$/.test(categoria) || !(preco > 0)) throw new Error("dados inválidos");
  const x = await mlGet(`https://api.mercadolibre.com/sites/MLB/listing_prices?price=${preco}&category_id=${categoria}`, token);
  if (!x.ok) throw new Error(`ML ${x.status}: ${x.j.message ?? ""}`);
  const lista = Array.isArray(x.j) ? x.j : [x.j];
  const t: Record<string, number | null> = {};
  for (const l of lista) if (["gold_special", "gold_pro"].includes(l.listing_type_id)) t[l.listing_type_id] = Number(l.sale_fee_amount ?? NaN);
  return { gold_special: t.gold_special ?? null, gold_pro: t.gold_pro ?? null };
}
// Cria o anúncio de catálogo no ML (título, fotos e ficha vêm do catálogo) com o SKU do site
async function anuncioCriar(b: any) {
  const { token } = await getAccess();
  const preco = Math.round(Number(b.preco) * 100) / 100, qtd = Math.max(1, Math.min(9999, Math.floor(Number(b.qtd) || 1)));
  if (!/^MLB[0-9]+$/.test(String(b.categoria)) || !/^MLB[0-9]+$/.test(String(b.produto_catalogo)) || !(preco > 0) || preco > 100000) throw new Error("dados inválidos");
  if (!["gold_special", "gold_pro"].includes(String(b.tipo))) throw new Error("tipo inválido");
  const corpo: Record<string, unknown> = {
    site_id: "MLB", category_id: b.categoria, catalog_product_id: b.produto_catalogo, catalog_listing: true,
    price: preco, currency_id: "BRL", available_quantity: qtd, buying_mode: "buy_it_now", listing_type_id: b.tipo, condition: "new",
    attributes: b.sku != null && b.sku !== "" ? [{ id: "SELLER_SKU", value_name: String(b.sku) }] : [],
  };
  const r = await fetch("https://api.mercadolibre.com/items", { method: "POST", headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(corpo) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const causas = (j.cause ?? []).map((c: any) => c.message ?? c.code).filter(Boolean).join(" · ");
    throw new Error(`O ML recusou (${r.status}): ${j.message ?? j.error ?? ""}${causas ? " · " + causas : ""}`.slice(0, 600));
  }
  try { await anuncios(); } catch (_) { /* a lista atualiza na próxima sincronização */ }
  return { item_id: j.id, status: j.status, permalink: j.permalink, titulo: j.title, preco: j.price };
}

// Perguntas sem resposta e reclamações abertas (só contagem), para o aviso "Para fazer agora"
async function pendenciasMl() {
  const { token, userId } = await getAccess();
  const h = { Authorization: `Bearer ${token}` };
  const erros: string[] = [];
  let perguntas: number | null = null, reclamacoes: number | null = null;
  try {
    const r = await fetch(`https://api.mercadolibre.com/questions/search?seller_id=${userId}&status=UNANSWERED&limit=1`, { headers: h });
    const j = await r.json();
    if (r.ok) perguntas = Number(j.total ?? j.paging?.total ?? (j.questions ?? []).length ?? 0); else erros.push(`perguntas ${r.status}`);
  } catch (e) { erros.push(`perguntas ${(e as Error).message}`); }
  try {
    const r = await fetch(`https://api.mercadolibre.com/post-purchase/v1/claims/search?status=opened&limit=1`, { headers: h });
    const j = await r.json();
    if (r.ok) reclamacoes = Number(j.paging?.total ?? (j.data ?? []).length ?? 0); else erros.push(`reclamacoes ${r.status}`);
  } catch (e) { erros.push(`reclamacoes ${(e as Error).message}`); }
  return { perguntas, reclamacoes, erros };
}

// Rotina do agendador (GitHub Actions, de 30 em 30 minutos): mantém pedidos, fretes, envios e anúncios em dia com o site fechado.
// Só lê o ML e grava o cache; não tem nenhuma ação destrutiva, e tem limite de uma rodada a cada 20 minutos.
async function agendado() {
  const { data } = await db.from("bo_kv").select("valor").eq("chave", "ultimo_agendado").maybeSingle();
  // roda de 5 em 5 minutos (pg_cron do Supabase; o GitHub Actions fica de reserva): parte rápida sempre, parte pesada a cada 25 min
  if (data?.valor && Date.now() - Date.parse(data.valor) < 4 * 60_000) return { pulou: "rodou há menos de 4 minutos" };
  await db.from("bo_kv").upsert({ chave: "ultimo_agendado", valor: new Date().toISOString() });
  const { data: pes } = await db.from("bo_kv").select("valor").eq("chave", "ultimo_agendado_pesado").maybeSingle();
  const pesado = !pes?.valor || Date.now() - Date.parse(pes.valor) >= 25 * 60_000;
  if (pesado) await db.from("bo_kv").upsert({ chave: "ultimo_agendado_pesado", valor: new Date().toISOString() });
  const out: Record<string, unknown> = { pesado };
  const passo = async (nome: string, f: () => Promise<unknown>) => { try { out[nome] = await f(); } catch (e) { out[`${nome}_erro`] = String((e as Error).message ?? e).slice(0, 160); } };
  const dias = pesado ? 3 : 1;
  await passo("pedidos", () => sync(new Date(Date.now() - dias * 86_400_000).toISOString(), new Date().toISOString()));
  await passo("pedidos_mudados", () => sync(new Date(Date.now() - (pesado ? 2 : 0.25) * 86_400_000).toISOString(), new Date().toISOString(), false, "date_last_updated"));
  await passo("envios", () => pesado ? envios(80) : envios(50, true));   // rápida: só os que ainda não saíram (o que alimenta "Para enviar")
  // concorrência: só nas rodadas leves (sobra tempo); um lote por vez, a partir das 6h, até passar por todos os anúncios ativos
  if (!pesado) { await passo("concorrencia", () => concorrenciaLote()); return out; }
  await passo("fretes", async () => { let r = { feitos: 0, restantes: 0 }; for (let k = 0; k < 3; k++) { r = await fretes(60); if (!r.restantes || !r.feitos) break; } return r; });
  await passo("devolucoes", () => devolucoes(15));
  await passo("cobrancas", () => cobrancasAgendado());
  await passo("anuncios", async () => {
    const { data: u } = await db.from("ml_anuncios").select("atualizado").order("atualizado", { ascending: false }).limit(1);
    if (u?.[0]?.atualizado && Date.now() - Date.parse(u[0].atualizado) < 3 * 3_600_000) return "em dia";
    return await anuncios();
  });
  await passo("publicidade", async () => {
    const { data: k } = await db.from("bo_kv").select("valor").eq("chave", "ultimo_ads").maybeSingle();
    if (k?.valor && Date.now() - Date.parse(k.valor) < 6 * 3_600_000) return "em dia";
    const n = await adsSync(new Date(Date.now() - 5 * 86_400_000).toISOString().slice(0, 10), new Date().toISOString().slice(0, 10));
    await db.from("bo_kv").upsert({ chave: "ultimo_ads", valor: new Date().toISOString() });
    return n;
  });
  await passo("avisos", async () => {
    const p = await pendenciasMl();
    const { data: ant } = await db.from("bo_kv").select("valor").eq("chave", "ultimo_pend").maybeSingle();
    const a = ant?.valor ? JSON.parse(ant.valor) : { perguntas: 0, reclamacoes: 0 };
    const avisos: string[] = [];
    if ((p.reclamacoes ?? 0) > (a.reclamacoes ?? 0)) avisos.push(`${p.reclamacoes} reclamação(ões) aberta(s) no Mercado Livre`);
    if ((p.perguntas ?? 0) > (a.perguntas ?? 0)) avisos.push(`${p.perguntas} pergunta(s) sem resposta no Mercado Livre`);
    await db.from("bo_kv").upsert({ chave: "ultimo_pend", valor: JSON.stringify({ perguntas: p.perguntas ?? 0, reclamacoes: p.reclamacoes ?? 0 }) });
    if (avisos.length) {
      await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/bo-lembrete`, {
        method: "POST", headers: { Authorization: `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`, "content-type": "application/json" },
        body: JSON.stringify({ action: "aviso", titulo: "Mercado Livre", corpo: avisos.join(" · ") }),
      });
    }
    return { perguntas: p.perguntas, reclamacoes: p.reclamacoes, avisados: avisos.length };
  });
  return out;
}

Deno.serve(async (req) => comprimir(req, await atender(req)));
async function atender(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  if (req.method === "POST") {
    const peek = await req.clone().json().catch(() => ({}));
    if (peek?.action === "agendado") {
      try { return json(await agendado()); } catch (e) { return json({ error: String((e as Error).message ?? e) }, 500); }
    }
  }
  if (!(await autenticar(req))) return json({ error: "não autorizado" }, 401);
  try {
    const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
    const action = body.action ?? "list";
    if (action === "conectar") return json({ url: await urlConectar() });
    if (action === "status") {
      const { data } = await db.from("ml_tokens")
        .select("ml_user_id, expires_at, updated_at").eq("id", 1).maybeSingle();
      return json({ connected: !!data, ...data });
    }
    if (action === "sync") {
      const ate = body.ate ?? new Date().toISOString();
      const desde = body.desde ?? new Date(Date.now() - Math.min(Number(body.days) || 60, 365) * 86_400_000).toISOString();
      const arq = Date.parse(desde) < Date.now() - 330 * 86_400_000;   // janela antiga: tenta também os arquivados
      let n = await sync(desde, ate);
      try { n += await sync(desde, ate, false, "date_last_updated"); } catch (_) { /* segue só com os criados */ }
      if (arq) { try { n += await sync(desde, ate, true); } catch (_) { /* conta sem arquivados */ } }
      return json({ synced: n });
    }
    if (action === "ads_sync") return json({ dias: await adsSync(String(body.desde), String(body.ate)) });
    if (action === "cobranca_periodos") return json({ periodos: await cobrancaPeriodos() });
    if (action === "cobrancas") {
      const r = await cobrancas(String(body.key), Number(body.offset) || 0, Math.min(Number(body.paginas) || 4, 8));
      if (r.proximo != null) await db.rpc("bo_aplicar_custos");
      return json(r);
    }
    if (action === "marketing") {
      const { data: ads, error: e1 } = await db.from("ml_ads_dia").select("*").order("dia");
      if (e1) throw e1;
      const { data: cob, error: e2 } = await db.rpc("bo_cobrancas_resumo");
      if (e2) throw e2;
      const { data: adsItem } = await db.from("ml_ads_item").select("*");
      const { data: adsCamp } = await db.from("ml_ads_campanha").select("*");
      return json({ ads, cobrancas: cob, adsItem: adsItem ?? [], adsCamp: adsCamp ?? [] });
    }
    if (action === "ads_teste") return json(await adsTeste());
    if (action === "pagamentos_mp") return json(await pagamentosMP((body.ids ?? []).map(String)));
    if (action === "reclamacoes_teste") return json(await reclamacoesTeste((body.pedidos ?? []).map(Number)));
    if (action === "devolucoes") return json(await devolucoes(Math.min(Number(body.limite) || 15, 40)));
    if (action === "aplicar_custos") { const { data, error } = await db.rpc("bo_aplicar_custos"); if (error) throw error; return json({ pedidos: data }); }
    if (action === "fretes") return json(await fretes(Math.min(Number(body.limite) || 60, 100)));
    if (action === "envios") return json(await envios(Math.min(Number(body.limite) || 40, 80), !!body.abertos));
    if (action === "anuncios") return json(await anuncios());
    if (action === "pendencias_ml") return json(await pendenciasMl());
    if (action === "anuncio_status") return json(await statusAnuncio(String(body.item_id), String(body.status)));
    if (action === "preco_ml") return json(await precoMl(String(body.item_id), Number(body.preco)));
    if (action === "catalogo_buscar") return json(await catalogoBuscar(String(body.ean ?? ""), String(body.nome ?? "")));
    if (action === "anuncio_taxas") return json(await anuncioTaxas(String(body.categoria), Number(body.preco)));
    if (action === "anuncio_criar") return json(await anuncioCriar(body));
    if (action === "anuncios_list") {
      const { data, error } = await db.from("ml_anuncios").select("*").order("titulo");
      if (error) throw error;
      return json({ anuncios: data });
    }
    if (action === "ml_get") { const { token, userId } = await getAccess(); const u = String(body.url ?? "").replace("{uid}", String(userId)); if (!u.startsWith("/")) throw new Error("url inválida"); return json(await mlGet("https://api.mercadolibre.com" + u, token, body.headers ?? {})); }
    if (action === "concorrencia") return json(await concorrenciaLista(Math.min(Number(body.dias) || 60, 365)));
    if (action === "concorrencia_item") return json(await concorrenciaItem(String(body.item_id)));
    if (action === "estoque_ml") return json(await estoqueMl(Array.isArray(body.itens) ? body.itens : []));
    // só os pedidos atualizados desde "desde" (com 3 min de folga para gravações em andamento); sem "desde", todos, em páginas
    if (action === "list_desde") {
      const desde = body.desde ? new Date(Date.parse(String(body.desde)) - 3 * 60_000).toISOString() : null;
      const off = Number(body.offset) || 0;
      // com "desde": os que mudaram, em ordem de sincronização; sem "desde" (carga completa): por id, que não muda durante a leitura
      let q = desde ? db.from("ml_orders").select("*").gt("synced_at", desde).order("synced_at", { ascending: true }).range(off, off + 999)
        : db.from("ml_orders").select("*").order("id", { ascending: true }).range(off, off + 999);
      const { data, error } = await q;
      if (error) throw error;
      return json({ orders: data, ate: desde && data?.length ? data[data.length - 1].synced_at : (body.desde ?? null), agora: new Date().toISOString() });
    }
    if (action === "list") {
      const off = Number(body.offset) || 0, lim = Math.min(Number(body.limit) || 1000, 1000);
      const { data, error } = await db.from("ml_orders").select("*")
        .order("date_created", { ascending: false }).range(off, off + lim - 1);
      if (error) throw error;
      return json({ orders: data });
    }
    return json({ error: "ação desconhecida" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: String((e as Error).message ?? e) }, 500);
  }
}
